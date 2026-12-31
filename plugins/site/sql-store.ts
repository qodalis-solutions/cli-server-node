import { qdTableName, type QdTableNameOptions } from '@qodalis/server-abstractions';
import type { SiteScript, SiteConsentTexts, SiteAction } from '@qodalis/site-engine';
import {
    QdMigrationRunner,
    codeSource,
    quoteIdent,
    quoteTable,
    columnExists,
    tableExists,
    type QdMigrationSource,
    type QdSqlConnection,
    type QdSqlDialect,
    type QdSqlSession,
} from '@qodalis/server-plugin-databases';
import { UNLINKED_MEDIA_FOLDER } from './media-type';
import { isDeadlock, isUniqueViolation } from './db-errors';
import {
    BUNDLE_PART_KINDS,
    RevisionConflictError,
    StoreConflictError,
    mediaPatchFeeds,
    siteFeedsDiffer,
    toIso,
    type ActionPressRecord,
    type ActionStats,
    type FormRecord,
    type MediaPatch,
    type MediaRecord,
    type DatasetRecord,
    type MenuRecord,
    type PageRecord,
    type PartRecord,
    type RedirectRecord,
    type RevisionRecord,
    type RoutingEntry,
    type SiteRecord,
    type SubmissionRecord,
    type SubmissionStatus,
    type ThemeFileRecord,
    type ThemeRecord,
    type ThemeTrust,
    type VersionFileRecord,
    type VersionRecord,
} from './model';
import type { PublishCommit, SiteStore } from './store';

/** The migration source of the site tables (`qd-site`). */
export const SITE_MIGRATION_SOURCE = 'qd-site';

/** Base names of the tables; the full name is the prefix (default `Qd`) + this (`QdSiteSites`, ...). */
export const SITE_TABLES = ['SiteSites', 'SitePages', 'SiteRevisions', 'SiteMenus', 'SiteForms', 'SiteSubmissions', 'SiteMedia', 'SiteVersions', 'SiteVersionFiles', 'SiteRedirects', 'SiteDatasets', 'SiteParts', 'SiteThemes', 'SiteThemeFiles', 'SiteActionPresses', 'SiteActionCounters', 'SiteVersionSources'] as const;
type TableBase = (typeof SITE_TABLES)[number];

export interface SiteTableOptions extends Pick<QdTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {}

