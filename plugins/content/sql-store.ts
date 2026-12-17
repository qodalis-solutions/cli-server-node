import { qcliTableName, type CliTableNameOptions } from '@qodalis/cli-server-abstractions';
import {
    CliMigrationRunner,
    codeSource,
    columnExists,
    quoteIdent,
    quoteTable,
    tableExists,
    type CliMigrationSource,
    type CliSqlConnection,
    type CliSqlDialect,
    type CliSqlSession,
} from '@qodalis/cli-server-plugin-databases';
import {
    ArticleConflictError,
    toIso,
    type ArticleQuery,
    type ArticleRecord,
    type CategoryRecord,
    type CommentQuery,
    type CommentRecord,
    type CommentStatus,
    type ReportRecord,
    type RevisionRecord,
    type SourceRecord,
} from './model';
import { isDeadlock, isUniqueViolation } from './db-errors';
import type { ContentStore } from './store';

/** The migration source of the content tables (`qcli-content`). */
export const CONTENT_MIGRATION_SOURCE = 'qcli-content';

/** Base names of the tables; the full name is the prefix (default `Qcli`) + `Content...`. */
export const CONTENT_TABLES = ['ContentArticles', 'ContentSlugs', 'ContentCategories', 'ContentArticleCategories', 'ContentTags', 'ContentTerms', 'ContentRevisions', 'ContentSources', 'ContentComments', 'ContentReports', 'ContentSettings'] as const;
type TableBase = (typeof CONTENT_TABLES)[number];

export interface ContentTableOptions extends Pick<CliTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {}

