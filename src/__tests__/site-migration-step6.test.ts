/**
 * Migration step 6 (media on Files): a database of step 5 holding a site and media rows of the old shape is brought to today's shape.
 * Pinned by "Migration step 6" in plugins/site/CHOICES.md; the ports copy it. SQLite here; the real-database gate lives in site-real-databases.test.ts.
 */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { QdDatabasesBuilder, sqliteConnection } from '@qodalis/server-plugin-databases';
import { siteMigrations } from '../../plugins/site/sql-store';
import { PNG, api, startSite, upload, type Harness } from './site/site-test-helpers';

const OLD_SITE =
    "INSERT INTO QdSiteSites (Id, Name, PathPrefix, Hosts, BaseUrl, Language, Title, Description, FooterText, Indexable, Theme, HomePageId, Revision, CreatedAt, UpdatedAt) VALUES ('s1','Old','/old','[]','','en','T','D','',1,'{}','p1',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')";
const OLD_MEDIA = (id: string, name: string) =>
    `INSERT INTO QdSiteMedia (Id, SiteId, FileName, ContentType, Size, Width, Height, Alt, CreatedAt, CreatedBy) VALUES ('${id}','s1','${name}','image/png',68,1,1,'alt ${id}','2026-01-01T00:00:00.000Z','me')`;

const open = async (upTo: number) => {
    const db = new Database(':memory:');
    const connection = sqliteConnection(db);
    const steps = await siteMigrations().load();
    await connection.session(async (s: any) => {
        for (const step of steps.slice(0, upTo)) await step.up(s);
    });
    return { db, connection, steps };
};
const shape = (db: Database.Database) =>
    Object.fromEntries(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'QdSite%' ORDER BY name").all() as Array<{ name: string }>).map(({ name }) => [
            name,
            {
                columns: (db.prepare(`PRAGMA table_info(${name})`).all() as any[]).map((c) => [c.name, c.type, c.notnull, c.dflt_value, c.pk]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
                indexes: (db.prepare(`PRAGMA index_list(${name})`).all() as any[])
                    .filter((i) => i.origin === 'c')
                    .map((i) => [i.name, i.unique, (db.prepare(`PRAGMA index_info(${i.name})`).all() as any[]).map((c) => c.name)])
                    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
            },
        ]),
    );