type Kind = 'key' | 'tid' | 'tpath' | 'ctype' | 'ascii' | 'short' | 'title' | 'path' | 'url' | 'long' | 'time' | 'int';
const TYPES: Record<QdSqlDialect, Record<Kind, string>> = {
    postgres: { ascii: 'varchar(200)', key: 'varchar(32)', tid: 'varchar(40)', tpath: 'varchar(160)', ctype: 'varchar(100)', short: 'varchar(200)', title: 'varchar(500)', path: 'varchar(400)', url: 'varchar(700)', long: 'text', time: 'varchar(30)', int: 'integer' },
    mysql: { ascii: 'varchar(200)', key: 'varchar(32)', tid: 'varchar(40)', tpath: 'varchar(160)', ctype: 'varchar(100)', short: 'varchar(200)', title: 'varchar(500)', path: 'varchar(400)', url: 'varchar(700)', long: 'longtext', time: 'varchar(30)', int: 'int' },
    mssql: { ascii: 'nvarchar(200)', key: 'nvarchar(32)', tid: 'nvarchar(40)', tpath: 'nvarchar(160)', ctype: 'nvarchar(100)', short: 'nvarchar(400)', title: 'nvarchar(1000)', path: 'nvarchar(400)', url: 'nvarchar(1400)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int' },
    sqlite: { ascii: 'TEXT', key: 'TEXT', tid: 'TEXT', tpath: 'TEXT', ctype: 'TEXT', short: 'TEXT', title: 'TEXT', path: 'TEXT', url: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER' },
};

/** Case-sensitive comparison where the database's default is not (MySQL, SQL Server): slugs and paths differing in case are different. */
const caseSensitive = (dialect: QdSqlDialect, type: string): string =>
    dialect === 'mysql' ? `${type} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin` : dialect === 'mssql' ? `${type} COLLATE Latin1_General_100_BIN2_UTF8` : type;

/** `[name, kind, nullable?, caseSensitive?]` */
type Col = [string, Kind, boolean?, boolean?];
/** `since: 2` tables are made by the second migration step (the first step made the tables of the first release). */
const SPECS: Record<TableBase, { cols: Col[]; pk: string[]; since?: number; indexes?: Array<{ name: string; cols: string[]; unique?: boolean }> }> = {
    SiteSites: {
        cols: [
            ['Id', 'key'], ['Name', 'short'], ['PathPrefix', 'path', false, true], ['Hosts', 'long'], ['BaseUrl', 'url'], ['Language', 'ctype'], ['Title', 'title'], ['Description', 'title'],
            ['LogoMediaId', 'key', true], ['FaviconMediaId', 'key', true], ['HeaderMenuId', 'key', true], ['FooterMenuId', 'key', true], ['FooterText', 'long'], ['Indexable', 'int'],
            ['Theme', 'long'], ['HomePageId', 'key'], ['ActiveVersionId', 'key', true], ['Revision', 'int'], ['CreatedAt', 'time'], ['UpdatedAt', 'time'],
        ],
        pk: ['Id'],
    },
    SitePages: {
        cols: [
            ['Id', 'key'], ['SiteId', 'key'], ['ParentId', 'key'], ['Slug', 'ascii', false, true], ['Title', 'short'], ['Position', 'int'], ['Layout', 'key'], ['Document', 'long'],
            ['SeoTitle', 'short'], ['SeoDescription', 'title'], ['SeoOgImageMediaId', 'key', true], ['SeoCanonicalUrl', 'url'], ['SeoNoindex', 'int'], ['InSitemap', 'int'],
            ['Status', 'key'], ['PublishedRevision', 'int', true], ['PublishedAt', 'time', true], ['Revision', 'int'], ['CreatedAt', 'time'], ['UpdatedAt', 'time'],
            ['CreatedBy', 'short', true], ['UpdatedBy', 'short', true],
        ],
        pk: ['Id'],
        indexes: [{ name: 'SiteId_ParentId_Slug', cols: ['SiteId', 'ParentId', 'Slug'], unique: true }],
    },
    SiteRevisions: { cols: [['PageId', 'key'], ['Revision', 'int'], ['Snapshot', 'long'], ['CreatedAt', 'time'], ['CreatedBy', 'short', true]], pk: ['PageId', 'Revision'] },
    SiteMenus: { cols: [['Id', 'key'], ['SiteId', 'key'], ['Name', 'short'], ['Items', 'long'], ['UpdatedAt', 'time']], pk: ['Id'], indexes: [{ name: 'SiteId', cols: ['SiteId'] }] },
    SiteForms: {
        cols: [
            ['Id', 'key'], ['SiteId', 'key'], ['Name', 'short'], ['Fields', 'long'], ['SubmitLabel', 'short'], ['SuccessMessage', 'title'], ['ErrorMessage', 'title'],
            ['ConsentLabel', 'title', true], ['Notify', 'int'], ['RetentionDays', 'int'], ['UpdatedAt', 'time'],
        ],
        pk: ['Id'],
        indexes: [{ name: 'SiteId', cols: ['SiteId'] }],
    },
    SiteSubmissions: {
        cols: [['Id', 'key'], ['FormId', 'key'], ['SiteId', 'key'], ['CreatedAt', 'time'], ['Data', 'long'], ['PagePath', 'path'], ['IpHash', 'key'], ['Status', 'key']],
        pk: ['Id'],
        indexes: [{ name: 'FormId_Status_CreatedAt', cols: ['FormId', 'Status', 'CreatedAt'] }, { name: 'FormId_IpHash_CreatedAt', cols: ['FormId', 'IpHash', 'CreatedAt'] }],
    },
    SiteMedia: {
        cols: [
            ['Id', 'key'], ['SiteId', 'key'], ['FileName', 'short'], ['ContentType', 'ctype'], ['Size', 'int'], ['Width', 'int', true], ['Height', 'int', true], ['Alt', 'title'],
            ['CreatedAt', 'time'], ['CreatedBy', 'short', true],
        ],
        pk: ['Id'],
        indexes: [{ name: 'SiteId_CreatedAt', cols: ['SiteId', 'CreatedAt'] }],
    },
    SiteVersions: {
        cols: [['Id', 'key'], ['SiteId', 'key'], ['Number', 'int'], ['CreatedAt', 'time'], ['CreatedBy', 'short', true], ['EngineVersion', 'key'], ['Routes', 'long'], ['FileCount', 'int'], ['Note', 'title']],
        pk: ['Id'],
        indexes: [{ name: 'SiteId_Number', cols: ['SiteId', 'Number'], unique: true }],
    },
    SiteVersionFiles: {
        cols: [['VersionId', 'key'], ['Path', 'path', false, true], ['ContentType', 'ctype'], ['Status', 'int'], ['Content', 'long'], ['ETag', 'ctype']],
        pk: ['VersionId', 'Path'],
    },
    SiteRedirects: {
        cols: [['Id', 'key'], ['SiteId', 'key'], ['FromPath', 'path', false, true], ['ToPath', 'url'], ['Auto', 'int'], ['CreatedAt', 'time']],
        pk: ['Id'],
        indexes: [{ name: 'SiteId_FromPath', cols: ['SiteId', 'FromPath'], unique: true }],
    },
    SiteParts: {
        cols: [['Id', 'key'], ['SiteId', 'key'], ['Kind', 'key'], ['Name', 'short'], ['Document', 'long'], ['Revision', 'int'], ['CreatedAt', 'time'], ['UpdatedAt', 'time'], ['CreatedBy', 'short', true], ['UpdatedBy', 'short', true]],
        pk: ['Id'],
        since: 4,
        indexes: [{ name: 'SiteId_Kind', cols: ['SiteId', 'Kind'] }],
    },
    // Installed themes (step 7). `Id` is a validated lowercase id of at most 40 characters; the manifest and the packed file are text (base64 for the file).
    SiteThemes: {
        cols: [
            ['Id', 'tid'], ['Version', 'ctype'], ['Name', 'short'], ['Author', 'short'], ['Description', 'title'], ['Source', 'key'], ['Package', 'short', true], ['Integrity', 'ctype'],
            ['Manifest', 'long'], ['HasScripts', 'int'], ['Size', 'int'], ['InstalledAt', 'time'], ['InstalledBy', 'short', true], ['Trust', 'long', true],
        ],
        pk: ['Id'],
        since: 7,
    },
    // The primary key is (ThemeId, Path): 40 + 160 characters, 400 bytes on SQL Server (900 allowed). Package paths are at most 160 characters (the engine's limit).
    SiteThemeFiles: {
        cols: [['ThemeId', 'tid'], ['Path', 'tpath', false, true], ['ContentType', 'ctype'], ['Size', 'int'], ['Hash', 'ctype'], ['Content', 'long']],
        pk: ['ThemeId', 'Path'],
        since: 7,
    },
    // Presses of action buttons (step 7): outcome and reason are short words; the address is the salted hash used for the limits
    // The bundle a version was built from (JSON without the theme's files), kept apart from the version row so that listing versions never reads it
    SiteVersionSources: {
        cols: [['VersionId', 'key'], ['Source', 'long']],
        pk: ['VersionId'],
        since: 7,
    },
    SiteActionPresses: {
        cols: [['Id', 'key'], ['SiteId', 'key'], ['ActionId', 'key'], ['At', 'time'], ['IpHash', 'key', true]],
        pk: ['Id'],
        since: 7,
    },
    // One row per action: presses that started the flow and presses that were refused (counted, never stored one by one), when, and why the last one was refused
    SiteActionCounters: {
        cols: [['SiteId', 'key'], ['ActionId', 'key'], ['Pressed', 'int'], ['Refused', 'int'], ['LastPressedAt', 'time', true], ['LastRefusedAt', 'time', true], ['LastRefusedReason', 'short', true]],
        pk: ['SiteId', 'ActionId'],
        since: 7,
    },
    SiteDatasets: {
        cols: [['Id', 'key'], ['Name', 'short'], ['Source', 'short'], ['Query', 'long'], ['KeyField', 'short', true], ['Fields', 'long'], ['CreatedAt', 'time'], ['UpdatedAt', 'time']],
        pk: ['Id'],
        since: 2,
    },
};

const PAGE_PUBLISH_COLUMNS = ['Status', 'PublishedRevision', 'PublishedAt'];

/** Columns the second migration step adds to tables of the first release (all nullable: a row of the first release reads as an ordinary page, no collections, no public fields). */
const STEP2_COLUMNS: Array<[TableBase, Col]> = [
    ['SiteSites', ['DataCollections', 'long', true]],
    ['SitePages', ['Kind', 'key', true]],
    ['SitePages', ['ItemCollection', 'short', true]],
    ['SiteForms', ['PublicFields', 'long', true]],
];

/** Columns the fourth migration step adds (Phase 4): the site's and the pages' header and footer, the warnings of a version. All nullable: a row of before reads as `default` / none / no warnings. */
const STEP4_COLUMNS: Array<[TableBase, Col]> = [
    ['SiteSites', ['Header', 'key', true]],
    ['SiteSites', ['Footer', 'key', true]],
    ['SitePages', ['Header', 'key', true]],
    ['SitePages', ['Footer', 'key', true]],
    ['SiteVersions', ['Warnings', 'long', true]],
];

/** Columns the fifth migration step adds: the site's revision a version was built from. Nullable: a version of before reads without it. */
const STEP5_COLUMNS: Array<[TableBase, Col]> = [['SiteVersions', ['SiteRevision', 'int', true]]];

/**
 * Columns the sixth migration step adds (media on Files). `[table, column, default]`: a NOT NULL column gets the default `''` so the rows of before can stay; step 6 then gives every old media row its placeholder path.
 * `MediaFolder` is nullable (no default). On SQL Server a default is a named constraint (`DF_<table>_<column>`), dropped before the column.
 */
const STEP6_COLUMNS: Array<[TableBase, Col, string | undefined]> = [
    ['SiteSites', ['MediaFolder', 'path', true, true], undefined],
    ['SiteMedia', ['Path', 'path', false, true], "''"],
    ['SiteMedia', ['Etag', 'ctype'], "''"],
];
/** Indexes of step 6, `[base, name, columns, unique]`; the database name is `UX_`/`IX_` + table + `_` + name. */
const STEP6_INDEXES: Array<[TableBase, string, string[], boolean]> = [
    ['SiteMedia', 'SiteId_Path', ['SiteId', 'Path'], true],
    ['SiteMedia', 'Path', ['Path'], false],
];

/** Columns the seventh migration step adds (themes): the theme a site uses and the theme a version was built with. All nullable, no default: a row of before is on the built-in look. */
const STEP7_COLUMNS: Array<[TableBase, Col]> = [
    ['SiteSites', ['ThemeId', 'tid', true]],
    ['SiteSites', ['ThemeVersion', 'ctype', true]],
    ['SiteSites', ['ThemeScheme', 'tid', true]],
    ['SiteVersions', ['ThemeId', 'tid', true]],
    ['SiteVersions', ['ThemeVersion', 'ctype', true]],
    ['SiteVersionFiles', ['Encoding', 'key', true]],
    // a picture marked decorative (empty alt text on purpose); null reads as false
    ['SiteMedia', ['Decorative', 'int', true]],
    // moderation of a form's public list: null reads as on (the behaviour before the setting)
    ['SiteForms', ['Moderation', 'int', true]],
    // the site's own maintenance page (JSON {message}); null: off
    ['SiteSites', ['Maintenance', 'long', true]],
    // the site's named texts (JSON); null: none
    ['SiteSites', ['Texts', 'long', true]],
    // the owner's own scripts and the consent banner texts (JSON); null: none
    ['SiteSites', ['Scripts', 'long', true]],
    ['SiteSites', ['Consent', 'long', true]],
    // the outside hosts the scripts of a version use (JSON list); null: none
    ['SiteVersions', ['ScriptHosts', 'long', true]],
    // the actions buttons start (JSON list); null: none
    ['SiteSites', ['Actions', 'long', true]],
    // a version made again after a text change: Kind 'text' and the publish it descends from; Meta holds what the build was made of (JSON); null: a publish of before
    ['SiteVersions', ['Kind', 'key', true]],
    ['SiteVersions', ['BaseId', 'key', true]],
    ['SiteVersions', ['Meta', 'long', true]],
    // the counter of changes that feed the live pages, and the value a version was built from; null reads as 0 on both, which is what every site and version had when this was added
    ['SiteSites', ['SourceRevision', 'int', true]],
    ['SiteVersions', ['SourceRevision', 'int', true]],
    // the site's hosts answer only the site (null reads as off)
    ['SiteSites', ['IsolateHost', 'int', true]],
];
/** Indexes of step 7, `[base, name, columns, unique]`: which sites use a theme. */
const STEP7_INDEXES: Array<[TableBase, string, string[], boolean]> = [['SiteSites', 'ThemeId', ['ThemeId'], false], ['SiteActionPresses', 'SiteId_ActionId_At', ['SiteId', 'ActionId', 'At'], false]];

async function indexExists(db: QdSqlSession, table: string, index: string, schema?: string): Promise<boolean> {
    switch (db.dialect) {
        case 'postgres':
            return (await db.query('SELECT 1 FROM pg_indexes WHERE tablename = ? AND indexname = ? AND schemaname = COALESCE(?, current_schema())', [table, index, schema ?? null])).length > 0;
        case 'mysql':
            return (await db.query('SELECT 1 FROM information_schema.statistics WHERE table_name = ? AND index_name = ? AND table_schema = DATABASE()', [table, index])).length > 0;
        case 'mssql':
            return (await db.query('SELECT 1 AS x FROM sys.indexes WHERE name = ? AND object_id = OBJECT_ID(?)', [index, schema ? `${schema}.${table}` : table])).length > 0;
        case 'sqlite':
            return (await db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name = ?", [index, table])).length > 0;
    }
}

function tableNames(options: SiteTableOptions): Record<TableBase, string> {
    return Object.fromEntries(SITE_TABLES.map((base) => [base, qdTableName(base, options)])) as Record<TableBase, string>;
}

/** The site tables as migrations (source `qd-site`). */
export function siteMigrations(options: SiteTableOptions = {}): QdMigrationSource {
    const names = tableNames(options);
    const schema = options.schema;
    return codeSource(
        SITE_MIGRATION_SOURCE,
        [
            {
                id: '1',
                name: 'site tables',
                up: async (db) => {
                    const d = db.dialect;
                    const q = (name: string) => quoteIdent(d, name);
                    for (const base of SITE_TABLES) {
                        const table = names[base];
                        if (SPECS[base].since) continue;
                        if (await tableExists(db, table, schema)) continue;
                        const spec = SPECS[base];
                        const qt = quoteTable(d, table, schema);
                        const columns = spec.cols.map(([name, kind, nullable, cs]) => `${q(name)} ${cs ? caseSensitive(d, TYPES[d][kind]) : TYPES[d][kind]} ${nullable ? 'NULL' : 'NOT NULL'}`);
                        await db.exec(`CREATE TABLE ${qt} (${[...columns, `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${spec.pk.map(q).join(', ')})`].join(', ')})`);
                        for (const index of spec.indexes ?? []) {
                            await db.exec(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${q(`${index.unique ? 'UX' : 'IX'}_${table}_${index.name}`)} ON ${qt} (${index.cols.map(q).join(', ')})`);
                        }
                    }
                },
                down: async (db) => {
                    for (const base of [...SITE_TABLES].reverse()) {
                        if (await tableExists(db, names[base], schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names[base], schema)}`);
                    }
                },
            },
            {
                id: '2',
                name: 'site dynamic data: page kinds, collections, public fields, data sets',
                up: async (db) => {
                    const d = db.dialect;
                    const q = (name: string) => quoteIdent(d, name);
                    for (const [base, [name, kind, nullable, cs]] of STEP2_COLUMNS) {
                        // Safe to run again after a failure part-way (MySQL commits DDL at once): a column that is there stays
                        if (await columnExists(db, names[base], name, schema)) continue;
                        const type = cs ? caseSensitive(d, TYPES[d][kind]) : TYPES[d][kind];
                        await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} ADD ${d === 'postgres' || d === 'mysql' ? 'COLUMN ' : ''}${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`);
                    }
                    for (const base of SITE_TABLES) {
                        const spec = SPECS[base];
                        if (spec.since !== 2 || (await tableExists(db, names[base], schema))) continue;
                        const qt = quoteTable(d, names[base], schema);
                        const columns = spec.cols.map(([name, kind, nullable, cs]) => `${q(name)} ${cs ? caseSensitive(d, TYPES[d][kind]) : TYPES[d][kind]} ${nullable ? 'NULL' : 'NOT NULL'}`);
                        await db.exec(`CREATE TABLE ${qt} (${[...columns, `CONSTRAINT ${q(`PK_${names[base]}`)} PRIMARY KEY (${spec.pk.map(q).join(', ')})`].join(', ')})`);
                    }
                },
                down: async (db) => {
                    if (await tableExists(db, names.SiteDatasets, schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names.SiteDatasets, schema)}`);
                    for (const [base, [name]] of [...STEP2_COLUMNS].reverse()) {
                        if (await columnExists(db, names[base], name, schema)) await db.exec(`ALTER TABLE ${quoteTable(db.dialect, names[base], schema)} DROP COLUMN ${quoteIdent(db.dialect, name)}`);
                    }
                },
            },
            {
                // SQL Server counts nvarchar(n) in UTF-16 units and the validation in code points: the free-text columns are 2x the limit wide (short 400, title 1000, url 1400).
                // Only SQL Server needs it; the other dialects count characters. Re-runnable: altering to the width a column has is harmless.
                id: '3',
                name: 'sql server text columns hold the validated length in UTF-16 units',
                up: async (db) => {
                    if (db.dialect !== 'mssql') return;
                    const d = db.dialect;
                    const columns: Array<[TableBase, Col]> = [...SITE_TABLES.flatMap((base) => SPECS[base].cols.map((col): [TableBase, Col] => [base, col])), ...STEP2_COLUMNS];
                    for (const [base, [name, kind, nullable, cs]] of columns) {
                        if (kind !== 'short' && kind !== 'title' && kind !== 'url') continue;
                        if (!(await tableExists(db, names[base], schema)) || !(await columnExists(db, names[base], name, schema))) continue;
                        const type = cs ? caseSensitive(d, TYPES[d][kind]) : TYPES[d][kind];
                        await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} ALTER COLUMN ${quoteIdent(d, name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`);
                    }
                },
                down: async () => undefined,
            },
            {
                id: '4',
                name: 'site parts, header and footer choices, warnings of a version',
                up: async (db) => {
                    const d = db.dialect;
                    const q = (name: string) => quoteIdent(d, name);
                    // Re-runnable after a failure part-way (MySQL commits DDL at once): a column or table that is there stays
                    for (const [base, [name, kind, nullable, cs]] of STEP4_COLUMNS) {
                        if (await columnExists(db, names[base], name, schema)) continue;
                        const type = cs ? caseSensitive(d, TYPES[d][kind]) : TYPES[d][kind];
                        await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} ADD ${d === 'postgres' || d === 'mysql' ? 'COLUMN ' : ''}${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`);
                    }
                    for (const base of SITE_TABLES) {
                        const spec = SPECS[base];
                        if (spec.since !== 4 || (await tableExists(db, names[base], schema))) continue;
                        const qt = quoteTable(d, names[base], schema);
                        const columns = spec.cols.map(([name, kind, nullable, cs]) => `${q(name)} ${cs ? caseSensitive(d, TYPES[d][kind]) : TYPES[d][kind]} ${nullable ? 'NULL' : 'NOT NULL'}`);
                        await db.exec(`CREATE TABLE ${qt} (${[...columns, `CONSTRAINT ${q(`PK_${names[base]}`)} PRIMARY KEY (${spec.pk.map(q).join(', ')})`].join(', ')})`);
                        for (const index of spec.indexes ?? []) await db.exec(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${q(`${index.unique ? 'UX' : 'IX'}_${names[base]}_${index.name}`)} ON ${qt} (${index.cols.map(q).join(', ')})`);
                    }
                },
                down: async (db) => {
                    if (await tableExists(db, names.SiteParts, schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names.SiteParts, schema)}`);
                    for (const [base, [name]] of [...STEP4_COLUMNS].reverse()) {
                        if (await columnExists(db, names[base], name, schema)) await db.exec(`ALTER TABLE ${quoteTable(db.dialect, names[base], schema)} DROP COLUMN ${quoteIdent(db.dialect, name)}`);
                    }
                },
            },
            {
                id: '5',
                name: 'the site revision of a version',
                up: async (db) => {
                    const d = db.dialect;
                    for (const [base, [name, kind, nullable]] of STEP5_COLUMNS) {
                        if (await columnExists(db, names[base], name, schema)) continue;
                        await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} ADD ${d === 'postgres' || d === 'mysql' ? 'COLUMN ' : ''}${quoteIdent(d, name)} ${TYPES[d][kind]} ${nullable ? 'NULL' : 'NOT NULL'}`);
                    }
                },
                down: async (db) => {
                    for (const [base, [name]] of [...STEP5_COLUMNS].reverse()) {
                        if (await columnExists(db, names[base], name, schema)) await db.exec(`ALTER TABLE ${quoteTable(db.dialect, names[base], schema)} DROP COLUMN ${quoteIdent(db.dialect, name)}`);
                    }
                },
            },
            {
                id: '6',
                name: 'media on Files: the path and etag of a link, the media folder of a site',
                up: async (db) => {
                    const d = db.dialect;
                    const q = (name: string) => quoteIdent(d, name);
                    // Re-runnable after a failure part-way (MySQL commits DDL at once): a column or index that is there stays
                    for (const [base, [name, kind, nullable, cs], dflt] of STEP6_COLUMNS) {
                        if (await columnExists(db, names[base], name, schema)) continue;
                        const type = cs ? caseSensitive(d, TYPES[d][kind]) : TYPES[d][kind];
                        const constraint = dflt === undefined ? '' : d === 'mssql' ? ` CONSTRAINT ${q(`DF_${names[base]}_${name}`)} DEFAULT ${dflt}` : ` DEFAULT ${dflt}`;
                        await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} ADD ${d === 'postgres' || d === 'mysql' ? 'COLUMN ' : ''}${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}${constraint}`);
                    }
                    // A row of before has no file in Files: a unique placeholder path, an empty etag (the default); it reads as `missing`
                    const media = quoteTable(d, names.SiteMedia, schema);
                    const placeholder = d === 'sqlite' ? `'${UNLINKED_MEDIA_FOLDER}' || ${q('Id')} || '/' || ${q('FileName')}` : `CONCAT('${UNLINKED_MEDIA_FOLDER}', ${q('Id')}, '/', ${q('FileName')})`;
                    await db.exec(`UPDATE ${media} SET ${q('Path')} = ${placeholder} WHERE ${q('Path')} = ''`);
                    for (const [base, name, cols, unique] of STEP6_INDEXES) {
                        const indexName = `${unique ? 'UX' : 'IX'}_${names[base]}_${name}`;
                        if (await indexExists(db, names[base], indexName, schema)) continue;
                        await db.exec(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${q(indexName)} ON ${quoteTable(d, names[base], schema)} (${cols.map(q).join(', ')})`);
                    }
                },
                down: async (db) => {
                    const d = db.dialect;
                    const q = (name: string) => quoteIdent(d, name);
                    for (const [base, name, , unique] of [...STEP6_INDEXES].reverse()) {
                        const indexName = `${unique ? 'UX' : 'IX'}_${names[base]}_${name}`;
                        if (!(await indexExists(db, names[base], indexName, schema))) continue;
                        await db.exec(d === 'mysql' || d === 'mssql' ? `DROP INDEX ${q(indexName)} ON ${quoteTable(d, names[base], schema)}` : `DROP INDEX ${d === 'postgres' && schema ? `${q(schema)}.` : ''}${q(indexName)}`);
                    }
                    for (const [base, [name], dflt] of [...STEP6_COLUMNS].reverse()) {
                        if (!(await columnExists(db, names[base], name, schema))) continue;
                        if (d === 'mssql' && dflt !== undefined) await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} DROP CONSTRAINT ${q(`DF_${names[base]}_${name}`)}`);
                        await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} DROP COLUMN ${q(name)}`);
                    }
                },
            },
            {
                id: '7',
                name: 'site themes: installed themes and their files, the theme of a site and of a version',
                up: async (db) => {
                    const d = db.dialect;
                    const q = (name: string) => quoteIdent(d, name);
                    // Re-runnable after a failure part-way (MySQL commits DDL at once): a table, column or index that is there stays
                    for (const base of SITE_TABLES) {
                        const spec = SPECS[base];
                        if (spec.since !== 7 || (await tableExists(db, names[base], schema))) continue;
                        const qt = quoteTable(d, names[base], schema);
                        const columns = spec.cols.map(([name, kind, nullable, cs]) => `${q(name)} ${cs ? caseSensitive(d, TYPES[d][kind]) : TYPES[d][kind]} ${nullable ? 'NULL' : 'NOT NULL'}`);
                        await db.exec(`CREATE TABLE ${qt} (${[...columns, `CONSTRAINT ${q(`PK_${names[base]}`)} PRIMARY KEY (${spec.pk.map(q).join(', ')})`].join(', ')})`);
                    }
                    for (const [base, [name, kind, nullable, cs]] of STEP7_COLUMNS) {
                        if (await columnExists(db, names[base], name, schema)) continue;
                        const type = cs ? caseSensitive(d, TYPES[d][kind]) : TYPES[d][kind];
                        await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} ADD ${d === 'postgres' || d === 'mysql' ? 'COLUMN ' : ''}${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`);
                    }
                    for (const [base, name, cols, unique] of STEP7_INDEXES) {
                        const indexName = `${unique ? 'UX' : 'IX'}_${names[base]}_${name}`;
                        if (await indexExists(db, names[base], indexName, schema)) continue;
                        await db.exec(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${q(indexName)} ON ${quoteTable(d, names[base], schema)} (${cols.map(q).join(', ')})`);
                    }
                },
                down: async (db) => {
                    const d = db.dialect;
                    const q = (name: string) => quoteIdent(d, name);
                    for (const [base, name, , unique] of [...STEP7_INDEXES].reverse()) {
                        const indexName = `${unique ? 'UX' : 'IX'}_${names[base]}_${name}`;
                        if (!(await indexExists(db, names[base], indexName, schema))) continue;
                        await db.exec(d === 'mysql' || d === 'mssql' ? `DROP INDEX ${q(indexName)} ON ${quoteTable(d, names[base], schema)}` : `DROP INDEX ${d === 'postgres' && schema ? `${q(schema)}.` : ''}${q(indexName)}`);
                    }
                    for (const [base, [name]] of [...STEP7_COLUMNS].reverse()) {
                        if (await columnExists(db, names[base], name, schema)) await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} DROP COLUMN ${q(name)}`);
                    }
                    for (const base of ['SiteVersionSources', 'SiteActionCounters', 'SiteActionPresses', 'SiteThemeFiles', 'SiteThemes'] as const) {
                        if (await tableExists(db, names[base], schema)) await db.exec(`DROP TABLE ${quoteTable(d, names[base], schema)}`);
                    }
                },
            },
        ],
        { tables: Object.values(names) },
    );
}

