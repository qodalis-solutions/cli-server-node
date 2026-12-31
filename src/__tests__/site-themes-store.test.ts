/**
 * Themes, step 1: migration step 7 (tables `QdSiteThemes` and `QdSiteThemeFiles`, the theme columns of sites and versions) and the theme storage of both stores.
 * Pinned by "Themes rules" in plugins/site/CHOICES.md; the ports copy it. SQLite here (the statements of every dialect are checked without a database).
 */
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sqliteConnection } from '@qodalis/server-plugin-databases';
import { MemorySiteStore } from '../../plugins/site/memory-store';
import { SqlSiteStore, siteMigrations } from '../../plugins/site/sql-store';
import { StoreConflictError, type SiteRecord, type ThemeFileRecord, type ThemeRecord } from '../../plugins/site/model';
import type { SiteStore } from '../../plugins/site/store';

const OLD_SITE =
    "INSERT INTO QdSiteSites (Id, Name, PathPrefix, Hosts, BaseUrl, Language, Title, Description, FooterText, Indexable, Theme, HomePageId, Revision, CreatedAt, UpdatedAt) VALUES ('s1','Old','/old','[]','','en','T','D','',1,'{}','p1',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')";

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

describe('site migration step 7: themes', () => {
    it('has seven steps; step 6 has no theme tables or columns', async () => {
        const { db, steps } = await open(6);
        expect(steps.map((s: any) => s.id)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as any[]).map((t) => t.name);
        expect(tables).not.toContain('QdSiteThemes');
        expect((db.prepare('PRAGMA table_info(QdSiteSites)').all() as any[]).map((c) => c.name)).not.toContain('ThemeId');
        db.close();
    });

    it('a database of step 6 with a site keeps it, on no theme; running again changes nothing; fresh equals upgraded', async () => {
        const fresh = await open(7);
        const old = await open(6);
        try {
            old.db.exec(OLD_SITE);
            for (let i = 0; i < 2; i++) await old.connection.session((s: any) => old.steps[6].up(s));
            expect(old.db.prepare('SELECT Id, ThemeId, ThemeVersion, ThemeScheme FROM QdSiteSites').all()).toEqual([{ Id: 's1', ThemeId: null, ThemeVersion: null, ThemeScheme: null }]);
            expect(shape(old.db)).toEqual(shape(fresh.db));
            const s = shape(old.db);
            expect(s.QdSiteThemes.columns.map((c: any) => [c[0], c[2], c[4]])).toEqual(
                [['Author', 1, 0], ['Description', 1, 0], ['HasScripts', 1, 0], ['Id', 1, 1], ['InstalledAt', 1, 0], ['InstalledBy', 0, 0], ['Integrity', 1, 0], ['Manifest', 1, 0], ['Name', 1, 0], ['Package', 0, 0], ['Size', 1, 0], ['Source', 1, 0], ['Trust', 0, 0], ['Version', 1, 0]],
            );
            expect(s.QdSiteThemeFiles.columns.filter((c: any) => c[4] > 0).map((c: any) => [c[0], c[4]]).sort()).toEqual([['Path', 2], ['ThemeId', 1]]);
            expect(s.QdSiteSites.indexes.map((i: any) => i[0])).toContain('IX_QdSiteSites_ThemeId');
            expect(s.QdSiteVersions.columns.map((c: any) => c[0])).toEqual(expect.arrayContaining(['ThemeId', 'ThemeVersion']));
        } finally {
            fresh.db.close();
            old.db.close();
        }
    });

    it('STEP 7 IS FROZEN AT RELEASE: a database of step 6 reaches exactly this shape in one run (every table and column it makes)', async () => {
        const old = await open(6);
        old.db.exec(OLD_SITE);
        await old.connection.session((s: any) => old.steps[6].up(s));
        const shaped = shape(old.db);
        const names = (table: string) => shaped[table].columns.map((c: any) => c[0]);
        expect(Object.keys(shaped).filter((t) => ['QdSiteThemes', 'QdSiteThemeFiles', 'QdSiteActionPresses', 'QdSiteActionCounters', 'QdSiteVersionSources'].includes(t)).sort()).toEqual(['QdSiteActionCounters', 'QdSiteActionPresses', 'QdSiteThemeFiles', 'QdSiteThemes', 'QdSiteVersionSources']);
        expect(names('QdSiteActionCounters')).toEqual(['ActionId', 'LastPressedAt', 'LastRefusedAt', 'LastRefusedReason', 'Pressed', 'Refused', 'SiteId']);
        expect(names('QdSiteActionPresses')).toEqual(['ActionId', 'At', 'Id', 'IpHash', 'SiteId']);
        expect(names('QdSiteVersionSources')).toEqual(['Source', 'VersionId']);
        const added = (table: string, wanted: string[]) => expect(names(table)).toEqual(expect.arrayContaining(wanted));
        added('QdSiteSites', ['ThemeId', 'ThemeVersion', 'ThemeScheme', 'Maintenance', 'Texts', 'Scripts', 'Consent', 'Actions']);
        added('QdSiteVersions', ['ThemeId', 'ThemeVersion', 'ScriptHosts']);
        added('QdSiteVersionFiles', ['Encoding']);
        added('QdSiteMedia', ['Decorative']);
        added('QdSiteForms', ['Moderation']);
        expect(shaped.QdSiteActionPresses.indexes.map((i: any) => i[0])).toEqual(['IX_QdSiteActionPresses_SiteId_ActionId_At']);
        old.db.close();
    });

    it('down drops the tables, columns and index and keeps the rows; up brings them back', async () => {
        const old = await open(6);
        try {
            old.db.exec(OLD_SITE);
            const before = shape(old.db);
            await old.connection.session((s: any) => old.steps[6].up(s));
            await old.connection.session((s: any) => old.steps[6].down!(s));
            expect(shape(old.db)).toEqual(before);
            expect(old.db.prepare('SELECT Id FROM QdSiteSites').all()).toEqual([{ Id: 's1' }]);
            await old.connection.session((s: any) => old.steps[6].up(s));
            expect(Object.keys(shape(old.db))).toContain('QdSiteThemes');
        } finally {
            old.db.close();
        }
    });

    it.each(['postgres', 'mysql', 'mssql', 'sqlite'] as const)('the statements of step 7 on %s (no database): tables, nullable columns without defaults, the index; down in reverse', async (dialect) => {
        const sql: string[] = [];
        const session: any = { dialect, query: async () => [], exec: async (s: string) => void sql.push(s) };
        const step = (await siteMigrations().load())[6];
        await step.up(session);
        const plain = sql.map((s) => s.replace(/["`\[\]]/g, ''));
        expect(plain.filter((s) => /^CREATE TABLE/.test(s)).map((s) => s.split(' (')[0])).toEqual(['CREATE TABLE QdSiteThemes', 'CREATE TABLE QdSiteThemeFiles', 'CREATE TABLE QdSiteActionPresses', 'CREATE TABLE QdSiteActionCounters', 'CREATE TABLE QdSiteVersionSources']);
        expect(plain.filter((s) => /^ALTER TABLE/.test(s)).map((s) => s.replace(/ (COLUMN )?/, ' ').replace(/ADD (COLUMN )?/, 'ADD '))).toEqual([
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD ThemeId .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD ThemeVersion .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD ThemeScheme .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteVersions ADD ThemeId .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteVersions ADD ThemeVersion .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteVersionFiles ADD Encoding .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteMedia ADD Decorative .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteForms ADD Moderation .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD Maintenance .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD Texts .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD Scripts .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD Consent .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteVersions ADD ScriptHosts .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD Actions .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteVersions ADD Kind .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteVersions ADD BaseId .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteVersions ADD Meta .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD SourceRevision .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteVersions ADD SourceRevision .* NULL$/),
            expect.stringMatching(/^ALTER TABLE QdSiteSites ADD IsolateHost .* NULL$/),
        ]);
        expect(plain.some((s) => /DEFAULT/.test(s))).toBe(false); // nothing to name on SQL Server: no column has a default
        expect(plain.filter((s) => /INDEX/.test(s))).toEqual(['CREATE INDEX IX_QdSiteSites_ThemeId ON QdSiteSites (ThemeId)', 'CREATE INDEX IX_QdSiteActionPresses_SiteId_ActionId_At ON QdSiteActionPresses (SiteId, ActionId, At)']);
        // the primary key of the files stays far below the 900 bytes of SQL Server: 40 + 160 characters
        const files = sql.find((s) => /QdSiteThemeFiles/.test(s) && /^CREATE TABLE/.test(s.replace(/["`\[\]]/g, '')))!;
        if (dialect === 'mssql') expect(files).toMatch(/\[ThemeId\] nvarchar\(40\)/);
        if (dialect === 'mssql') expect(files).toMatch(/\[Path\] nvarchar\(160\) COLLATE Latin1_General_100_BIN2_UTF8/);
        const down: string[] = [];
        const present = ['ThemeId', 'ThemeVersion', 'ThemeScheme', 'Encoding', 'Decorative', 'Moderation', 'Maintenance', 'Texts', 'Scripts', 'Consent', 'ScriptHosts', 'Actions', 'Kind', 'BaseId', 'Meta', 'SourceRevision', 'IsolateHost'].map((name) => ({ x: 1, name }));
        await step.down!({ dialect, query: async () => present, exec: async (s: string) => void down.push(s) } as any);
        const d = down.map((s) => s.replace(/["`\[\]]/g, ''));
        expect(d.findIndex((s) => /DROP INDEX/.test(s))).toBe(0);
        expect(d.filter((s) => /DROP COLUMN/.test(s)).map((s) => s.split(' DROP COLUMN ')[1])).toEqual(['IsolateHost', 'SourceRevision', 'SourceRevision', 'Meta', 'BaseId', 'Kind', 'Actions', 'ScriptHosts', 'Consent', 'Scripts', 'Texts', 'Maintenance', 'Moderation', 'Decorative', 'Encoding', 'ThemeVersion', 'ThemeId', 'ThemeScheme', 'ThemeVersion', 'ThemeId']);
        expect(d.filter((s) => /DROP TABLE/.test(s))).toEqual(['DROP TABLE QdSiteVersionSources', 'DROP TABLE QdSiteActionCounters', 'DROP TABLE QdSiteActionPresses', 'DROP TABLE QdSiteThemeFiles', 'DROP TABLE QdSiteThemes']);
    });
});

const site = (over: Partial<SiteRecord> = {}): SiteRecord => ({
    id: 's1', name: 'Shop', pathPrefix: '', hosts: [], baseUrl: '', language: 'en', title: 'Shop', description: '', logoMediaId: null, faviconMediaId: null, headerMenuId: null, footerMenuId: null, footerText: '',
    mediaFolder: '', indexable: true, theme: {} as SiteRecord['theme'], homePageId: 'p1', header: null, footer: null, dataCollections: [], themeId: null, themeVersion: null, themeScheme: null, activeVersionId: null,
    revision: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over,
});
const theme = (id: string, over: Partial<ThemeRecord> = {}): ThemeRecord => ({
    id, version: '1.0.0', name: `Theme ${id}`, author: 'Qodalis Solutions', description: `The ${id} look`, source: 'upload', package: null, integrity: 'sha512-abc', manifest: { api: 1, id, name: id } as ThemeRecord['manifest'],
    hasScripts: false, size: 1234, installedAt: '2026-01-02T00:00:00.000Z', installedBy: 'ana', ...over,
});
const file = (path: string, content = 'aGk='): ThemeFileRecord => ({ path, contentType: path.endsWith('.css') ? 'text/css' : 'application/json', size: 2, hash: 'a'.repeat(64), content });

const stores: Array<[string, () => Promise<{ store: SiteStore; close: () => void }>]> = [
    ['memory', async () => ({ store: new MemorySiteStore(), close: () => undefined })],
    [
        'sqlite',
        async () => {
            const db = new Database(':memory:');
            const store = new SqlSiteStore({ connection: sqliteConnection(db) });
            await store.ready;
            return { store, close: () => db.close() };
        },
    ],
];

describe.each(stores)('theme storage (%s store)', (_name, make) => {
    it('saves a theme with its files, reads them back, lists by name with q and paging', async () => {
        const { store, close } = await make();
        try {
            await store.saveTheme(theme('harbor', { name: 'Harbor', hasScripts: true }), [file('theme.json'), file('css/theme.css', 'YQ==')], { replace: false });
            await store.saveTheme(theme('atlas', { name: 'Atlas', description: 'Sober navy for consulting' }), [file('theme.json')], { replace: false });
            await store.saveTheme(theme('quill', { name: 'Quill' }), [], { replace: false });
            expect(await store.getTheme('harbor')).toMatchObject({ id: 'harbor', name: 'Harbor', hasScripts: true, source: 'upload', package: null, installedBy: 'ana', size: 1234, integrity: 'sha512-abc' });
            expect((await store.getTheme('harbor'))!.manifest).toMatchObject({ api: 1, id: 'harbor' });
            expect(await store.getTheme('nope')).toBeUndefined();
            expect((await store.listThemeFiles('harbor')).map((f) => f.path)).toEqual(['css/theme.css', 'theme.json']);
            expect(Object.keys((await store.listThemeFiles('harbor'))[0])).not.toContain('content');
            expect(await store.getThemeFile('harbor', 'css/theme.css')).toMatchObject({ content: 'YQ==', contentType: 'text/css', hash: 'a'.repeat(64) });
            expect(await store.getThemeFile('harbor', 'css/other.css')).toBeUndefined();
            expect((await store.readThemeFiles('harbor')).map((f) => f.content)).toEqual(['YQ==', 'aGk=']);
            const all = await store.listThemes(undefined, 0, 10);
            expect(all.total).toBe(3);
            expect(all.items.map((t) => t.id)).toEqual(['atlas', 'harbor', 'quill']);
            expect(Object.keys(all.items[0])).not.toContain('archive');
            expect((await store.listThemes(undefined, 1, 1)).items.map((t) => t.id)).toEqual(['harbor']);
            expect((await store.listThemes('NAVY', 0, 10)).items.map((t) => t.id)).toEqual(['atlas']);
            expect((await store.listThemes('100%', 0, 10)).total).toBe(0);
            expect((await store.allThemes()).map((t) => t.id)).toEqual(['atlas', 'harbor', 'quill']);
        } finally {
            close();
        }
    });

    it('an id that exists is a conflict without replace; replace swaps the record, the files and the archive', async () => {
        const { store, close } = await make();
        try {
            await store.saveTheme(theme('harbor'), [file('a.css'), file('b.css')], { replace: false });
            await expect(store.saveTheme(theme('harbor', { version: '2.0.0' }), [file('a.css')], { replace: false })).rejects.toBeInstanceOf(StoreConflictError);
            expect((await store.getTheme('harbor'))!.version).toBe('1.0.0');
            await store.saveTheme(theme('harbor', { version: '2.0.0' }), [file('c.css')], { replace: true });
            expect((await store.getTheme('harbor'))!.version).toBe('2.0.0');
            expect((await store.listThemeFiles('harbor')).map((f) => f.path)).toEqual(['c.css']);
            // a duplicate path inside one package is refused and nothing of it is kept
            await expect(store.saveTheme(theme('dup'), [file('x.css'), file('x.css')], { replace: false })).rejects.toBeInstanceOf(StoreConflictError);
            expect(await store.getTheme('dup')).toBeUndefined();
        } finally {
            close();
        }
    });

    it('deletes the theme with its files; sites that use a theme are found by name, and counted', async () => {
        const { store, close } = await make();
        try {
            await store.saveTheme(theme('harbor'), [file('a.css')], { replace: false });
            await store.saveTheme(theme('atlas'), [], { replace: false });
            await store.saveSite(site({ id: 's1', name: 'Zed', themeId: 'harbor', themeVersion: '1.0.0', themeScheme: 'dark' }), { create: true });
            await store.saveSite(site({ id: 's2', name: 'Alpha', pathPrefix: '/a', themeId: 'harbor', themeVersion: '1.0.0' }), { create: true });
            await store.saveSite(site({ id: 's3', name: 'None', pathPrefix: '/n' }), { create: true });
            expect(await store.sitesUsingTheme('harbor')).toEqual([{ id: 's2', name: 'Alpha' }, { id: 's1', name: 'Zed' }]);
            expect(await store.sitesUsingTheme('atlas')).toEqual([]);
            expect(await store.themeUsage()).toEqual({ harbor: 2 });
            expect(await store.getSite('s1')).toMatchObject({ themeId: 'harbor', themeVersion: '1.0.0', themeScheme: 'dark' });
            expect(await store.getSite('s3')).toMatchObject({ themeId: null, themeVersion: null, themeScheme: null });
            // a theme a site uses is kept by a conditional delete, decided with the delete itself; an unused one goes
            expect(await store.deleteTheme('harbor', { unlessUsed: true })).toBe(false);
            expect(await store.getTheme('harbor')).toBeDefined();
            expect(await store.deleteTheme('atlas', { unlessUsed: true })).toBe(true);
            expect(await store.getTheme('atlas')).toBeUndefined();
            await store.saveTheme(theme('atlas'), [], { replace: false });
            await store.deleteTheme('harbor');
            expect(await store.getTheme('harbor')).toBeUndefined();
            expect(await store.listThemeFiles('harbor')).toEqual([]);
            expect(await store.getTheme('atlas')).toBeDefined();
        } finally {
            close();
        }
    });

    it('a version remembers the theme it was built with; absent for the built-in look', async () => {
        const { store, close } = await make();
        try {
            await store.saveSite(site(), { create: true });
            const commit = (id: string, number: number, extra: object) => ({
                siteId: 's1', files: [], publish: [], unpublish: [], redirectsToSave: [], redirectIdsToDelete: [], keepVersions: 20,
                version: { id, siteId: 's1', number, createdAt: '2026-01-03T00:00:00.000Z', createdBy: null, engineVersion: '3.1.1', routes: [], fileCount: 0, note: '', warnings: [], ...extra },
            });
            await store.commitPublish(commit('v1', 1, {}));
            await store.commitPublish(commit('v2', 2, { themeId: 'harbor', themeVersion: '1.2.0' }));
            expect(await store.getVersion('v1')).not.toHaveProperty('themeId');
            expect(await store.getVersion('v2')).toMatchObject({ themeId: 'harbor', themeVersion: '1.2.0' });
        } finally {
            close();
        }
    });
});