const TYPES: Record<CliSqlDialect, { key: string; short: string; url: string; desc: string; feed: string; email: string; title: string; long: string; time: string; int: string }> = {
    postgres: { key: 'varchar(64)', short: 'varchar(200)', url: 'varchar(700)', desc: 'varchar(1000)', feed: 'varchar(2000)', email: 'varchar(320)', title: 'varchar(500)', long: 'text', time: 'varchar(30)', int: 'integer' },
    mysql: { key: 'varchar(64)', short: 'varchar(200)', url: 'varchar(700)', desc: 'varchar(1000)', feed: 'varchar(2000)', email: 'varchar(320)', title: 'varchar(500)', long: 'longtext', time: 'varchar(30)', int: 'int' },
    mssql: { key: 'nvarchar(64)', short: 'nvarchar(200)', url: 'nvarchar(700)', desc: 'nvarchar(1000)', feed: 'nvarchar(2000)', email: 'nvarchar(320)', title: 'nvarchar(500)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int' },
    sqlite: { key: 'TEXT', short: 'TEXT', url: 'TEXT', desc: 'TEXT', feed: 'TEXT', email: 'TEXT', title: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER' },
};

/**
 * The type with a case-sensitive comparison where the database's default is not (MySQL and SQL Server): slugs, links, tags
 * and taxonomy terms differing only in case are different values, as in PostgreSQL and SQLite.
 */
const caseSensitive = (dialect: CliSqlDialect, type: string): string =>
    dialect === 'mysql' ? `${type} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin` : dialect === 'mssql' ? `${type} COLLATE Latin1_General_100_BIN2_UTF8` : type;

function tableNames(options: ContentTableOptions): Record<TableBase, string> {
    return Object.fromEntries(CONTENT_TABLES.map((base) => [base, qcliTableName(base, options)])) as Record<TableBase, string>;
}

/** The content tables as migrations (source `qcli-content`). */
export function contentMigrations(options: ContentTableOptions = {}): CliMigrationSource {
    const names = tableNames(options);
    const schema = options.schema;
    return codeSource(CONTENT_MIGRATION_SOURCE, [
        {
            id: '1',
            name: 'content tables',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const qt = (base: TableBase) => quoteTable(d, names[base], schema);
                const create = async (base: TableBase, columns: string[], primaryKey: string[], indexes: string[] = []) => {
                    const table = names[base];
                    if (await tableExists(db, table, schema)) return;
                    await db.exec(`CREATE TABLE ${qt(base)} (${[...columns, `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${primaryKey.map(q).join(', ')})`].join(', ')})`);
                    for (const statement of indexes) await db.exec(statement);
                };
                const index = (base: TableBase, name: string, columns: string[], unique = false, filter?: string) =>
                    `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${q(`${unique ? 'UX' : 'IX'}_${names[base]}_${name}`)} ON ${qt(base)} (${columns.map(q).join(', ')})${filter && d !== 'mysql' ? ` WHERE ${filter}` : ''}`;
                const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                const cs = (type: string) => caseSensitive(d, type);

                await create(
                    'ContentArticles',
                    [
                        col('Id', t.key), col('Kind', t.key), col('Slug', cs(t.short)), col('Title', t.title), col('Excerpt', t.long, true), col('Body', t.long, true),
                        col('SourceUrl', cs(t.url), true), col('SourceId', t.key, true), col('CoverUrl', t.url, true), col('Language', t.key), col('Authors', t.long),
                        col('Status', t.key), col('PublishAt', t.time, true), col('PublishedAt', t.time, true), col('CreatedAt', t.time), col('UpdatedAt', t.time),
                        col('CreatedBy', t.short, true), col('UpdatedBy', t.short, true), col('MetaTitle', t.title, true), col('MetaDescription', t.desc, true),
                        col('CanonicalUrl', t.url, true), col('OgImageUrl', t.url, true), col('CommentsMode', t.key), col('CommentCount', t.int), col('Revision', t.int),
                    ],
                    ['Id'],
                    [
                        index('ContentArticles', 'Slug', ['Slug'], true),
                        index('ContentArticles', 'SourceUrl', ['SourceUrl'], true, `${q('SourceUrl')} IS NOT NULL`),
                        index('ContentArticles', 'Status_PublishedAt', ['Status', 'PublishedAt']),
                        index('ContentArticles', 'Language', ['Language']),
                        index('ContentArticles', 'SourceId', ['SourceId']),
                    ],
                );
                await create('ContentSlugs', [col('Slug', cs(t.short)), col('ArticleId', t.key)], ['Slug'], [index('ContentSlugs', 'ArticleId', ['ArticleId'])]);
                await create(
                    'ContentCategories',
                    [col('Id', t.key), col('ParentId', t.key, true), col('Slug', cs(t.short)), col('Name', t.short), col('Position', t.int)],
                    ['Id'],
                    [index('ContentCategories', 'Slug', ['Slug'], true)],
                );
                await create('ContentArticleCategories', [col('ArticleId', t.key), col('CategoryId', t.key)], ['ArticleId', 'CategoryId'], [index('ContentArticleCategories', 'CategoryId', ['CategoryId'])]);
                await create('ContentTags', [col('ArticleId', t.key), col('Tag', cs(t.key))], ['ArticleId', 'Tag'], [index('ContentTags', 'Tag', ['Tag'])]);
                await create(
                    'ContentTerms',
                    [col('ArticleId', t.key), col('Taxonomy', cs(t.key)), col('Value', cs(t.short))],
                    ['ArticleId', 'Taxonomy', 'Value'],
                    [index('ContentTerms', 'Taxonomy_Value', ['Taxonomy', 'Value'])],
                );
                await create(
                    'ContentRevisions',
                    [col('ArticleId', t.key), col('Revision', t.int), col('Snapshot', t.long), col('CreatedAt', t.time), col('CreatedBy', t.short, true)],
                    ['ArticleId', 'Revision'],
                );
                await create('ContentSources', [
                    col('Id', t.key), col('Name', t.short), col('FeedUrl', t.feed), col('Enabled', t.int), col('RequireApproval', t.int), col('SummaryLength', t.int), col('AllowImages', t.int),
                    col('Language', t.key, true), col('Terms', t.long), col('Categories', t.long), col('IntervalMinutes', t.int), col('LastFetchedAt', t.time, true), col('LastError', t.long, true),
                ], ['Id']);
                await create(
                    'ContentComments',
                    [
                        col('Id', t.key), col('ArticleId', t.key), col('ParentId', t.key, true), col('AuthorUserId', t.short, true), col('AuthorName', t.short), col('AuthorEmail', t.email, true),
                        col('Body', t.long), col('Status', t.key), col('CreatedAt', t.time), col('EditedAt', t.time, true), col('Ip', t.key, true), col('ReportCount', t.int),
                    ],
                    ['Id'],
                    [index('ContentComments', 'ArticleId_Status_CreatedAt', ['ArticleId', 'Status', 'CreatedAt']), index('ContentComments', 'Status_CreatedAt', ['Status', 'CreatedAt'])],
                );
                await create(
                    'ContentReports',
                    [col('Id', t.key), col('CommentId', t.key), col('Reason', t.title), col('ReporterUserId', t.short, true), col('ReporterKey', t.short), col('Ip', t.key, true), col('CreatedAt', t.time)],
                    ['Id'],
                    [index('ContentReports', 'CommentId_ReporterKey', ['CommentId', 'ReporterKey'], true), index('ContentReports', 'Ip_CreatedAt', ['Ip', 'CreatedAt'])],
                );
                await create('ContentSettings', [col('Key', t.key), col('Value', t.long)], ['Key']);
            },
            down: async (db) => {
                for (const base of [...CONTENT_TABLES].reverse()) {
                    if (await tableExists(db, names[base], schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names[base], schema)}`);
                }
            },
        },
        {
            id: '2',
            name: 'source import options',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const table = names.ContentSources;
                const add = async (column: string, type: string) => {
                    if (await columnExists(db, table, column, schema)) return;
                    await db.exec(`ALTER TABLE ${quoteTable(d, table, schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${quoteIdent(d, column)} ${type} NULL`);
                };
                await add('ExcludeUrlPatterns', t.long);
                await add('MaxAgeDays', t.int);
                await add('ShortName', t.short);
                await add('Color', t.key);
                await add('Website', t.url);
                await add('GroupKey', t.key);
            },
            down: async (db) => {
                const d = db.dialect;
                for (const column of ['GroupKey', 'Website', 'Color', 'ShortName', 'MaxAgeDays', 'ExcludeUrlPatterns']) {
                    if (await columnExists(db, names.ContentSources, column, schema)) await db.exec(`ALTER TABLE ${quoteTable(d, names.ContentSources, schema)} DROP COLUMN ${quoteIdent(d, column)}`);
                }
            },
        },
    ]);
}

const TX: Record<CliSqlDialect, { begin: string; commit: string; rollback: string }> = {
    postgres: { begin: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mysql: { begin: 'START TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mssql: { begin: 'BEGIN TRANSACTION', commit: 'COMMIT TRANSACTION', rollback: 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION' },
    sqlite: { begin: 'BEGIN IMMEDIATE', commit: 'COMMIT', rollback: 'ROLLBACK' },
};

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number => Number(v) || 0;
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

export interface SqlContentStoreOptions extends ContentTableOptions {
    connection: CliSqlConnection;
    /** The migration history tables (`QcliMigrations`) when they are not named like the content tables: the databases plugin's. */
    history?: ContentTableOptions;
}

/**
 * The content plugin's tables in a database (PostgreSQL, MySQL, SQL Server, SQLite): `QcliContentArticles` and its
 * siblings, created by the migration source `qcli-content` when the store is created (`ready`). Dates are ISO 8601 UTC
 * text, which sorts and compares like dates in every dialect.
 */
export class SqlContentStore implements ContentStore {
    readonly kind = 'database' as const;
    readonly ready: Promise<void>;
    readonly migrationSource: CliMigrationSource;
    readonly connection: CliSqlConnection;
    private readonly names: Record<TableBase, string>;
    private readonly schema?: string;

    constructor(options: SqlContentStoreOptions) {
        this.connection = options.connection;
        this.schema = options.schema;
        this.names = tableNames(options);
        this.migrationSource = contentMigrations(options);
        const history = options.history ?? options;
        const runner = new CliMigrationRunner('content', { connection: options.connection, tablePrefix: history.tablePrefix, schema: history.schema, tables: history.tables }).addSource(this.migrationSource);
        this.ready = runner.up({ trigger: 'startup', wait: true }).then((run) => {
            if ('status' in run && run.status === 'failed') throw new Error(`content schema: ${run.error}`);
        });
        this.ready.catch(() => undefined);
    }

    private async session<T>(fn: (db: CliSqlSession, t: (base: TableBase) => string, q: (name: string) => string) => Promise<T>): Promise<T> {
        await this.ready;
        return this.connection.session((db) =>
            fn(db, (base) => quoteTable(db.dialect, this.names[base], this.schema), (name) => quoteIdent(db.dialect, name)),
        );
    }

    private async tx<T>(fn: (db: CliSqlSession, t: (base: TableBase) => string, q: (name: string) => string) => Promise<T>): Promise<T> {
        return this.session(async (db, t, q) => {
            const tx = TX[db.dialect];
            // A deadlock rolls the transaction back before anything is committed: it is run once more, and only then is it a 409
            for (let attempt = 1; ; attempt++) {
                await db.exec(tx.begin);
                try {
                    const result = await fn(db, t, q);
                    await db.exec(tx.commit);
                    return result;
                } catch (err) {
                    await db.exec(tx.rollback).catch(() => undefined);
                    if (attempt === 1 && isDeadlock(err)) continue;
                    throw err;
                }
            }
        });
    }

    private static page(dialect: CliSqlDialect, skip: number, take: number): { sql: string; params: number[] } {
        if (dialect === 'mssql') return { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', params: [skip, take] };
        return { sql: ' LIMIT ? OFFSET ?', params: [take, skip] };
    }

    // ------------------------------------------------------------ articles

    private async hydrate(db: CliSqlSession, t: (b: TableBase) => string, q: (n: string) => string, rows: Row[]): Promise<ArticleRecord[]> {
        const ids = rows.map((r) => String(r.Id));
        const cats = new Map<string, string[]>();
        const tags = new Map<string, string[]>();
        const terms = new Map<string, Record<string, string[]>>();
        for (let i = 0; i < ids.length; i += CHUNK) {
            const part = ids.slice(i, i + CHUNK);
            const where = `${q('ArticleId')} IN (${marks(part.length)})`;
            for (const r of await db.query<Row>(`SELECT ${q('ArticleId')}, ${q('CategoryId')} FROM ${t('ContentArticleCategories')} WHERE ${where} ORDER BY ${q('CategoryId')}`, part)) {
                (cats.get(String(r.ArticleId)) ?? cats.set(String(r.ArticleId), []).get(String(r.ArticleId))!).push(String(r.CategoryId));
            }
            for (const r of await db.query<Row>(`SELECT ${q('ArticleId')}, ${q('Tag')} FROM ${t('ContentTags')} WHERE ${where} ORDER BY ${q('Tag')}`, part)) {
                (tags.get(String(r.ArticleId)) ?? tags.set(String(r.ArticleId), []).get(String(r.ArticleId))!).push(String(r.Tag));
            }
            for (const r of await db.query<Row>(`SELECT ${q('ArticleId')}, ${q('Taxonomy')}, ${q('Value')} FROM ${t('ContentTerms')} WHERE ${where} ORDER BY ${q('Taxonomy')}, ${q('Value')}`, part)) {
                const map = terms.get(String(r.ArticleId)) ?? terms.set(String(r.ArticleId), {}).get(String(r.ArticleId))!;
                (map[String(r.Taxonomy)] ??= []).push(String(r.Value));
            }
        }
        return rows.map((r) => ({
            id: String(r.Id),
            kind: String(r.Kind) as ArticleRecord['kind'],
            slug: String(r.Slug),
            title: String(r.Title),
            excerpt: str(r.Excerpt),
            body: str(r.Body),
            sourceUrl: str(r.SourceUrl),
            sourceId: str(r.SourceId),
            coverUrl: str(r.CoverUrl),
            language: String(r.Language),
            authors: json<string[]>(r.Authors, []),
            status: String(r.Status) as ArticleRecord['status'],
            publishAt: toIso(r.PublishAt),
            publishedAt: toIso(r.PublishedAt),
            createdAt: toIso(r.CreatedAt) ?? '',
            updatedAt: toIso(r.UpdatedAt) ?? '',
            createdBy: str(r.CreatedBy),
            updatedBy: str(r.UpdatedBy),
            metaTitle: str(r.MetaTitle),
            metaDescription: str(r.MetaDescription),
            canonicalUrl: str(r.CanonicalUrl),
            ogImageUrl: str(r.OgImageUrl),
            commentsMode: String(r.CommentsMode) as ArticleRecord['commentsMode'],
            commentCount: num(r.CommentCount),
            revision: num(r.Revision),
            categories: cats.get(String(r.Id)) ?? [],
            tags: tags.get(String(r.Id)) ?? [],
            terms: terms.get(String(r.Id)) ?? {},
        }));
    }

    private async articleWhere(where: string, params: unknown[]): Promise<ArticleRecord | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('ContentArticles')} WHERE ${where}`, params);
            return (await this.hydrate(db, t, q, rows.slice(0, 1)))[0];
        });
    }

    getArticle(id: string) {
        return this.articleWhere(`${quoteIdent(this.connection.dialect, 'Id')} = ?`, [id]);
    }

    getArticleBySlug(slug: string) {
        return this.articleWhere(`${quoteIdent(this.connection.dialect, 'Slug')} = ?`, [slug]);
    }

    async findBySourceUrl(url: string) {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${q('Id')}, ${q('Status')} FROM ${t('ContentArticles')} WHERE ${q('SourceUrl')} = ?`, [url]);
            return rows[0] ? { id: String(rows[0].Id), status: String(rows[0].Status) } : undefined;
        });
    }

    async findBySourceUrls(urls: string[]) {
        if (!urls.length) return undefined;
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${q('Id')}, ${q('Status')} FROM ${t('ContentArticles')} WHERE ${q('SourceUrl')} IN (${urls.map(() => '?').join(', ')})`, urls);
            return rows[0] ? { id: String(rows[0].Id), status: String(rows[0].Status) } : undefined;
        });
    }

    async slugTaken(slug: string, exceptArticleId?: string) {
        return this.session(async (db, t, q) => {
            const a = await db.query(`SELECT ${q('Id')} FROM ${t('ContentArticles')} WHERE ${q('Slug')} = ?${exceptArticleId ? ` AND ${q('Id')} <> ?` : ''}`, exceptArticleId ? [slug, exceptArticleId] : [slug]);
            if (a.length > 0) return true;
            const s = await db.query(`SELECT ${q('Slug')} FROM ${t('ContentSlugs')} WHERE ${q('Slug')} = ?${exceptArticleId ? ` AND ${q('ArticleId')} <> ?` : ''}`, exceptArticleId ? [slug, exceptArticleId] : [slug]);
            return s.length > 0;
        });
    }

    async resolveOldSlug(slug: string) {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${q('ArticleId')} FROM ${t('ContentSlugs')} WHERE ${q('Slug')} = ?`, [slug]);
            return rows[0] ? String(rows[0].ArticleId) : undefined;
        });
    }

    async oldSlugs(articleId: string) {
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT ${q('Slug')} FROM ${t('ContentSlugs')} WHERE ${q('ArticleId')} = ? ORDER BY ${q('Slug')}`, [articleId])).map((r) => String(r.Slug)));
    }

    async saveArticle(article: ArticleRecord, options: { create: boolean; oldSlug?: string; revision?: RevisionRecord; keepRevisions: number; expectedRevision?: number }) {
        await this.tx(async (db, t, q) => {
            const fields: Array<[string, unknown]> = [
                ['Kind', article.kind], ['Slug', article.slug], ['Title', article.title], ['Excerpt', article.excerpt], ['Body', article.body], ['SourceUrl', article.sourceUrl],
                ['SourceId', article.sourceId], ['CoverUrl', article.coverUrl], ['Language', article.language], ['Authors', JSON.stringify(article.authors)], ['Status', article.status],
                ['PublishAt', article.publishAt], ['PublishedAt', article.publishedAt], ['CreatedAt', article.createdAt], ['UpdatedAt', article.updatedAt], ['CreatedBy', article.createdBy],
                ['UpdatedBy', article.updatedBy], ['MetaTitle', article.metaTitle], ['MetaDescription', article.metaDescription], ['CanonicalUrl', article.canonicalUrl],
                ['OgImageUrl', article.ogImageUrl], ['CommentsMode', article.commentsMode], ['CommentCount', article.commentCount], ['Revision', article.revision],
            ];
            if (options.create) {
                await db.query(`INSERT INTO ${t('ContentArticles')} (${q('Id')}, ${fields.map(([n]) => q(n)).join(', ')}) VALUES (${marks(fields.length + 1)})`, [article.id, ...fields.map(([, v]) => v)]);
            } else {
                if (options.expectedRevision !== undefined) {
                    // The row is locked (SQLite: the transaction is exclusive) while its revision is compared and the update guarded by it
                    const lock = db.dialect === 'postgres' || db.dialect === 'mysql' ? ' FOR UPDATE' : '';
                    const hint = db.dialect === 'mssql' ? ' WITH (UPDLOCK, HOLDLOCK)' : '';
                    const rows = await db.query<Row>(`SELECT ${q('Revision')} FROM ${t('ContentArticles')}${hint} WHERE ${q('Id')} = ?${lock}`, [article.id]);
                    if (num(rows[0]?.Revision) !== options.expectedRevision) throw new ArticleConflictError();
                }
                await db.query(
                    `UPDATE ${t('ContentArticles')} SET ${fields.map(([n]) => `${q(n)} = ?`).join(', ')} WHERE ${q('Id')} = ?${options.expectedRevision !== undefined ? ` AND ${q('Revision')} = ?` : ''}`,
                    [...fields.map(([, v]) => v), article.id, ...(options.expectedRevision !== undefined ? [options.expectedRevision] : [])],
                );
            }
            for (const table of ['ContentArticleCategories', 'ContentTags', 'ContentTerms'] as const) {
                await db.query(`DELETE FROM ${t(table)} WHERE ${q('ArticleId')} = ?`, [article.id]);
            }
            for (const c of new Set(article.categories)) await db.query(`INSERT INTO ${t('ContentArticleCategories')} (${q('ArticleId')}, ${q('CategoryId')}) VALUES (?, ?)`, [article.id, c]);
            for (const tag of new Set(article.tags)) await db.query(`INSERT INTO ${t('ContentTags')} (${q('ArticleId')}, ${q('Tag')}) VALUES (?, ?)`, [article.id, tag]);
            for (const [taxonomy, values] of Object.entries(article.terms)) {
                for (const value of new Set(values)) await db.query(`INSERT INTO ${t('ContentTerms')} (${q('ArticleId')}, ${q('Taxonomy')}, ${q('Value')}) VALUES (?, ?, ?)`, [article.id, taxonomy, value]);
            }
            await db.query(`DELETE FROM ${t('ContentSlugs')} WHERE ${q('Slug')} = ?`, [article.slug]);
            if (options.oldSlug && options.oldSlug !== article.slug) {
                await db.query(`DELETE FROM ${t('ContentSlugs')} WHERE ${q('Slug')} = ?`, [options.oldSlug]);
                await db.query(`INSERT INTO ${t('ContentSlugs')} (${q('Slug')}, ${q('ArticleId')}) VALUES (?, ?)`, [options.oldSlug, article.id]);
            }
            if (options.revision) {
                const r = options.revision;
                await db.query(`DELETE FROM ${t('ContentRevisions')} WHERE ${q('ArticleId')} = ? AND ${q('Revision')} = ?`, [r.articleId, r.revision]);
                await db.query(
                    `INSERT INTO ${t('ContentRevisions')} (${q('ArticleId')}, ${q('Revision')}, ${q('Snapshot')}, ${q('CreatedAt')}, ${q('CreatedBy')}) VALUES (?, ?, ?, ?, ?)`,
                    [r.articleId, r.revision, JSON.stringify(r.snapshot), r.createdAt, r.createdBy],
                );
                await db.query(`DELETE FROM ${t('ContentRevisions')} WHERE ${q('ArticleId')} = ? AND ${q('Revision')} <= ?`, [r.articleId, r.revision - options.keepRevisions]);
            }
        });
    }

    async deleteArticle(id: string) {
        await this.tx(async (db, t, q) => {
            await db.query(`DELETE FROM ${t('ContentReports')} WHERE ${q('CommentId')} IN (SELECT ${q('Id')} FROM ${t('ContentComments')} WHERE ${q('ArticleId')} = ?)`, [id]);
            for (const table of ['ContentComments', 'ContentRevisions', 'ContentTerms', 'ContentTags', 'ContentArticleCategories', 'ContentSlugs'] as const) {
                await db.query(`DELETE FROM ${t(table)} WHERE ${q('ArticleId')} = ?`, [id]);
            }
            await db.query(`DELETE FROM ${t('ContentArticles')} WHERE ${q('Id')} = ?`, [id]);
        });
    }

    async listArticles(query: ArticleQuery) {
        return this.session(async (db, t, q) => {
            const where: string[] = [];
            const params: unknown[] = [];
            const a = (name: string) => `a.${q(name)}`;
            if (query.status) { where.push(`${a('Status')} = ?`); params.push(query.status); }
            if (query.kind) { where.push(`${a('Kind')} = ?`); params.push(query.kind); }
            if (query.sourceLanguage) {
                const sl = query.sourceLanguage;
                const list = (ids: string[]) => (ids.length ? `${a('SourceId')} IN (${marks(ids.length)})` : '1 = 0');
                // An imported article follows its source group's pick; the others (no source, or a deleted one) the plain language filter
                const known = sl.knownSourceIds.length ? `${a('SourceId')} IS NULL OR ${a('SourceId')} NOT IN (${marks(sl.knownSourceIds.length)})` : '1 = 1';
                where.push(`(${list(sl.allowedSourceIds)} OR ((${known}) AND LOWER(${a('Language')}) = ?))`);
                params.push(...sl.allowedSourceIds, ...sl.knownSourceIds, sl.language.toLowerCase());
            } else if (query.language) { where.push(`LOWER(${a('Language')}) = ?`); params.push(query.language.toLowerCase()); }
            if (query.sourceId) { where.push(`${a('SourceId')} = ?`); params.push(query.sourceId); }
            if (query.tag) {
                where.push(`EXISTS (SELECT 1 FROM ${t('ContentTags')} x WHERE x.${q('ArticleId')} = ${a('Id')} AND x.${q('Tag')} = ?)`);
                params.push(query.tag.toLowerCase());
            }
            if (query.category) {
                where.push(`EXISTS (SELECT 1 FROM ${t('ContentArticleCategories')} x INNER JOIN ${t('ContentCategories')} c ON c.${q('Id')} = x.${q('CategoryId')} WHERE x.${q('ArticleId')} = ${a('Id')} AND (c.${q('Id')} = ? OR c.${q('Slug')} = ?))`);
                params.push(query.category, query.category);
            }
            const taxonomy = Object.entries(query.taxonomy ?? {}).filter(([, values]) => values.length);
            if (taxonomy.length) {
                const parts: string[] = [];
                const taxonomyParams: unknown[] = [];
                for (const [key, values] of taxonomy) {
                    parts.push(`EXISTS (SELECT 1 FROM ${t('ContentTerms')} x WHERE x.${q('ArticleId')} = ${a('Id')} AND x.${q('Taxonomy')} = ? AND LOWER(x.${q('Value')}) IN (${marks(values.length)}))`);
                    taxonomyParams.push(key.toLowerCase(), ...values.map((x) => x.toLowerCase()));
                }
                where.push(`(${parts.join(query.match === 'any' ? ' OR ' : ' AND ')})`);
                params.push(...taxonomyParams);
            }
            if (query.q) {
                const like = `%${likeEscape(query.q.toLowerCase())}%`;
                where.push(`(LOWER(${a('Title')}) LIKE ? ESCAPE '!' OR LOWER(COALESCE(${a('Excerpt')}, '')) LIKE ? ESCAPE '!' OR LOWER(COALESCE(${a('Body')}, '')) LIKE ? ESCAPE '!')`);
                params.push(like, like, like);
            }
            if (query.publicAt) { where.push(`${a('Status')} = 'published' AND ${a('PublishedAt')} IS NOT NULL AND ${a('PublishedAt')} <= ?`); params.push(query.publicAt); }
            if (query.from) { where.push(`${a('PublishedAt')} >= ?`); params.push(query.from); }
            if (query.to) { where.push(`${a('PublishedAt')} < ?`); params.push(query.to); }
            const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
            const nullsLast = (col: string) => `CASE WHEN ${a(col)} IS NULL THEN 1 ELSE 0 END`;
            const order = {
                publishedAt: `${nullsLast('PublishedAt')}, ${a('PublishedAt')} ASC, ${a('Id')} ASC`,
                '-publishedAt': `${nullsLast('PublishedAt')}, ${a('PublishedAt')} DESC, ${a('Id')} DESC`,
                updatedAt: `${a('UpdatedAt')} ASC, ${a('Id')} ASC`,
                '-updatedAt': `${a('UpdatedAt')} DESC, ${a('Id')} DESC`,
                title: `LOWER(${a('Title')}) ASC, ${a('Id')} ASC`,
            }[query.sort ?? '-publishedAt'];
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('ContentArticles')} a${clause}`, params))[0]?.N);
            const page = SqlContentStore.page(db.dialect, query.skip, query.take);
            const rows = await db.query<Row>(`SELECT a.* FROM ${t('ContentArticles')} a${clause} ORDER BY ${order}${page.sql}`, [...params, ...page.params]);
            return { items: await this.hydrate(db, t, q, rows), total };
        });
    }

    async dueScheduled(now: string) {
        return this.session(async (db, t, q) =>
            (await db.query<Row>(`SELECT ${q('Id')} FROM ${t('ContentArticles')} WHERE ${q('Status')} = 'scheduled' AND ${q('PublishAt')} IS NOT NULL AND ${q('PublishAt')} <= ?`, [now])).map((r) => String(r.Id)),
        );
    }

    async articleCountsByStatus() {
        return this.session(async (db, t, q) => {
            const out: Record<string, number> = {};
            for (const r of await db.query<Row>(`SELECT ${q('Status')}, COUNT(*) AS ${q('N')} FROM ${t('ContentArticles')} GROUP BY ${q('Status')}`)) out[String(r.Status)] = num(r.N);
            return out;
        });
    }

    // ----------------------------------------------------------- revisions

    async listRevisions(articleId: string) {
        return this.session(async (db, t, q) =>
            (await db.query<Row>(`SELECT ${q('Revision')}, ${q('CreatedAt')}, ${q('CreatedBy')} FROM ${t('ContentRevisions')} WHERE ${q('ArticleId')} = ? ORDER BY ${q('Revision')} DESC`, [articleId])).map((r) => ({
                revision: num(r.Revision),
                createdAt: toIso(r.CreatedAt) ?? '',
                createdBy: str(r.CreatedBy),
            })),
        );
    }

    async getRevision(articleId: string, revision: number) {
        return this.session(async (db, t, q) => {
            const r = (await db.query<Row>(`SELECT * FROM ${t('ContentRevisions')} WHERE ${q('ArticleId')} = ? AND ${q('Revision')} = ?`, [articleId, revision]))[0];
            if (!r) return undefined;
            return { articleId, revision: num(r.Revision), snapshot: json(r.Snapshot, {} as RevisionRecord['snapshot']), createdAt: toIso(r.CreatedAt) ?? '', createdBy: str(r.CreatedBy) } as RevisionRecord;
        });
    }

    // ---------------------------------------------------------- categories

    private toCategory(r: Row): CategoryRecord {
        return { id: String(r.Id), parentId: str(r.ParentId), slug: String(r.Slug), name: String(r.Name), position: num(r.Position) };
    }

    async listCategories() {
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT * FROM ${t('ContentCategories')} ORDER BY ${q('Position')}, ${q('Name')}`)).map((r) => this.toCategory(r)));
    }

    async getCategory(id: string) {
        return this.session(async (db, t, q) => {
            const r = (await db.query<Row>(`SELECT * FROM ${t('ContentCategories')} WHERE ${q('Id')} = ?`, [id]))[0];
            return r ? this.toCategory(r) : undefined;
        });
    }

    async saveCategory(c: CategoryRecord) {
        await this.tx(async (db, t, q) => {
            const exists = (await db.query(`SELECT ${q('Id')} FROM ${t('ContentCategories')} WHERE ${q('Id')} = ?`, [c.id])).length > 0;
            if (exists) await db.query(`UPDATE ${t('ContentCategories')} SET ${q('ParentId')} = ?, ${q('Slug')} = ?, ${q('Name')} = ?, ${q('Position')} = ? WHERE ${q('Id')} = ?`, [c.parentId, c.slug, c.name, c.position, c.id]);
            else await db.query(`INSERT INTO ${t('ContentCategories')} (${q('Id')}, ${q('ParentId')}, ${q('Slug')}, ${q('Name')}, ${q('Position')}) VALUES (?, ?, ?, ?, ?)`, [c.id, c.parentId, c.slug, c.name, c.position]);
        });
    }

    async deleteCategory(id: string) {
        await this.tx(async (db, t, q) => {
            const row = (await db.query<Row>(`SELECT ${q('ParentId')} FROM ${t('ContentCategories')} WHERE ${q('Id')} = ?`, [id]))[0];
            await db.query(`UPDATE ${t('ContentCategories')} SET ${q('ParentId')} = ? WHERE ${q('ParentId')} = ?`, [row ? str(row.ParentId) : null, id]);
            await db.query(`DELETE FROM ${t('ContentArticleCategories')} WHERE ${q('CategoryId')} = ?`, [id]);
            await db.query(`DELETE FROM ${t('ContentCategories')} WHERE ${q('Id')} = ?`, [id]);
        });
    }

    async categoryCounts() {
        return this.session(async (db, t, q) => {
            const out: Record<string, number> = {};
            for (const r of await db.query<Row>(`SELECT ${q('CategoryId')}, COUNT(*) AS ${q('N')} FROM ${t('ContentArticleCategories')} GROUP BY ${q('CategoryId')}`)) out[String(r.CategoryId)] = num(r.N);
            return out;
        });
    }

    async taxonomies() {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${q('Taxonomy')}, ${q('Value')}, COUNT(*) AS ${q('N')} FROM ${t('ContentTerms')} GROUP BY ${q('Taxonomy')}, ${q('Value')} ORDER BY ${q('Taxonomy')}, ${q('Value')}`);
            const map = new Map<string, Array<{ value: string; count: number }>>();
            for (const r of rows) (map.get(String(r.Taxonomy)) ?? map.set(String(r.Taxonomy), []).get(String(r.Taxonomy))!).push({ value: String(r.Value), count: num(r.N) });
            return Array.from(map.entries()).map(([key, values]) => ({ key, values }));
        });
    }

    // ------------------------------------------------------------- sources

    private toSource(r: Row): SourceRecord {
        return {
            id: String(r.Id),
            name: String(r.Name),
            feedUrl: String(r.FeedUrl),
            enabled: num(r.Enabled) === 1,
            requireApproval: num(r.RequireApproval) === 1,
            summaryLength: num(r.SummaryLength),
            allowImages: num(r.AllowImages) === 1,
            language: str(r.Language),
            terms: json(r.Terms, {}),
            categories: json(r.Categories, []),
            intervalMinutes: num(r.IntervalMinutes),
            excludeUrlPatterns: json(r.ExcludeUrlPatterns, []),
            maxAgeDays: r.MaxAgeDays === null || r.MaxAgeDays === undefined ? null : num(r.MaxAgeDays),
            shortName: str(r.ShortName),
            color: str(r.Color),
            website: str(r.Website),
            group: str(r.GroupKey),
            lastFetchedAt: toIso(r.LastFetchedAt),
            lastError: str(r.LastError),
        };
    }

    async listSources() {
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT * FROM ${t('ContentSources')} ORDER BY ${q('Name')}`)).map((r) => this.toSource(r)));
    }

    async getSource(id: string) {
        return this.session(async (db, t, q) => {
            const r = (await db.query<Row>(`SELECT * FROM ${t('ContentSources')} WHERE ${q('Id')} = ?`, [id]))[0];
            return r ? this.toSource(r) : undefined;
        });
    }

    async saveSource(s: SourceRecord, options: { create?: boolean } = {}) {
        await this.tx(async (db, t, q) => {
            const fields: Array<[string, unknown]> = [
                ['Name', s.name], ['FeedUrl', s.feedUrl], ['Enabled', s.enabled ? 1 : 0], ['RequireApproval', s.requireApproval ? 1 : 0], ['SummaryLength', s.summaryLength],
                ['AllowImages', s.allowImages ? 1 : 0], ['Language', s.language], ['Terms', JSON.stringify(s.terms)], ['Categories', JSON.stringify(s.categories)],
                ['IntervalMinutes', s.intervalMinutes], ['ExcludeUrlPatterns', JSON.stringify(s.excludeUrlPatterns)], ['MaxAgeDays', s.maxAgeDays], ['ShortName', s.shortName],
                ['Color', s.color], ['Website', s.website], ['GroupKey', s.group], ['LastFetchedAt', s.lastFetchedAt], ['LastError', s.lastError],
            ];
            // A create only inserts: the primary key decides between two creators at once (the loser is a 409)
            const exists = !options.create && (await db.query(`SELECT ${q('Id')} FROM ${t('ContentSources')} WHERE ${q('Id')} = ?`, [s.id])).length > 0;
            if (exists) await db.query(`UPDATE ${t('ContentSources')} SET ${fields.map(([n]) => `${q(n)} = ?`).join(', ')} WHERE ${q('Id')} = ?`, [...fields.map(([, v]) => v), s.id]);
            else await db.query(`INSERT INTO ${t('ContentSources')} (${q('Id')}, ${fields.map(([n]) => q(n)).join(', ')}) VALUES (${marks(fields.length + 1)})`, [s.id, ...fields.map(([, v]) => v)]);
        });
    }

    async deleteSource(id: string) {
        await this.session((db, t, q) => db.query(`DELETE FROM ${t('ContentSources')} WHERE ${q('Id')} = ?`, [id]));
    }

    // ------------------------------------------------------------ comments

    private toComment(r: Row): CommentRecord {
        return {
            id: String(r.Id), articleId: String(r.ArticleId), parentId: str(r.ParentId), authorUserId: str(r.AuthorUserId), authorName: String(r.AuthorName), authorEmail: str(r.AuthorEmail),
            body: String(r.Body), status: String(r.Status) as CommentStatus, createdAt: toIso(r.CreatedAt) ?? '', editedAt: toIso(r.EditedAt), ip: str(r.Ip), reportCount: num(r.ReportCount),
        };
    }

    async getComment(id: string) {
        return this.session(async (db, t, q) => {
            const r = (await db.query<Row>(`SELECT * FROM ${t('ContentComments')} WHERE ${q('Id')} = ?`, [id]))[0];
            return r ? this.toComment(r) : undefined;
        });
    }

    async saveComment(c: CommentRecord) {
        await this.tx(async (db, t, q) => {
            const fields: Array<[string, unknown]> = [
                ['ArticleId', c.articleId], ['ParentId', c.parentId], ['AuthorUserId', c.authorUserId], ['AuthorName', c.authorName], ['AuthorEmail', c.authorEmail], ['Body', c.body],
                ['Status', c.status], ['CreatedAt', c.createdAt], ['EditedAt', c.editedAt], ['Ip', c.ip], ['ReportCount', c.reportCount],
            ];
            const exists = (await db.query(`SELECT ${q('Id')} FROM ${t('ContentComments')} WHERE ${q('Id')} = ?`, [c.id])).length > 0;
            if (exists) await db.query(`UPDATE ${t('ContentComments')} SET ${fields.map(([n]) => `${q(n)} = ?`).join(', ')} WHERE ${q('Id')} = ?`, [...fields.map(([, v]) => v), c.id]);
            else await db.query(`INSERT INTO ${t('ContentComments')} (${q('Id')}, ${fields.map(([n]) => q(n)).join(', ')}) VALUES (${marks(fields.length + 1)})`, [c.id, ...fields.map(([, v]) => v)]);
        });
    }

    async listComments(query: CommentQuery) {
        return this.session(async (db, t, q) => {
            const where: string[] = [];
            const params: unknown[] = [];
            const statuses = query.statuses ?? (query.status ? [query.status] : undefined);
            if (statuses) { where.push(`${q('Status')} IN (${marks(statuses.length)})`); params.push(...statuses); }
            if (query.articleId) { where.push(`${q('ArticleId')} = ?`); params.push(query.articleId); }
            if (query.parentId === null) where.push(`${q('ParentId')} IS NULL`);
            else if (query.parentId) { where.push(`${q('ParentId')} = ?`); params.push(query.parentId); }
            const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
            const dir = query.order === 'asc' ? 'ASC' : 'DESC';
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('ContentComments')}${clause}`, params))[0]?.N);
            const page = SqlContentStore.page(db.dialect, query.skip, query.take);
            const rows = await db.query<Row>(`SELECT * FROM ${t('ContentComments')}${clause} ORDER BY ${query.sort === 'reported' ? `${q('ReportCount')} DESC, ${q('CreatedAt')} ASC, ${q('Id')} ASC` : `${q('CreatedAt')} ${dir}, ${q('Id')} ${dir}`}${page.sql}`, [...params, ...page.params]);
            return { items: rows.map((r) => this.toComment(r)), total };
        });
    }

    async countCommentsByIp(ip: string, since: string) {
        return this.session(async (db, t, q) => num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('ContentComments')} WHERE ${q('Ip')} = ? AND ${q('CreatedAt')} >= ?`, [ip, since]))[0]?.N));
    }

    async setCommentStatus(ids: string[], status: CommentStatus, onlyFrom?: CommentStatus) {
        const changed: CommentRecord[] = [];
        await this.tx(async (db, t, q) => {
            const lock = db.dialect === 'postgres' || db.dialect === 'mysql' ? ' FOR UPDATE' : '';
            const hint = db.dialect === 'mssql' ? ' WITH (UPDLOCK, HOLDLOCK)' : '';
            for (let i = 0; i < ids.length; i += CHUNK) {
                const part = ids.slice(i, i + CHUNK);
                // Locked rows, then the update guarded by the status read: two moderators or a report never overwrite each other unseen
                const rows = await db.query<Row>(
                    `SELECT * FROM ${t('ContentComments')}${hint} WHERE ${q('Id')} IN (${marks(part.length)}) AND ${q('Status')} <> ?${onlyFrom ? ` AND ${q('Status')} = ?` : ''}${lock}`,
                    [...part, status, ...(onlyFrom ? [onlyFrom] : [])],
                );
                if (rows.length === 0) continue;
                await db.query(`UPDATE ${t('ContentComments')} SET ${q('Status')} = ? WHERE ${q('Id')} IN (${marks(rows.length)})`, [status, ...rows.map((r) => r.Id)]);
                changed.push(...rows.map((r) => ({ ...this.toComment(r), status })));
            }
        });
        return changed;
    }

    async refreshCommentCount(articleId: string) {
        await this.session((db, t, q) =>
            db.query(
                `UPDATE ${t('ContentArticles')} SET ${q('CommentCount')} = (SELECT COUNT(*) FROM ${t('ContentComments')} WHERE ${q('ArticleId')} = ? AND ${q('Status')} = 'approved') WHERE ${q('Id')} = ?`,
                [articleId, articleId],
            ),
        );
    }

    async addReport(r: ReportRecord) {
        try {
            return await this.addReportOnce(r);
        } catch (err) {
            // Two servers at once with the same reporter: the unique index refused the second, which is the repeat
            if (!isUniqueViolation(err)) throw err;
            return this.session(async (db, t, q) => ({ added: false, count: num((await db.query<Row>(`SELECT ${q('ReportCount')} FROM ${t('ContentComments')} WHERE ${q('Id')} = ?`, [r.commentId]))[0]?.ReportCount) }));
        }
    }

    private async addReportOnce(r: ReportRecord) {
        return this.tx(async (db, t, q) => {
            const count = async () => num((await db.query<Row>(`SELECT ${q('ReportCount')} FROM ${t('ContentComments')} WHERE ${q('Id')} = ?`, [r.commentId]))[0]?.ReportCount);
            // One report per reporter (the unique index is the backstop for two servers at once)
            if ((await db.query(`SELECT ${q('Id')} FROM ${t('ContentReports')} WHERE ${q('CommentId')} = ? AND ${q('ReporterKey')} = ?`, [r.commentId, r.reporterKey])).length > 0) return { added: false, count: await count() };
            await db.query(
                `INSERT INTO ${t('ContentReports')} (${q('Id')}, ${q('CommentId')}, ${q('Reason')}, ${q('ReporterUserId')}, ${q('ReporterKey')}, ${q('Ip')}, ${q('CreatedAt')}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [r.id, r.commentId, r.reason, r.reporterUserId, r.reporterKey, r.ip, r.createdAt],
            );
            await db.query(`UPDATE ${t('ContentComments')} SET ${q('ReportCount')} = ${q('ReportCount')} + 1 WHERE ${q('Id')} = ?`, [r.commentId]);
            return { added: true, count: await count() };
        });
    }

    async countReportsByIp(ip: string, since: string) {
        return this.session(async (db, t, q) => num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('ContentReports')} WHERE ${q('Ip')} = ? AND ${q('CreatedAt')} >= ?`, [ip, since]))[0]?.N));
    }

    async listReports(commentIds: string[]) {
        if (commentIds.length === 0) return [];
        return this.session(async (db, t, q) => {
            const out: ReportRecord[] = [];
            for (let i = 0; i < commentIds.length; i += CHUNK) {
                const part = commentIds.slice(i, i + CHUNK);
                for (const r of await db.query<Row>(`SELECT * FROM ${t('ContentReports')} WHERE ${q('CommentId')} IN (${marks(part.length)}) ORDER BY ${q('CreatedAt')}, ${q('Id')}`, part)) {
                    out.push({ id: String(r.Id), commentId: String(r.CommentId), reason: String(r.Reason), reporterUserId: str(r.ReporterUserId), reporterKey: String(r.ReporterKey), ip: str(r.Ip), createdAt: toIso(r.CreatedAt) ?? '' });
                }
            }
            return out;
        });
    }

    async pendingCommentCount() {
        return this.session(async (db, t, q) => num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('ContentComments')} WHERE ${q('Status')} = 'pending'`))[0]?.N));
    }

    // ------------------------------------------------------------ settings

    async getSettings() {
        return this.session(async (db, t, q) => {
            const out: Record<string, unknown> = {};
            for (const r of await db.query<Row>(`SELECT * FROM ${t('ContentSettings')}`)) out[String(r.Key)] = json(r.Value, null);
            return out;
        });
    }

    async setSettings(values: Record<string, unknown>) {
        await this.tx(async (db, t, q) => {
            await db.query(`DELETE FROM ${t('ContentSettings')}`);
            for (const [key, value] of Object.entries(values)) await db.query(`INSERT INTO ${t('ContentSettings')} (${q('Key')}, ${q('Value')}) VALUES (?, ?)`, [key, JSON.stringify(value)]);
        });
    }
}