const TX: Record<QdSqlDialect, { begin: string; commit: string; rollback: string }> = {
    postgres: { begin: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mysql: { begin: 'START TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mssql: { begin: 'BEGIN TRANSACTION', commit: 'COMMIT TRANSACTION', rollback: 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION' },
    sqlite: { begin: 'BEGIN IMMEDIATE', commit: 'COMMIT', rollback: 'ROLLBACK' },
};

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number => Number(v) || 0;
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const flag = (v: unknown): boolean => v === true || Number(v) === 1;
const json = <T>(v: unknown, fallback: T): T => {
    try {
        return v === null || v === undefined ? fallback : (JSON.parse(String(v)) as T);
    } catch {
        return fallback;
    }
};
const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');
const likeEscape = (s: string) => s.replace(/[!%_]/g, (c) => `!${c}`);
const CHUNK = 400;
const ROWS_PER_INSERT = 40;

export interface SqlSiteStoreOptions extends SiteTableOptions {
    connection: QdSqlConnection;
    /** The migration history tables (`QdMigrations`) when they are not named like the site tables: the databases plugin's. */
    history?: SiteTableOptions;
}

type Ctx = { db: QdSqlSession; t: (base: TableBase) => string; q: (name: string) => string };

/** The site plugin's tables in a database (PostgreSQL, MySQL, SQL Server, SQLite): `QdSiteSites` and its siblings, created by the migration source `qd-site`. */
export class SqlSiteStore implements SiteStore {
    readonly kind = 'database' as const;
    readonly ready: Promise<void>;
    readonly migrationSource: QdMigrationSource;
    readonly connection: QdSqlConnection;
    private readonly names: Record<TableBase, string>;
    private readonly schema?: string;

    constructor(options: SqlSiteStoreOptions) {
        this.connection = options.connection;
        this.schema = options.schema;
        this.names = tableNames(options);
        this.migrationSource = siteMigrations(options);
        const history = options.history ?? options;
        const runner = new QdMigrationRunner('site', { connection: options.connection, tablePrefix: history.tablePrefix, schema: history.schema, tables: history.tables }).addSource(this.migrationSource);
        this.ready = runner.up({ trigger: 'startup', wait: true }).then((run) => {
            if ('status' in run && run.status === 'failed') throw new Error(`site schema: ${run.error}`);
        });
        this.ready.catch(() => undefined);
    }

    private async session<T>(fn: (c: Ctx) => Promise<T>): Promise<T> {
        await this.ready;
        return this.connection.session((db) => fn({ db, t: (base) => quoteTable(db.dialect, this.names[base], this.schema), q: (name) => quoteIdent(db.dialect, name) }));
    }

    /** One transaction; a deadlock is retried once, and only then is it an error. */
    private async tx<T>(fn: (c: Ctx) => Promise<T>): Promise<T> {
        return this.session(async (c) => {
            const tx = TX[c.db.dialect];
            for (let attempt = 1; ; attempt++) {
                await c.db.exec(tx.begin);
                try {
                    const result = await fn(c);
                    await c.db.exec(tx.commit);
                    return result;
                } catch (err) {
                    await c.db.exec(tx.rollback).catch(() => undefined);
                    if (attempt === 1 && isDeadlock(err)) continue;
                    throw err;
                }
            }
        });
    }

    private static page(dialect: QdSqlDialect, skip: number, take: number): { sql: string; params: number[] } {
        if (dialect === 'mssql') return { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', params: [skip, take] };
        return { sql: ' LIMIT ? OFFSET ?', params: [take, skip] };
    }

    // ------------------------------------------------------------ generic statements

    /** A new record with an id that exists is a StoreConflictError (as in the memory store), never the raw database error. */
    private async insertNew(c: Ctx, base: TableBase, values: Array<[string, unknown]>, what: string) {
        try {
            await this.insert(c, base, values);
        } catch (err) {
            if (isUniqueViolation(err)) throw new StoreConflictError(what);
            throw err;
        }
    }

    private async insert({ db, t, q }: Ctx, base: TableBase, values: Array<[string, unknown]>) {
        await db.query(`INSERT INTO ${t(base)} (${values.map(([n]) => q(n)).join(', ')}) VALUES (${marks(values.length)})`, values.map(([, v]) => v));
    }

    private async update({ db, t, q }: Ctx, base: TableBase, values: Array<[string, unknown]>, where: Array<[string, unknown]>) {
        await db.query(`UPDATE ${t(base)} SET ${values.map(([n]) => `${q(n)} = ?`).join(', ')} WHERE ${where.map(([n]) => `${q(n)} = ?`).join(' AND ')}`, [...values.map(([, v]) => v), ...where.map(([, v]) => v)]);
    }

    private async remove({ db, t, q }: Ctx, base: TableBase, where: Array<[string, unknown]>) {
        await db.query(`DELETE FROM ${t(base)} WHERE ${where.map(([n]) => `${q(n)} = ?`).join(' AND ')}`, where.map(([, v]) => v));
    }

    /** Raises the source revision of one site (a change that feeds its live pages), inside the transaction of the change. */
    private async raiseSite({ db, t, q }: Ctx, siteId: string) {
        await db.query(`UPDATE ${t('SiteSites')} SET ${q('SourceRevision')} = COALESCE(${q('SourceRevision')}, 0) + 1 WHERE ${q('Id')} = ?`, [siteId]);
    }
    /** The same for every site that uses a theme (a theme is global). */
    private async raiseThemeUsers({ db, t, q }: Ctx, themeId: string) {
        await db.query(`UPDATE ${t('SiteSites')} SET ${q('SourceRevision')} = COALESCE(${q('SourceRevision')}, 0) + 1 WHERE ${q('ThemeId')} = ?`, [themeId]);
    }

    private async one<T>(base: TableBase, where: Array<[string, unknown]>, map: (r: Row) => T): Promise<T | undefined> {
        return this.session(async ({ db, t, q }) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t(base)} WHERE ${where.map(([n]) => `${q(n)} = ?`).join(' AND ')}`, where.map(([, v]) => v));
            return rows[0] ? map(rows[0]) : undefined;
        });
    }

    private async many<T>(base: TableBase, where: Array<[string, unknown]>, orderBy: string[], map: (r: Row) => T): Promise<T[]> {
        return this.session(async ({ db, t, q }) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t(base)} WHERE ${where.map(([n]) => `${q(n)} = ?`).join(' AND ')} ORDER BY ${orderBy.join(', ')}`, where.map(([, v]) => v));
            return rows.map(map);
        });
    }

    /** A page of a list and its total: `where` and `params` select, `order` (already quoted) sorts. */
    private async paged<T>(base: TableBase, where: string, params: unknown[], order: string, skip: number, take: number, map: (r: Row) => T): Promise<{ items: T[]; total: number }> {
        return this.session(async ({ db, t }) => {
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${quoteIdent(db.dialect, 'N')} FROM ${t(base)} WHERE ${where}`, params))[0]?.N);
            const page = SqlSiteStore.page(db.dialect, skip, take);
            const rows = await db.query<Row>(`SELECT * FROM ${t(base)} WHERE ${where} ORDER BY ${order}${page.sql}`, [...params, ...page.params]);
            return { items: rows.map(map), total };
        });
    }

    // ------------------------------------------------------------ mappers

    private siteValues(s: SiteRecord): Array<[string, unknown]> {
        return [
            ['Name', s.name], ['PathPrefix', s.pathPrefix], ['Hosts', JSON.stringify(s.hosts)], ['IsolateHost', s.isolateHost ? 1 : 0], ['BaseUrl', s.baseUrl], ['Language', s.language], ['Title', s.title], ['Description', s.description],
            ['LogoMediaId', s.logoMediaId], ['FaviconMediaId', s.faviconMediaId], ['HeaderMenuId', s.headerMenuId], ['FooterMenuId', s.footerMenuId], ['FooterText', s.footerText], ['MediaFolder', s.mediaFolder || null],
            ['Indexable', s.indexable ? 1 : 0], ['Theme', JSON.stringify(s.theme)], ['HomePageId', s.homePageId], ['DataCollections', JSON.stringify(s.dataCollections)], ['Header', s.header], ['Footer', s.footer], ['ThemeId', s.themeId], ['ThemeVersion', s.themeVersion], ['ThemeScheme', s.themeScheme], ['Maintenance', s.maintenance ? JSON.stringify(s.maintenance) : null], ['Texts', s.texts && Object.keys(s.texts).length ? JSON.stringify(s.texts) : null], ['Scripts', s.scripts && s.scripts.length ? JSON.stringify(s.scripts) : null], ['Consent', s.consent && Object.keys(s.consent).length ? JSON.stringify(s.consent) : null], ['Actions', s.actions && s.actions.length ? JSON.stringify(s.actions) : null], ['ActiveVersionId', s.activeVersionId], ['Revision', s.revision],
            ['CreatedAt', s.createdAt], ['UpdatedAt', s.updatedAt],
        ];
    }
    private siteFrom = (r: Row): SiteRecord => ({
        id: String(r.Id), name: String(r.Name), pathPrefix: String(r.PathPrefix), hosts: json<string[]>(r.Hosts, []), isolateHost: flag(r.IsolateHost), baseUrl: String(r.BaseUrl), language: String(r.Language), title: String(r.Title),
        description: String(r.Description), logoMediaId: str(r.LogoMediaId), faviconMediaId: str(r.FaviconMediaId), headerMenuId: str(r.HeaderMenuId), footerMenuId: str(r.FooterMenuId),
        footerText: String(r.FooterText ?? ''), mediaFolder: String(r.MediaFolder ?? ''), indexable: flag(r.Indexable), theme: json(r.Theme, {} as SiteRecord['theme']), homePageId: String(r.HomePageId), dataCollections: json<string[]>(r.DataCollections, []), header: str(r.Header), footer: str(r.Footer), themeId: str(r.ThemeId), themeVersion: str(r.ThemeVersion), themeScheme: str(r.ThemeScheme), maintenance: r.Maintenance ? json<{ message: string }>(r.Maintenance, { message: '' }) : null, texts: r.Texts ? json<Record<string, string>>(r.Texts, {}) : {}, scripts: r.Scripts ? json<SiteScript[]>(r.Scripts, []) : [], consent: r.Consent ? json<SiteConsentTexts>(r.Consent, {}) : {}, actions: r.Actions ? json<SiteAction[]>(r.Actions, []) : [], activeVersionId: str(r.ActiveVersionId),
        revision: num(r.Revision), sourceRevision: num(r.SourceRevision), createdAt: toIso(r.CreatedAt) ?? '', updatedAt: toIso(r.UpdatedAt) ?? '',
    });

    private pageValues(p: PageRecord): Array<[string, unknown]> {
        return [
            ['SiteId', p.siteId], ['ParentId', p.parentId], ['Slug', p.slug], ['Title', p.title], ['Position', p.position], ['Layout', p.layout], ['Document', JSON.stringify(p.document)],
            ['SeoTitle', p.seoTitle], ['SeoDescription', p.seoDescription], ['SeoOgImageMediaId', p.seoOgImageMediaId], ['SeoCanonicalUrl', p.seoCanonicalUrl], ['SeoNoindex', p.seoNoindex ? 1 : 0],
            ['InSitemap', p.inSitemap ? 1 : 0], ['Header', p.header], ['Footer', p.footer], ['Kind', p.kind], ['ItemCollection', p.itemCollection], ['Status', p.status], ['PublishedRevision', p.publishedRevision], ['PublishedAt', p.publishedAt], ['Revision', p.revision],
            ['CreatedAt', p.createdAt], ['UpdatedAt', p.updatedAt], ['CreatedBy', p.createdBy], ['UpdatedBy', p.updatedBy],
        ];
    }
    private pageFrom = (r: Row): PageRecord => ({
        id: String(r.Id), siteId: String(r.SiteId), parentId: String(r.ParentId), slug: String(r.Slug), title: String(r.Title), position: num(r.Position), layout: String(r.Layout) as PageRecord['layout'],
        document: json(r.Document, { version: 1, blocks: [] } as PageRecord['document']), seoTitle: String(r.SeoTitle ?? ''), seoDescription: String(r.SeoDescription ?? ''), seoOgImageMediaId: str(r.SeoOgImageMediaId),
        seoCanonicalUrl: String(r.SeoCanonicalUrl ?? ''), seoNoindex: flag(r.SeoNoindex), inSitemap: flag(r.InSitemap), header: str(r.Header) ?? 'default', footer: str(r.Footer) ?? 'default', kind: r.Kind === 'item' ? 'item' : 'page', itemCollection: String(r.ItemCollection ?? ''), status: String(r.Status) as PageRecord['status'],
        publishedRevision: numOrNull(r.PublishedRevision), publishedAt: toIso(r.PublishedAt), revision: num(r.Revision), createdAt: toIso(r.CreatedAt) ?? '', updatedAt: toIso(r.UpdatedAt) ?? '',
        createdBy: str(r.CreatedBy), updatedBy: str(r.UpdatedBy),
    });

    private menuFrom = (r: Row): MenuRecord => ({ id: String(r.Id), siteId: String(r.SiteId), name: String(r.Name), items: json(r.Items, []), updatedAt: toIso(r.UpdatedAt) ?? '' });
    private formValues(f: FormRecord): Array<[string, unknown]> {
        return [
            ['SiteId', f.siteId], ['Name', f.name], ['Fields', JSON.stringify(f.fields)], ['SubmitLabel', f.submitLabel], ['SuccessMessage', f.successMessage], ['ErrorMessage', f.errorMessage],
            ['ConsentLabel', f.consentLabel], ['Notify', f.notify ? 1 : 0], ['RetentionDays', f.retentionDays], ['PublicFields', JSON.stringify(f.publicFields)], ['Moderation', f.moderation ? 1 : 0], ['UpdatedAt', f.updatedAt],
        ];
    }
    private formFrom = (r: Row): FormRecord => ({
        id: String(r.Id), siteId: String(r.SiteId), name: String(r.Name), fields: json(r.Fields, []), submitLabel: String(r.SubmitLabel), successMessage: String(r.SuccessMessage),
        errorMessage: String(r.ErrorMessage), consentLabel: str(r.ConsentLabel), notify: flag(r.Notify), retentionDays: num(r.RetentionDays), publicFields: json<string[]>(r.PublicFields, []), moderation: r.Moderation === null || r.Moderation === undefined ? true : flag(r.Moderation), updatedAt: toIso(r.UpdatedAt) ?? '',
    });
    private submissionFrom = (r: Row): SubmissionRecord => ({
        id: String(r.Id), formId: String(r.FormId), siteId: String(r.SiteId), createdAt: toIso(r.CreatedAt) ?? '', data: json(r.Data, {}), pagePath: String(r.PagePath ?? ''), ipHash: String(r.IpHash ?? ''),
        status: String(r.Status) as SubmissionStatus,
    });
    private mediaFrom = (r: Row): MediaRecord => ({
        id: String(r.Id), siteId: String(r.SiteId), path: String(r.Path), fileName: String(r.FileName), contentType: String(r.ContentType), etag: String(r.Etag ?? ''), size: num(r.Size), width: numOrNull(r.Width), height: numOrNull(r.Height),
        alt: String(r.Alt ?? ''), decorative: flag(r.Decorative), createdAt: toIso(r.CreatedAt) ?? '', createdBy: str(r.CreatedBy),
    });
    /** What a version carries besides its columns, as JSON (null when nothing). */
    private static metaOf(v: VersionRecord): string | null {
        const meta = { ...(v.themeSource ? { themeSource: v.themeSource, themeTrusted: v.themeTrusted === true } : {}), ...(v.themeScripts?.length ? { themeScripts: v.themeScripts } : {}), ...(v.scriptIds?.length ? { scriptIds: v.scriptIds } : {}), ...(v.scriptLabels ? { scriptLabels: v.scriptLabels } : {}), ...(v.packs?.length ? { packs: v.packs } : {}) };
        return Object.keys(meta).length ? JSON.stringify(meta) : null;
    }

    private versionFrom = (r: Row): VersionRecord => ({
        id: String(r.Id), siteId: String(r.SiteId), number: num(r.Number), createdAt: toIso(r.CreatedAt) ?? '', createdBy: str(r.CreatedBy), engineVersion: String(r.EngineVersion),
        routes: json(r.Routes, []), fileCount: num(r.FileCount), note: String(r.Note ?? ''), warnings: json<string[]>(r.Warnings, []),
        ...(r.SiteRevision === null || r.SiteRevision === undefined ? {} : { siteRevision: num(r.SiteRevision) }),
        ...(r.SourceRevision === null || r.SourceRevision === undefined ? {} : { sourceRevision: num(r.SourceRevision) }),
        ...(r.ThemeId === null || r.ThemeId === undefined ? {} : { themeId: String(r.ThemeId), themeVersion: String(r.ThemeVersion ?? '') }),
        ...(r.ScriptHosts ? { scriptHosts: json<string[]>(r.ScriptHosts, []) } : {}),
        ...(r.Kind === 'text' ? { kind: 'text' as const, baseId: String(r.BaseId ?? '') } : {}),
        ...(r.Meta ? json<Record<string, unknown>>(r.Meta, {}) : {}),
    });
    private fileFrom = (r: Row): VersionFileRecord => ({ path: String(r.Path), contentType: String(r.ContentType), status: num(r.Status), content: String(r.Content ?? ''), etag: String(r.ETag), ...(r.Encoding === 'base64' ? { encoding: 'base64' as const } : {}) });
    private redirectFrom = (r: Row): RedirectRecord => ({ id: String(r.Id), siteId: String(r.SiteId), fromPath: String(r.FromPath), toPath: String(r.ToPath), auto: flag(r.Auto), createdAt: toIso(r.CreatedAt) ?? '' });

    /** Locks the row (SQLite: the transaction is exclusive) and compares its revision with the expected one. */
    private async checkRevision({ db, t, q }: Ctx, base: TableBase, id: string, expected: number) {
        const lock = db.dialect === 'postgres' || db.dialect === 'mysql' ? ' FOR UPDATE' : '';
        const hint = db.dialect === 'mssql' ? ' WITH (UPDLOCK, HOLDLOCK)' : '';
        const rows = await db.query<Row>(`SELECT ${q('Revision')} FROM ${t(base)}${hint} WHERE ${q('Id')} = ?${lock}`, [id]);
        if (num(rows[0]?.Revision) !== expected) throw new RevisionConflictError();
    }

    // ------------------------------------------------------------ sites

    getSite(id: string) {
        return this.one('SiteSites', [['Id', id]], this.siteFrom);
    }
    async listSites() {
        return this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT * FROM ${t('SiteSites')} ORDER BY ${q('CreatedAt')}, ${q('Id')}`)).map(this.siteFrom));
    }
    async saveSite(site: SiteRecord, options: { create: boolean; expectedRevision?: number; built?: boolean }) {
        await this.tx(async (c) => {
            if (options.create) return this.insertNew(c, 'SiteSites', [['Id', site.id], ...this.siteValues(site), ['SourceRevision', 0]], 'site');
            if (options.expectedRevision !== undefined) await this.checkRevision(c, 'SiteSites', site.id, options.expectedRevision);
            // An ordinary save never writes the publish state (the active version): publish and activate own it, so a save racing them cannot undo them. Nor the source revision:
            // it is raised here, in this transaction, when the save changes what feeds the live pages
            const before = (await c.db.query<Row>(`SELECT * FROM ${c.t('SiteSites')} WHERE ${c.q('Id')} = ?`, [site.id]))[0];
            await this.update(c, 'SiteSites', this.siteValues(site).filter(([n]) => n !== 'ActiveVersionId'), [['Id', site.id]]);
            if (before && !options.built && siteFeedsDiffer(this.siteFrom(before), site)) await this.raiseSite(c, site.id);
        });
    }
    async bumpSource(siteIds: string[]) {
        if (!siteIds.length) return;
        await this.tx(async (c) => {
            for (const id of siteIds) await this.raiseSite(c, id);
        });
    }
    async deleteSite(id: string) {
        await this.tx(async ({ db, t, q }) => {
            const pageIds = `SELECT ${q('Id')} FROM ${t('SitePages')} WHERE ${q('SiteId')} = ?`;
            const versionIds = `SELECT ${q('Id')} FROM ${t('SiteVersions')} WHERE ${q('SiteId')} = ?`;
            await db.query(`DELETE FROM ${t('SiteRevisions')} WHERE ${q('PageId')} IN (${pageIds})`, [id]);
            await db.query(`DELETE FROM ${t('SiteVersionFiles')} WHERE ${q('VersionId')} IN (${versionIds})`, [id]);
            await db.query(`DELETE FROM ${t('SiteVersionSources')} WHERE ${q('VersionId')} IN (${versionIds})`, [id]);
            for (const base of ['SiteActionCounters', 'SiteActionPresses', 'SiteSubmissions', 'SiteRedirects', 'SiteVersions', 'SiteMedia', 'SiteForms', 'SiteMenus', 'SiteParts', 'SitePages'] as const) {
                await db.query(`DELETE FROM ${t(base)} WHERE ${q('SiteId')} = ?`, [id]);
            }
            await db.query(`DELETE FROM ${t('SiteSites')} WHERE ${q('Id')} = ?`, [id]);
        });
    }
    async routingTable(): Promise<RoutingEntry[]> {
        return this.session(async ({ db, t, q }) => {
            const rows = await db.query<Row>(`SELECT ${q('Id')}, ${q('PathPrefix')}, ${q('Hosts')}, ${q('BaseUrl')}, ${q('ActiveVersionId')}, ${q('Maintenance')} FROM ${t('SiteSites')} WHERE ${q('ActiveVersionId')} IS NOT NULL`);
            return rows.map((r) => ({ siteId: String(r.Id), pathPrefix: String(r.PathPrefix), hosts: json<string[]>(r.Hosts, []), ...(r.BaseUrl ? { baseUrl: String(r.BaseUrl) } : {}), activeVersionId: String(r.ActiveVersionId), ...(r.Maintenance ? (() => { const m = json<{ message: string; retryAfter?: number }>(r.Maintenance, { message: '' }); return { maintenance: m.message, ...(m.retryAfter ? { retryAfter: m.retryAfter } : {}) }; })() : {}) }));
        });
    }
    async isolatedHosts() {
        return this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT ${q('Id')}, ${q('Hosts')} FROM ${t('SiteSites')} WHERE ${q('IsolateHost')} = 1`)).map((r) => ({ siteId: String(r.Id), hosts: json<string[]>(r.Hosts, []) })).filter((e) => e.hosts.length > 0));
    }
    async countSites() {
        return this.session(async ({ db, t, q }) => num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('SiteSites')}`))[0]?.N));
    }

    // ------------------------------------------------------------ pages

    getPage(id: string) {
        return this.one('SitePages', [['Id', id]], this.pageFrom);
    }
    async listPages(siteId: string) {
        return this.session(async ({ db, t, q }) =>
            (await db.query<Row>(`SELECT * FROM ${t('SitePages')} WHERE ${q('SiteId')} = ? ORDER BY ${q('ParentId')}, ${q('Position')}, ${q('Slug')}`, [siteId])).map(this.pageFrom),
        );
    }
    async countPages(siteId?: string) {
        return this.session(async ({ db, t, q }) => num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('SitePages')}${siteId ? ` WHERE ${q('SiteId')} = ?` : ''}`, siteId ? [siteId] : []))[0]?.N));
    }
    async savePage(page: PageRecord, options: { create: boolean; revision?: RevisionRecord; keepRevisions: number; expectedRevision?: number }) {
        try {
            await this.tx(async (c) => {
                if (options.create) await this.insertNew(c, 'SitePages', [['Id', page.id], ...this.pageValues(page)], 'page');
                else {
                    if (options.expectedRevision !== undefined) await this.checkRevision(c, 'SitePages', page.id, options.expectedRevision);
                    // Likewise the page's publish state (status, published revision and time) is written only by publish and unpublish
                    await this.update(c, 'SitePages', this.pageValues(page).filter(([n]) => !PAGE_PUBLISH_COLUMNS.includes(n)), [['Id', page.id]]);
                }
                if (options.revision) {
                    const r = options.revision;
                    await this.remove(c, 'SiteRevisions', [['PageId', r.pageId], ['Revision', r.revision]]);
                    await this.insert(c, 'SiteRevisions', [['PageId', r.pageId], ['Revision', r.revision], ['Snapshot', JSON.stringify(r.snapshot)], ['CreatedAt', r.createdAt], ['CreatedBy', r.createdBy]]);
                    // The last `keepRevisions` stay, and the published one
                    const stored = options.create ? undefined : numOrNull((await c.db.query<Row>(`SELECT ${c.q('PublishedRevision')} FROM ${c.t('SitePages')} WHERE ${c.q('Id')} = ?`, [page.id]))[0]?.PublishedRevision);
                    await c.db.query(`DELETE FROM ${c.t('SiteRevisions')} WHERE ${c.q('PageId')} = ? AND ${c.q('Revision')} <= ? AND ${c.q('Revision')} <> ?`, [r.pageId, r.revision - options.keepRevisions, (options.create ? page.publishedRevision : stored) ?? -1]);
                }
            });
        } catch (err) {
            if (isUniqueViolation(err)) throw new StoreConflictError('page slug');
            // a create that failed on a unique index: the id taken ('page') or the slug ('page slug') — told apart by looking after the rollback
            if (err instanceof StoreConflictError && err.what === 'page' && options.create && !(await this.getPage(page.id))) throw new StoreConflictError('page slug');
            throw err;
        }
    }
    async movePages(moves: Array<{ id: string; parentId: string; position: number; touch: boolean }>, updatedAt: string, updatedBy: string | null) {
        try {
            await this.tx(async (c) => {
                for (const m of moves) {
                    await this.update(c, 'SitePages', [['ParentId', m.parentId], ['Position', m.position], ...(m.touch ? ([['UpdatedAt', updatedAt], ['UpdatedBy', updatedBy]] as Array<[string, unknown]>) : [])], [['Id', m.id]]);
                }
            });
        } catch (err) {
            if (isUniqueViolation(err)) throw new StoreConflictError('page slug');
            throw err;
        }
    }
    async deletePage(id: string) {
        await this.tx(async (c) => {
            await this.remove(c, 'SiteRevisions', [['PageId', id]]);
            await this.remove(c, 'SitePages', [['Id', id]]);
        });
    }

    // ------------------------------------------------------------ revisions

    async listRevisions(pageId: string, skip: number, take: number) {
        const { items, total } = await this.paged('SiteRevisions', `${quoteIdent(this.connection.dialect, 'PageId')} = ?`, [pageId], `${quoteIdent(this.connection.dialect, 'Revision')} DESC`, skip, take, (r) => ({
            revision: num(r.Revision),
            createdAt: toIso(r.CreatedAt) ?? '',
            createdBy: str(r.CreatedBy),
        }));
        return { items, total };
    }
    private revisionFrom = (r: Row): RevisionRecord => ({ pageId: String(r.PageId), revision: num(r.Revision), snapshot: json(r.Snapshot, {} as RevisionRecord['snapshot']), createdAt: toIso(r.CreatedAt) ?? '', createdBy: str(r.CreatedBy) });
    getRevision(pageId: string, revision: number) {
        return this.one('SiteRevisions', [['PageId', pageId], ['Revision', revision]], this.revisionFrom);
    }
    async getRevisions(keys: Array<{ pageId: string; revision: number }>) {
        const out: RevisionRecord[] = [];
        await this.session(async ({ db, t, q }) => {
            for (let i = 0; i < keys.length; i += CHUNK / 2) {
                const part = keys.slice(i, i + CHUNK / 2);
                const where = part.map(() => `(${q('PageId')} = ? AND ${q('Revision')} = ?)`).join(' OR ');
                const rows = await db.query<Row>(`SELECT * FROM ${t('SiteRevisions')} WHERE ${where}`, part.flatMap((k) => [k.pageId, k.revision]));
                for (const r of rows) out.push(this.revisionFrom(r));
            }
        });
        return out;
    }

    // ------------------------------------------------------------ menus

    listMenus(siteId: string) {
        return this.many('SiteMenus', [['SiteId', siteId]], [`${quoteIdent(this.connection.dialect, 'Name')}`, `${quoteIdent(this.connection.dialect, 'Id')}`], this.menuFrom);
    }
    getMenu(id: string) {
        return this.one('SiteMenus', [['Id', id]], this.menuFrom);
    }
    async saveMenu(menu: MenuRecord, options: { create: boolean }) {
        const values: Array<[string, unknown]> = [['SiteId', menu.siteId], ['Name', menu.name], ['Items', JSON.stringify(menu.items)], ['UpdatedAt', menu.updatedAt]];
        await this.tx(async (c) => {
            if (options.create) await this.insertNew(c, 'SiteMenus', [['Id', menu.id], ...values], 'menu');
            else await this.update(c, 'SiteMenus', values, [['Id', menu.id]]);
            await this.raiseSite(c, menu.siteId);
        });
    }
    async deleteMenu(id: string) {
        await this.tx(async (c) => {
            const row = (await c.db.query<Row>(`SELECT ${c.q('SiteId')} FROM ${c.t('SiteMenus')} WHERE ${c.q('Id')} = ?`, [id]))[0];
            await this.remove(c, 'SiteMenus', [['Id', id]]);
            if (row) await this.raiseSite(c, String(row.SiteId));
        });
    }

    // ------------------------------------------------------------ parts

    private partFrom = (r: Row): PartRecord => ({
        id: String(r.Id), siteId: String(r.SiteId), kind: String(r.Kind) as PartRecord['kind'], name: String(r.Name), document: json(r.Document, { version: 1, blocks: [] } as PartRecord['document']),
        revision: num(r.Revision), createdAt: toIso(r.CreatedAt) ?? '', updatedAt: toIso(r.UpdatedAt) ?? '', createdBy: str(r.CreatedBy), updatedBy: str(r.UpdatedBy),
    });
    listParts(siteId: string) {
        const d = this.connection.dialect;
        return this.many('SiteParts', [['SiteId', siteId]], [quoteIdent(d, 'Kind'), quoteIdent(d, 'Name'), quoteIdent(d, 'Id')], this.partFrom);
    }
    getPart(id: string) {
        return this.one('SiteParts', [['Id', id]], this.partFrom);
    }
    async savePart(part: PartRecord, options: { create: boolean; expectedRevision?: number }) {
        const values: Array<[string, unknown]> = [
            ['SiteId', part.siteId], ['Kind', part.kind], ['Name', part.name], ['Document', JSON.stringify(part.document)], ['Revision', part.revision], ['CreatedAt', part.createdAt], ['UpdatedAt', part.updatedAt],
            ['CreatedBy', part.createdBy], ['UpdatedBy', part.updatedBy],
        ];
        await this.tx(async (c) => {
            if (options.create) {
                await this.insertNew(c, 'SiteParts', [['Id', part.id], ...values], 'part');
            } else {
                if (options.expectedRevision !== undefined) await this.checkRevision(c, 'SiteParts', part.id, options.expectedRevision);
                await this.update(c, 'SiteParts', values, [['Id', part.id]]);
            }
            if ((BUNDLE_PART_KINDS as readonly string[]).includes(part.kind)) await this.raiseSite(c, part.siteId);
        });
    }
    async deletePart(id: string) {
        await this.tx(async (c) => {
            const row = (await c.db.query<Row>(`SELECT ${c.q('SiteId')}, ${c.q('Kind')} FROM ${c.t('SiteParts')} WHERE ${c.q('Id')} = ?`, [id]))[0];
            await this.remove(c, 'SiteParts', [['Id', id]]);
            // only the kinds the engine renders feed pages; `snippet` and `template` are library items for the editor
            if (row && (BUNDLE_PART_KINDS as readonly string[]).includes(String(row.Kind))) await this.raiseSite(c, String(row.SiteId));
        });
    }

    // ------------------------------------------------------------ forms and submissions

    listForms(siteId: string) {
        return this.many('SiteForms', [['SiteId', siteId]], [quoteIdent(this.connection.dialect, 'Name'), quoteIdent(this.connection.dialect, 'Id')], this.formFrom);
    }
    getForm(id: string) {
        return this.one('SiteForms', [['Id', id]], this.formFrom);
    }
    async saveForm(form: FormRecord, options: { create: boolean }) {
        await this.tx((c) => (options.create ? this.insertNew(c, 'SiteForms', [['Id', form.id], ...this.formValues(form)], 'form') : this.update(c, 'SiteForms', this.formValues(form), [['Id', form.id]])));
    }
    async deleteForm(id: string) {
        await this.tx(async (c) => {
            await this.remove(c, 'SiteSubmissions', [['FormId', id]]);
            await this.remove(c, 'SiteForms', [['Id', id]]);
        });
    }
    async submissionCounts(formIds: string[]) {
        const out: Record<string, { total: number; new: number }> = {};
        for (const id of formIds) out[id] = { total: 0, new: 0 };
        await this.session(async ({ db, t, q }) => {
            for (let i = 0; i < formIds.length; i += CHUNK) {
                const part = formIds.slice(i, i + CHUNK);
                const rows = await db.query<Row>(`SELECT ${q('FormId')}, ${q('Status')}, COUNT(*) AS ${q('N')} FROM ${t('SiteSubmissions')} WHERE ${q('FormId')} IN (${marks(part.length)}) GROUP BY ${q('FormId')}, ${q('Status')}`, part);
                for (const r of rows) {
                    const c = out[String(r.FormId)];
                    if (!c) continue;
                    c.total += num(r.N);
                    if (String(r.Status) === 'new') c.new += num(r.N);
                }
            }
        });
        return out;
    }
    async newSubmissionCount() {
        return this.session(async ({ db, t, q }) => num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('SiteSubmissions')} WHERE ${q('Status')} = ?`, ['new']))[0]?.N));
    }
    getSubmission(id: string) {
        return this.one('SiteSubmissions', [['Id', id]], this.submissionFrom);
    }
    async saveSubmission(s: SubmissionRecord) {
        await this.tx((c) =>
            this.insert(c, 'SiteSubmissions', [['Id', s.id], ['FormId', s.formId], ['SiteId', s.siteId], ['CreatedAt', s.createdAt], ['Data', JSON.stringify(s.data)], ['PagePath', s.pagePath], ['IpHash', s.ipHash], ['Status', s.status]]),
        );
    }
    async setSubmissionStatus(id: string, status: SubmissionStatus) {
        await this.tx((c) => this.update(c, 'SiteSubmissions', [['Status', status]], [['Id', id]]));
    }
    async deleteSubmission(id: string) {
        await this.tx((c) => this.remove(c, 'SiteSubmissions', [['Id', id]]));
    }
    async setSubmissionData(id: string, data: Record<string, string | boolean>) {
        await this.tx((c) => this.update(c, 'SiteSubmissions', [['Data', JSON.stringify(data)]], [['Id', id]]));
    }
    async listSubmissions(formId: string, status: SubmissionStatus | SubmissionStatus[] | undefined, skip: number, take: number) {
        const q = (n: string) => quoteIdent(this.connection.dialect, n);
        const wanted = status === undefined ? [] : Array.isArray(status) ? status : [status];
        return this.paged('SiteSubmissions', `${q('FormId')} = ?${wanted.length ? ` AND ${q('Status')} IN (${wanted.map(() => '?').join(', ')})` : ''}`, [formId, ...wanted], `${q('CreatedAt')} DESC, ${q('Id')} DESC`, skip, take, this.submissionFrom);
    }
    allSubmissions(formId: string) {
        const q = (n: string) => quoteIdent(this.connection.dialect, n);
        return this.many('SiteSubmissions', [['FormId', formId]], [q('CreatedAt'), q('Id')], this.submissionFrom);
    }
    async submissionsAfter(formId: string, after: { createdAt: string; id: string } | undefined, take: number) {
        return this.session(async ({ db, t, q }) => {
            const where = `${q('FormId')} = ?${after ? ` AND (${q('CreatedAt')} > ? OR (${q('CreatedAt')} = ? AND ${q('Id')} > ?))` : ''}`;
            const params = after ? [formId, after.createdAt, after.createdAt, after.id] : [formId];
            const page = SqlSiteStore.page(db.dialect, 0, take);
            const rows = await db.query<Row>(`SELECT * FROM ${t('SiteSubmissions')} WHERE ${where} ORDER BY ${q('CreatedAt')}, ${q('Id')}${page.sql}`, [...params, ...page.params]);
            return rows.map(this.submissionFrom);
        });
    }
    async countSubmissionsByIp(formId: string, ipHash: string, since: string) {
        return this.session(async ({ db, t, q }) =>
            num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('SiteSubmissions')} WHERE ${q('FormId')} = ? AND ${q('IpHash')} = ? AND ${q('CreatedAt')} >= ?`, [formId, ipHash, since]))[0]?.N),
        );
    }
    async addPress(p: ActionPressRecord) {
        await this.tx(async (c) => {
            await this.insert(c, 'SiteActionPresses', [['Id', p.id], ['SiteId', p.siteId], ['ActionId', p.actionId], ['At', p.at], ['IpHash', p.ipHash]]);
        });
        await this.bump(p.siteId, p.actionId, { pressed: 1, lastPressedAt: p.at });
    }
    async addRefusals(siteId: string, actionId: string, count: number, at: string, reason: string) {
        await this.bump(siteId, actionId, { refused: count, lastRefusedAt: at, reason });
    }
    /** The counter row of an action moved in place (made when it is not there: a second writer that made it first is retried as an update). */
    private async bump(siteId: string, actionId: string, by: { pressed?: number; refused?: number; lastPressedAt?: string; lastRefusedAt?: string; reason?: string }) {
        const write = (create: boolean) =>
            this.tx(async (c) => {
                const { db, t, q } = c;
                const found = (await db.query<Row>(`SELECT ${q('Pressed')} FROM ${t('SiteActionCounters')} WHERE ${q('SiteId')} = ? AND ${q('ActionId')} = ?`, [siteId, actionId]))[0];
                if (!found) {
                    if (!create) throw new StoreConflictError('counter');
                    await this.insert(c, 'SiteActionCounters', [['SiteId', siteId], ['ActionId', actionId], ['Pressed', by.pressed ?? 0], ['Refused', by.refused ?? 0], ['LastPressedAt', by.lastPressedAt ?? null], ['LastRefusedAt', by.lastRefusedAt ?? null], ['LastRefusedReason', by.lastRefusedAt ? by.reason ?? 'refused' : null]]);
                    return;
                }
                await db.query(
                    `UPDATE ${t('SiteActionCounters')} SET ${[`${q('Pressed')} = ${q('Pressed')} + ?`, `${q('Refused')} = ${q('Refused')} + ?`, ...(by.lastPressedAt ? [`${q('LastPressedAt')} = ?`] : []), ...(by.lastRefusedAt ? [`${q('LastRefusedAt')} = ?`, `${q('LastRefusedReason')} = ?`] : [])].join(', ')} WHERE ${q('SiteId')} = ? AND ${q('ActionId')} = ?`,
                    [by.pressed ?? 0, by.refused ?? 0, ...(by.lastPressedAt ? [by.lastPressedAt] : []), ...(by.lastRefusedAt ? [by.lastRefusedAt, by.reason ?? 'refused'] : []), siteId, actionId],
                );
            });
        try {
            await write(true);
        } catch (err) {
            // two writers made the first row at once: the loser adds to it
            if (!isUniqueViolation(err)) throw err;
            await write(false);
        }
    }
    async pressStats(siteId: string, actionId: string, since7Days: string): Promise<ActionStats> {
        return this.session(async ({ db, t, q }) => {
            const row = (await db.query<Row>(`SELECT ${['Pressed', 'Refused', 'LastPressedAt', 'LastRefusedAt', 'LastRefusedReason'].map(q).join(', ')} FROM ${t('SiteActionCounters')} WHERE ${q('SiteId')} = ? AND ${q('ActionId')} = ?`, [siteId, actionId]))[0];
            const recent = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('SiteActionPresses')} WHERE ${q('SiteId')} = ? AND ${q('ActionId')} = ? AND ${q('At')} >= ?`, [siteId, actionId, since7Days]))[0]?.N);
            return { total: num(row?.Pressed), last7Days: recent, lastAt: str(row?.LastPressedAt), refused: num(row?.Refused), lastRefused: row?.LastRefusedAt ? { at: String(row.LastRefusedAt), reason: str(row.LastRefusedReason) ?? 'refused' } : null };
        });
    }
    async deletePresses(siteId: string, actionId?: string) {
        await this.tx(async ({ db, t, q }) => {
            for (const base of ['SiteActionPresses', 'SiteActionCounters'] as const) {
                await db.query(`DELETE FROM ${t(base)} WHERE ${q('SiteId')} = ?${actionId === undefined ? '' : ` AND ${q('ActionId')} = ?`}`, actionId === undefined ? [siteId] : [siteId, actionId]);
            }
        });
    }
    async purgePresses(before: string) {
        await this.tx(({ db, t, q }) => db.query(`DELETE FROM ${t('SiteActionPresses')} WHERE ${q('At')} < ?`, [before]));
    }
    async purgeSubmissions(formId: string, before: string) {
        return this.tx(async ({ db, t, q }) => {
            const n = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('SiteSubmissions')} WHERE ${q('FormId')} = ? AND ${q('CreatedAt')} < ? AND ${q('Status')} <> 'approved'`, [formId, before]))[0]?.N);
            if (n > 0) await db.query(`DELETE FROM ${t('SiteSubmissions')} WHERE ${q('FormId')} = ? AND ${q('CreatedAt')} < ? AND ${q('Status')} <> 'approved'`, [formId, before]);
            return n;
        });
    }

    // ------------------------------------------------------------ data sets

    private datasetFrom = (r: Row): DatasetRecord => ({
        id: String(r.Id), name: String(r.Name), source: String(r.Source), query: String(r.Query), keyField: str(r.KeyField), fields: json(r.Fields, []), createdAt: toIso(r.CreatedAt) ?? '', updatedAt: toIso(r.UpdatedAt) ?? '',
    });
    private datasetValues(d: DatasetRecord): Array<[string, unknown]> {
        return [['Name', d.name], ['Source', d.source], ['Query', d.query], ['KeyField', d.keyField], ['Fields', JSON.stringify(d.fields)], ['CreatedAt', d.createdAt], ['UpdatedAt', d.updatedAt]];
    }
    getDataset(id: string) {
        return this.one('SiteDatasets', [['Id', id]], this.datasetFrom);
    }
    async listDatasets(skip: number, take: number) {
        const q = (n: string) => quoteIdent(this.connection.dialect, n);
        return this.paged('SiteDatasets', '1 = 1', [], `${q('Name')}, ${q('Id')}`, skip, take, this.datasetFrom);
    }
    allDatasets() {
        return this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT * FROM ${t('SiteDatasets')} ORDER BY ${q('Name')}, ${q('Id')}`)).map(this.datasetFrom));
    }
    async saveDataset(d: DatasetRecord, options: { create: boolean }) {
        await this.tx((c) => (options.create ? this.insertNew(c, 'SiteDatasets', [['Id', d.id], ...this.datasetValues(d)], 'dataset') : this.update(c, 'SiteDatasets', this.datasetValues(d), [['Id', d.id]])));
    }
    async deleteDataset(id: string) {
        await this.tx((c) => this.remove(c, 'SiteDatasets', [['Id', id]]));
    }

    // ------------------------------------------------------------ media

    getMedia(id: string) {
        return this.one('SiteMedia', [['Id', id]], this.mediaFrom);
    }
    getMediaByPath(siteId: string, path: string) {
        return this.one('SiteMedia', [['SiteId', siteId], ['Path', path]], this.mediaFrom);
    }
    async mediaAtPaths(paths: string[]) {
        const out: MediaRecord[] = [];
        for (let i = 0; i < paths.length; i += CHUNK) {
            const part = paths.slice(i, i + CHUNK);
            out.push(...(await this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT * FROM ${t('SiteMedia')} WHERE ${q('Path')} IN (${marks(part.length)})`, part)).map(this.mediaFrom))));
        }
        return out;
    }
    async mediaUnder(folder: string) {
        const prefix = folder.endsWith('/') ? folder : `${folder}/`;
        return this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT * FROM ${t('SiteMedia')} WHERE ${q('Path')} = ? OR ${q('Path')} LIKE ? ESCAPE '!'`, [folder, `${likeEscape(prefix)}%`])).map(this.mediaFrom));
    }
    async listMedia(siteId: string, q: string | undefined, skip: number, take: number) {
        const id = (n: string) => quoteIdent(this.connection.dialect, n);
        const like = q ? `%${likeEscape(q.toLowerCase())}%` : undefined;
        const where = `${id('SiteId')} = ?${like ? ` AND (LOWER(${id('FileName')}) LIKE ? ESCAPE '!' OR LOWER(${id('Alt')}) LIKE ? ESCAPE '!')` : ''}`;
        return this.paged('SiteMedia', where, like ? [siteId, like, like] : [siteId], `${id('CreatedAt')} DESC, ${id('Id')} DESC`, skip, take, this.mediaFrom);
    }
    allMedia(siteId: string) {
        return this.many('SiteMedia', [['SiteId', siteId]], [quoteIdent(this.connection.dialect, 'Id')], this.mediaFrom);
    }
    async patchMedia(id: string, patch: MediaPatch) {
        const columns: Record<keyof MediaPatch, string> = { path: 'Path', fileName: 'FileName', contentType: 'ContentType', etag: 'Etag', size: 'Size', width: 'Width', height: 'Height' };
        const values = (Object.keys(patch) as Array<keyof MediaPatch>).filter((k) => patch[k] !== undefined).map((k): [string, unknown] => [columns[k], patch[k]]);
        if (!values.length) return;
        await this.tx(async (c) => {
            const row = (await c.db.query<Row>(`SELECT * FROM ${c.t('SiteMedia')} WHERE ${c.q('Id')} = ?`, [id]))[0];
            await this.update(c, 'SiteMedia', values, [['Id', id]]);
            // a replaced file (other bytes) or a moved one (other address) changes the pages that show it; a new alt text or display name does not
            if (row && mediaPatchFeeds(this.mediaFrom(row), patch)) await this.raiseSite(c, String(row.SiteId));
        });
    }
    async saveMedia(m: MediaRecord, options: { create: boolean }) {
        const values: Array<[string, unknown]> = [
            ['SiteId', m.siteId], ['Path', m.path], ['FileName', m.fileName], ['ContentType', m.contentType], ['Etag', m.etag], ['Size', m.size], ['Width', m.width], ['Height', m.height], ['Alt', m.alt], ['Decorative', m.decorative ? 1 : 0], ['CreatedAt', m.createdAt], ['CreatedBy', m.createdBy],
        ];
        await this.tx(async (c) => {
            if (options.create) return this.insertNew(c, 'SiteMedia', [['Id', m.id], ...values], 'media');
            const row = (await c.db.query<Row>(`SELECT * FROM ${c.t('SiteMedia')} WHERE ${c.q('Id')} = ?`, [m.id]))[0];
            await this.update(c, 'SiteMedia', values, [['Id', m.id]]);
            if (row && mediaPatchFeeds(this.mediaFrom(row), m)) await this.raiseSite(c, m.siteId);
        });
    }
    async deleteMedia(id: string) {
        await this.tx((c) => this.remove(c, 'SiteMedia', [['Id', id]]));
    }

    // ------------------------------------------------------------ themes

    /** The columns of a listing: everything but the packed file. */
    private static readonly THEME_COLUMNS = ['Id', 'Version', 'Name', 'Author', 'Description', 'Source', 'Package', 'Integrity', 'Manifest', 'HasScripts', 'Size', 'InstalledAt', 'InstalledBy', 'Trust'];
    private themeFrom = (r: Row): ThemeRecord => ({
        id: String(r.Id), version: String(r.Version), name: String(r.Name), author: String(r.Author ?? ''), description: String(r.Description ?? ''), source: String(r.Source) as ThemeRecord['source'],
        package: str(r.Package), integrity: String(r.Integrity ?? ''), manifest: json(r.Manifest, {} as ThemeRecord['manifest']), hasScripts: flag(r.HasScripts), size: num(r.Size),
        installedAt: toIso(r.InstalledAt) ?? '', installedBy: str(r.InstalledBy), ...(r.Trust ? { trust: json<ThemeTrust>(r.Trust, { trusted: false }) } : {}),
    });
    private themeFileFrom = (r: Row): ThemeFileRecord => ({ path: String(r.Path), contentType: String(r.ContentType), size: num(r.Size), hash: String(r.Hash), content: String(r.Content ?? '') });

    getTheme(id: string) {
        return this.session(async ({ db, t, q }) => {
            const rows = await db.query<Row>(`SELECT ${SqlSiteStore.THEME_COLUMNS.map(q).join(', ')} FROM ${t('SiteThemes')} WHERE ${q('Id')} = ?`, [id]);
            return rows[0] ? this.themeFrom(rows[0]) : undefined;
        });
    }
    async listThemes(queryText: string | undefined, skip: number, take: number) {
        return this.session(async ({ db, t, q }) => {
            const needle = queryText?.trim().toLowerCase();
            const like = needle ? `%${likeEscape(needle)}%` : undefined;
            const where = like ? `(${['Id', 'Name', 'Author', 'Description'].map((c) => `LOWER(${q(c)}) LIKE ? ESCAPE '!'`).join(' OR ')})` : '1 = 1';
            const params = like ? [like, like, like, like] : [];
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('SiteThemes')} WHERE ${where}`, params))[0]?.N);
            const page = SqlSiteStore.page(db.dialect, skip, take);
            const rows = await db.query<Row>(`SELECT ${SqlSiteStore.THEME_COLUMNS.map(q).join(', ')} FROM ${t('SiteThemes')} WHERE ${where} ORDER BY ${q('Name')}, ${q('Id')}${page.sql}`, [...params, ...page.params]);
            return { items: rows.map(this.themeFrom), total };
        });
    }
    async allThemes() {
        return this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT ${SqlSiteStore.THEME_COLUMNS.map(q).join(', ')} FROM ${t('SiteThemes')} ORDER BY ${q('Name')}, ${q('Id')}`)).map(this.themeFrom));
    }
    async listThemeFiles(themeId: string) {
        return this.session(async ({ db, t, q }) =>
            (await db.query<Row>(`SELECT ${['Path', 'ContentType', 'Size', 'Hash'].map(q).join(', ')} FROM ${t('SiteThemeFiles')} WHERE ${q('ThemeId')} = ? ORDER BY ${q('Path')}`, [themeId])).map((r) => {
                const { content: _content, ...rest } = this.themeFileFrom(r);
                return rest;
            }),
        );
    }
    getThemeFile(themeId: string, path: string) {
        return this.one('SiteThemeFiles', [['ThemeId', themeId], ['Path', path]], this.themeFileFrom);
    }
    readThemeFiles(themeId: string) {
        return this.many('SiteThemeFiles', [['ThemeId', themeId]], [quoteIdent(this.connection.dialect, 'Path')], this.themeFileFrom);
    }
    async saveTheme(theme: ThemeRecord, files: ThemeFileRecord[], options: { replace: boolean }) {
        try {
            await this.tx(async (c) => {
                const { db, t, q } = c;
                const exists = (await db.query<Row>(`SELECT 1 AS ${q('X')} FROM ${t('SiteThemes')} WHERE ${q('Id')} = ?`, [theme.id])).length > 0;
                if (exists && !options.replace) throw new StoreConflictError('theme');
                if (exists) {
                    await this.remove(c, 'SiteThemeFiles', [['ThemeId', theme.id]]);
                    await this.remove(c, 'SiteThemes', [['Id', theme.id]]);
                    // a theme is global: the sites that use it get other files
                    await this.raiseThemeUsers(c, theme.id);
                }
                await this.insert(c, 'SiteThemes', [
                    ['Id', theme.id], ['Version', theme.version], ['Name', theme.name], ['Author', theme.author], ['Description', theme.description], ['Source', theme.source], ['Package', theme.package],
                    ['Integrity', theme.integrity], ['Manifest', JSON.stringify(theme.manifest)], ['HasScripts', theme.hasScripts ? 1 : 0], ['Size', theme.size], ['InstalledAt', theme.installedAt], ['InstalledBy', theme.installedBy], ['Trust', theme.trust ? JSON.stringify(theme.trust) : null],
                ]);
                // One file per insert: a file is up to 5 MB of text, never batch them
                for (const f of files) await this.insert(c, 'SiteThemeFiles', [['ThemeId', theme.id], ['Path', f.path], ['ContentType', f.contentType], ['Size', f.size], ['Hash', f.hash], ['Content', f.content]]);
            });
        } catch (err) {
            if (isUniqueViolation(err)) throw new StoreConflictError('theme');
            throw err;
        }
    }
    async setThemeTrust(id: string, trust: ThemeTrust) {
        let found = false;
        await this.tx(async (c) => {
            const row = (await c.db.query<Row>(`SELECT * FROM ${c.t('SiteThemes')} WHERE ${c.q('Id')} = ?`, [id]))[0];
            found = !!row;
            if (!row) return;
            const wasTrusted = json<ThemeTrust | null>(row.Trust, null)?.trusted === true;
            await this.update(c, 'SiteThemes', [['Trust', JSON.stringify(trust)]], [['Id', id]]);
            // trusting or not changes whether the theme's scripts run, so the pages of the sites that use it
            if (wasTrusted !== (trust.trusted === true) && flag(row.HasScripts)) await this.raiseThemeUsers(c, id);
        });
        return found;
    }
    async deleteTheme(id: string, options: { unlessUsed?: boolean } = {}) {
        let removed = true;
        await this.tx(async (c) => {
            if (options.unlessUsed) {
                const { db, t, q } = c;
                const used = await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('SiteSites')} WHERE ${q('ThemeId')} = ?`, [id]);
                if (num(used[0]?.N) > 0) {
                    removed = false;
                    return;
                }
            }
            await this.remove(c, 'SiteThemeFiles', [['ThemeId', id]]);
            await this.remove(c, 'SiteThemes', [['Id', id]]);
        });
        return removed;
    }
    async sitesUsingTheme(themeId: string) {
        return this.session(async ({ db, t, q }) =>
            (await db.query<Row>(`SELECT ${q('Id')}, ${q('Name')} FROM ${t('SiteSites')} WHERE ${q('ThemeId')} = ? ORDER BY ${q('Name')}, ${q('Id')}`, [themeId])).map((r) => ({ id: String(r.Id), name: String(r.Name) })),
        );
    }
    async themeUsage() {
        return this.session(async ({ db, t, q }) => {
            const rows = await db.query<Row>(`SELECT ${q('ThemeId')}, COUNT(*) AS ${q('N')} FROM ${t('SiteSites')} WHERE ${q('ThemeId')} IS NOT NULL GROUP BY ${q('ThemeId')}`);
            return Object.fromEntries(rows.map((r) => [String(r.ThemeId), num(r.N)]));
        });
    }

    // ------------------------------------------------------------ versions

    getVersion(id: string) {
        return this.one('SiteVersions', [['Id', id]], this.versionFrom);
    }
    async listVersions(siteId: string, skip: number, take: number) {
        return this.paged('SiteVersions', `${quoteIdent(this.connection.dialect, 'SiteId')} = ? AND ${quoteIdent(this.connection.dialect, 'Kind')} IS NULL`, [siteId], `${quoteIdent(this.connection.dialect, 'Number')} DESC`, skip, take, this.versionFrom);
    }
    findTextVariant(baseId: string) {
        return this.one('SiteVersions', [['BaseId', baseId], ['Kind', 'text']], this.versionFrom);
    }
    async lastVersionNumber(siteId: string) {
        return this.session(async ({ db, t, q }) => num((await db.query<Row>(`SELECT MAX(${q('Number')}) AS ${q('N')} FROM ${t('SiteVersions')} WHERE ${q('SiteId')} = ?`, [siteId]))[0]?.N));
    }
    getVersionFile(versionId: string, path: string) {
        return this.one('SiteVersionFiles', [['VersionId', versionId], ['Path', path]], this.fileFrom);
    }
    listVersionFiles(versionId: string) {
        return this.many('SiteVersionFiles', [['VersionId', versionId]], [quoteIdent(this.connection.dialect, 'Path')], this.fileFrom);
    }
    async getVersionSource(id: string) {
        return this.session(async ({ db, t, q }) => str((await db.query<Row>(`SELECT ${q('Source')} FROM ${t('SiteVersionSources')} WHERE ${q('VersionId')} = ?`, [id]))[0]?.Source) ?? undefined);
    }
    async deleteVersion(id: string) {
        await this.tx(async (c) => {
            // the store never leaves a site pointing at a version that is gone, whoever asks and whenever
            if ((await c.db.query(`SELECT 1 AS x FROM ${c.t('SiteSites')} WHERE ${c.q('ActiveVersionId')} = ?`, [id])).length > 0) throw new StoreConflictError('active version');
            await this.remove(c, 'SiteVersionSources', [['VersionId', id]]);
            await this.remove(c, 'SiteVersionFiles', [['VersionId', id]]);
            await this.remove(c, 'SiteVersions', [['Id', id]]);
        });
    }
    async setActiveVersion(siteId: string, versionId: string | null, updatedAt: string) {
        await this.tx((c) => this.update(c, 'SiteSites', [['ActiveVersionId', versionId], ['UpdatedAt', updatedAt]], [['Id', siteId]]));
    }
    async commitPublish(commit: PublishCommit): Promise<string[]> {
        try {
            return await this.tx(async (c) => {
                const { db, t, q } = c;
                const v = commit.version;
                await this.insert(c, 'SiteVersions', [
                    ['Id', v.id], ['SiteId', v.siteId], ['Number', v.number], ['CreatedAt', v.createdAt], ['CreatedBy', v.createdBy], ['EngineVersion', v.engineVersion], ['Routes', JSON.stringify(v.routes)],
                    ['FileCount', v.fileCount], ['Note', v.note], ['Warnings', JSON.stringify(v.warnings)], ['SiteRevision', v.siteRevision ?? null], ['SourceRevision', v.sourceRevision ?? null], ['ThemeId', v.themeId ?? null], ['ThemeVersion', v.themeId ? (v.themeVersion ?? '') : null], ['ScriptHosts', v.scriptHosts?.length ? JSON.stringify(v.scriptHosts) : null], ['Kind', v.kind ?? null], ['BaseId', v.kind === 'text' ? (v.baseId ?? null) : null], ['Meta', SqlSiteStore.metaOf(v)],
                ]);
                if (commit.replaceVersionId) {
                    await this.remove(c, 'SiteVersionSources', [['VersionId', commit.replaceVersionId]]);
                    await this.remove(c, 'SiteVersionFiles', [['VersionId', commit.replaceVersionId]]);
                    await this.remove(c, 'SiteVersions', [['Id', commit.replaceVersionId]]);
                }
                if (commit.source !== undefined) await this.insert(c, 'SiteVersionSources', [['VersionId', v.id], ['Source', commit.source]]);
                for (let i = 0; i < commit.files.length; i += ROWS_PER_INSERT) {
                    const part = commit.files.slice(i, i + ROWS_PER_INSERT);
                    await db.query(
                        `INSERT INTO ${t('SiteVersionFiles')} (${['VersionId', 'Path', 'ContentType', 'Status', 'Content', 'ETag', 'Encoding'].map(q).join(', ')}) VALUES ${part.map(() => `(${marks(7)})`).join(', ')}`,
                        part.flatMap((f) => [v.id, f.path, f.contentType, f.status, f.content, f.etag, f.encoding ?? null]),
                    );
                }
                for (const p of commit.publish) await this.update(c, 'SitePages', [['Status', 'published'], ['PublishedRevision', p.revision], ['PublishedAt', p.at]], [['Id', p.pageId]]);
                for (const id of commit.unpublish) await this.update(c, 'SitePages', [['Status', 'draft'], ['PublishedRevision', null], ['PublishedAt', null]], [['Id', id]]);
                await this.update(c, 'SiteSites', [['ActiveVersionId', v.id], ['UpdatedAt', v.createdAt]], [['Id', commit.siteId]]);
                for (let i = 0; i < commit.redirectIdsToDelete.length; i += CHUNK) {
                    const part = commit.redirectIdsToDelete.slice(i, i + CHUNK);
                    await db.query(`DELETE FROM ${t('SiteRedirects')} WHERE ${q('Id')} IN (${marks(part.length)})`, part);
                }
                for (const r of commit.redirectsToSave) {
                    await this.remove(c, 'SiteRedirects', [['SiteId', r.siteId], ['FromPath', r.fromPath]]);
                    await this.insert(c, 'SiteRedirects', [['Id', r.id], ['SiteId', r.siteId], ['FromPath', r.fromPath], ['ToPath', r.toPath], ['Auto', r.auto ? 1 : 0], ['CreatedAt', r.createdAt]]);
                }
                // Publishes beyond the newest `keepVersions` go with their text variants, never the active one (the one just made) nor the publish it descends from
                const page = SqlSiteStore.page(db.dialect, commit.keepVersions, 1_000_000);
                const old = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('SiteVersions')} WHERE ${q('SiteId')} = ? AND ${q('Kind')} IS NULL ORDER BY ${q('Number')} DESC${page.sql}`, [commit.siteId, ...page.params]);
                const pruned: string[] = [];
                for (const id of old.map((r) => String(r.Id)).filter((id) => id !== v.id && id !== v.baseId)) {
                    const variants = (await db.query<Row>(`SELECT ${q('Id')} FROM ${t('SiteVersions')} WHERE ${q('BaseId')} = ? AND ${q('Kind')} = ?`, [id, 'text'])).map((r) => String(r.Id));
                    for (const gone of [id, ...variants]) {
                        await this.remove(c, 'SiteVersionSources', [['VersionId', gone]]);
                        await this.remove(c, 'SiteVersionFiles', [['VersionId', gone]]);
                        await this.remove(c, 'SiteVersions', [['Id', gone]]);
                        pruned.push(gone);
                    }
                }
                return pruned;
            });
        } catch (err) {
            if (isUniqueViolation(err)) {
                const taken = await this.one('SiteVersions', [['SiteId', commit.siteId], ['Number', commit.version.number]], (r) => r);
                throw new StoreConflictError(taken ? 'version number' : 'version file');
            }
            throw err;
        }
    }

    // ------------------------------------------------------------ redirects

    async listRedirects(siteId: string, skip: number, take: number) {
        return this.paged('SiteRedirects', `${quoteIdent(this.connection.dialect, 'SiteId')} = ?`, [siteId], quoteIdent(this.connection.dialect, 'FromPath'), skip, take, this.redirectFrom);
    }
    allRedirects(siteId: string) {
        return this.many('SiteRedirects', [['SiteId', siteId]], [quoteIdent(this.connection.dialect, 'FromPath')], this.redirectFrom);
    }
    getRedirect(id: string) {
        return this.one('SiteRedirects', [['Id', id]], this.redirectFrom);
    }
    findRedirect(siteId: string, fromPath: string) {
        return this.one('SiteRedirects', [['SiteId', siteId], ['FromPath', fromPath]], this.redirectFrom);
    }
    async saveRedirect(r: RedirectRecord) {
        try {
            await this.tx((c) => this.insert(c, 'SiteRedirects', [['Id', r.id], ['SiteId', r.siteId], ['FromPath', r.fromPath], ['ToPath', r.toPath], ['Auto', r.auto ? 1 : 0], ['CreatedAt', r.createdAt]]));
        } catch (err) {
            if (isUniqueViolation(err)) throw new StoreConflictError('redirect');
            throw err;
        }
    }
    async deleteRedirect(id: string) {
        await this.tx((c) => this.remove(c, 'SiteRedirects', [['Id', id]]));
    }
}