describe('site migration step 6: media on Files', () => {
    let h: Harness | undefined;
    afterEach(async () => {
        await h?.dispose();
        h = undefined;
    });

    it('has six steps; step 1 makes the old shape (no Path, Etag, MediaFolder)', async () => {
        const { db, steps } = await open(1);
        expect(steps.map((s: any) => s.id).slice(0, 6)).toEqual(['1', '2', '3', '4', '5', '6']);
        const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as any[]).map((c) => c.name);
        expect(cols('QdSiteMedia')).not.toEqual(expect.arrayContaining(['Path']));
        expect(cols('QdSiteMedia')).not.toContain('Etag');
        expect(cols('QdSiteSites')).not.toContain('MediaFolder');
        db.close();
    });

    it('a database of step 5 with rows is upgraded (twice): the placeholder paths, the empty etag, the indexes; fresh equals upgraded', async () => {
        const fresh = await open(6);
        const old = await open(5);
        try {
            old.db.exec(OLD_SITE);
            old.db.exec(OLD_MEDIA('m1', 'logo.png'));
            old.db.exec(OLD_MEDIA('m2', 'logo.png'));
            for (let i = 0; i < 2; i++) await old.connection.session((s: any) => old.steps[5].up(s));
            expect(old.db.prepare('SELECT Id, Path, Etag, FileName, Alt FROM QdSiteMedia ORDER BY Id').all()).toEqual([
                { Id: 'm1', Path: '/.unlinked/m1/logo.png', Etag: '', FileName: 'logo.png', Alt: 'alt m1' },
                { Id: 'm2', Path: '/.unlinked/m2/logo.png', Etag: '', FileName: 'logo.png', Alt: 'alt m2' },
            ]);
            expect(old.db.prepare('SELECT MediaFolder FROM QdSiteSites').all()).toEqual([{ MediaFolder: null }]);
            expect(shape(old.db)).toEqual(shape(fresh.db));
            const media = shape(old.db).QdSiteMedia;
            expect(media.indexes.map((i: any) => [i[0], i[1], i[2]])).toEqual([
                ['IX_QdSiteMedia_Path', 0, ['Path']],
                ['IX_QdSiteMedia_SiteId_CreatedAt', 0, ['SiteId', 'CreatedAt']],
                ['UX_QdSiteMedia_SiteId_Path', 1, ['SiteId', 'Path']],
            ]);
            expect(media.columns.filter((c: any) => ['Path', 'Etag'].includes(c[0])).map((c: any) => [c[0], c[2]])).toEqual([['Etag', 1], ['Path', 1]]);
        } finally {
            fresh.db.close();
            old.db.close();
        }
    });

    it('down drops the columns and indexes and keeps the rows; up brings them back', async () => {
        const old = await open(5);
        try {
            old.db.exec(OLD_SITE);
            old.db.exec(OLD_MEDIA('m1', 'a.png'));
            const before = shape(old.db);
            await old.connection.session((s: any) => old.steps[5].up(s));
            await old.connection.session((s: any) => old.steps[5].down!(s));
            expect(shape(old.db)).toEqual(before);
            expect(old.db.prepare('SELECT Id FROM QdSiteMedia').all()).toEqual([{ Id: 'm1' }]);
            await old.connection.session((s: any) => old.steps[5].up(s));
            expect(old.db.prepare('SELECT Path FROM QdSiteMedia').all()).toEqual([{ Path: '/.unlinked/m1/a.png' }]);
        } finally {
            old.db.close();
        }
    });

    it('through the service: an old row reads as missing and can be removed; a new upload works', async () => {
        const old = await open(5);
        old.db.exec(OLD_SITE);
        old.db.exec(OLD_MEDIA('m1', 'logo.png'));
        h = await startSite('sqlite', {
            configure: (b) => b.useDatabase(new QdDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(old.db) }).build(), 'main'),
        });
        const a = api(h);
        const list = await a.get('/sites/s1/media');
        expect(list.status).toBe(200);
        expect(list.body.items.map((m: any) => [m.id, m.path, m.etag, m.status, m.name])).toEqual([['m1', '/.unlinked/m1/logo.png', '', 'missing', 'logo.png']]);
        expect((await a.get('/media/m1')).body.status).toBe('missing');
        const up = await upload(a, 's1', PNG, 'new.png');
        expect([up.status, up.body.status]).toEqual([201, 'ok']);
        expect((await a.get('/sites/s1/media')).body.total).toBe(2);
        expect((await a.del('/media/m1')).status).toBe(204);
        expect((await a.get('/sites/s1/media')).body.total).toBe(1);
        old.db.close();
    });

    it.each(['postgres', 'mysql', 'mssql', 'sqlite'] as const)('the statements of step 6 on %s (no database): columns with a default, the placeholder, the indexes; down drops them in order', async (dialect) => {
        const sql: string[] = [];
        // Nothing exists yet: every column and index is added; the catalogue queries answer no rows
        const session: any = { dialect, query: async () => [], exec: async (s: string) => void sql.push(s) };
        const step = (await siteMigrations().load())[5];
        await step.up(session);
        expect(sql.filter((s) => /^ALTER TABLE/.test(s)).map((s) => s.replace(/["`\[\]]/g, ''))).toEqual([
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD (COLUMN )?MediaFolder .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteMedia ADD (COLUMN )?Path .* NOT NULL (CONSTRAINT DF_QdSiteMedia_Path )?DEFAULT ''$/),
            expect.stringMatching(/^ALTER TABLE QdSiteMedia ADD (COLUMN )?Etag .* NOT NULL (CONSTRAINT DF_QdSiteMedia_Etag )?DEFAULT ''$/),
        ]);
        const update = sql.find((s) => s.startsWith('UPDATE'))!.replace(/["`\[\]]/g, '');
        expect(update).toBe(
            dialect === 'sqlite'
                ? "UPDATE QdSiteMedia SET Path = '/.unlinked/' || Id || '/' || FileName WHERE Path = ''"
                : "UPDATE QdSiteMedia SET Path = CONCAT('/.unlinked/', Id, '/', FileName) WHERE Path = ''",
        );
        expect(sql.filter((s) => /INDEX/.test(s)).map((s) => s.replace(/["`\[\]]/g, ''))).toEqual([
            'CREATE UNIQUE INDEX UX_QdSiteMedia_SiteId_Path ON QdSiteMedia (SiteId, Path)',
            'CREATE INDEX IX_QdSiteMedia_Path ON QdSiteMedia (Path)',
        ]);
        if (dialect === 'mssql') expect(sql.find((s) => /ADD \[Path\]/.test(s))).toContain('COLLATE Latin1_General_100_BIN2_UTF8');
        if (dialect === 'mysql') expect(sql.find((s) => /ADD COLUMN `Path`/.test(s))).toContain('utf8mb4_bin');
        // down, with everything present
        const down: string[] = [];
        await step.down!({ dialect, query: async () => ['Etag', 'Path', 'MediaFolder'].map((name) => ({ x: 1, name })), exec: async (s: string) => void down.push(s) } as any);
        const plain = down.map((s) => s.replace(/["`\[\]]/g, ''));
        expect(plain.filter((s) => /DROP INDEX/.test(s))).toHaveLength(2);
        expect(plain.filter((s) => /DROP COLUMN/.test(s)).map((s) => s.split(' DROP COLUMN ')[1])).toEqual(['Etag', 'Path', 'MediaFolder']);
        expect(plain.filter((s) => /DROP CONSTRAINT/.test(s))).toHaveLength(dialect === 'mssql' ? 2 : 0);
    });
});
