/**
 * Config stores: in memory, JSON file and database (SQLite here; PostgreSQL with
 * QD_TEST_POSTGRES): versions, conflicts, removals, persistence.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import {
    QdConfigConflictError,
    InMemoryConfigStore,
    JsonFileConfigStore,
    applyQdConfigChanges,
    describeQdConfigStore,
    describeQdConfigStoreLine,
    type IQdConfigStore,
} from '@qodalis/server-abstractions';
import { storeContract } from './config-store-contract';
import { QdDatabaseConfigStore, QdMigrationRunner, qdDatabaseName, postgresConnection, sqliteConnection } from '@qodalis/server-plugin-databases';

describe('applyQdConfigChanges', () => {
    it('sets, replaces and removes without touching the input', () => {
        const values = { a: 1, b: 2 };
        expect(applyQdConfigChanges(values, { a: 3, b: null, c: 'x' })).toEqual({ a: 3, c: 'x' });
        expect(values).toEqual({ a: 1, b: 2 });
    });
});

storeContract('InMemoryConfigStore', async () => new InMemoryConfigStore());

describe('InMemoryConfigStore', () => {
    it('is the runtime source', () => {
        expect(new InMemoryConfigStore().source).toBe('runtime');
    });

    it('describes itself: in memory, lost on restart', () => {
        expect(new InMemoryConfigStore().describe()).toEqual({ kind: 'memory', title: 'In memory', detail: '', persistent: false });
        expect(describeQdConfigStoreLine(describeQdConfigStore(new InMemoryConfigStore()))).toBe('In memory, changes are lost on restart');
    });
});

describe('describeQdConfigStore', () => {
    it("a store without describe() is a custom store named after its class; persistent unless it is the runtime source", () => {
        class RedisConfigStore extends InMemoryConfigStore {
            readonly source = 'database' as const;
        }
        const redis = new RedisConfigStore();
        (redis as { describe?: unknown }).describe = undefined;
        expect(describeQdConfigStore(redis)).toEqual({ kind: 'custom', title: 'Custom store', detail: 'RedisConfigStore', persistent: true });
        const plain: IQdConfigStore = { source: 'runtime', read: async () => ({ values: {}, version: 0 }), write: async () => ({ values: {}, version: 1 }) };
        expect(describeQdConfigStore(plain)).toEqual({ kind: 'custom', title: 'Custom store', detail: '', persistent: false });
    });

    it('a custom description is used as given', () => {
        const store: IQdConfigStore = {
            source: 'database',
            describe: () => ({ kind: 'database', title: 'Redis', detail: 'db 3', persistent: true }),
            read: async () => ({ values: {}, version: 0 }),
            write: async () => ({ values: {}, version: 1 }),
        };
        expect(describeQdConfigStoreLine(describeQdConfigStore(store))).toBe('Redis (db 3), kept across restarts');
    });
});

let tempDir: string;
storeContract(
    'JsonFileConfigStore',
    async () => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-config-'));
        return new JsonFileConfigStore(path.join(tempDir, 'config.json'));
    },
    async () => fs.rmSync(tempDir, { recursive: true, force: true }),
);

describe('JsonFileConfigStore', () => {
    let dir: string;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-config-'));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('describes itself by the path relative to the app, or the file name only outside it', () => {
        expect(new JsonFileConfigStore(path.join(dir, 'qd-demo-config.json')).describe()).toEqual({
            kind: 'file',
            title: 'JSON file',
            detail: 'qd-demo-config.json',
            persistent: true,
        });
        expect(new JsonFileConfigStore(path.join(process.cwd(), 'data', 'config.json')).describe().detail).toBe('data/config.json');
        expect(new JsonFileConfigStore('qd-demo-config.json').describe().detail).toBe('qd-demo-config.json');
    });

    it('is the file source and persists across instances, in the documented shape', async () => {
        const file = path.join(dir, 'nested', 'config.json');
        const store = new JsonFileConfigStore(file);
        expect(store.source).toBe('file');
        await store.write('custom', 'custom', { motd: 'hi' });
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ custom: { custom: { values: { motd: 'hi' }, version: 1 } } });
        const again = new JsonFileConfigStore(file);
        expect(await again.read('custom', 'custom')).toEqual({ values: { motd: 'hi' }, version: 1 });
    });

    it('writes the file readable by the owner only', async () => {
        if (process.platform === 'win32') return;
        const file = path.join(dir, 'config.json');
        await new JsonFileConfigStore(file).write('p', 's', { secret: 'x' });
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.readdirSync(dir)).toEqual(['config.json']);
    });

    it('a missing or empty file is empty', async () => {
        const file = path.join(dir, 'config.json');
        expect(await new JsonFileConfigStore(file).read('p', 's')).toEqual({ values: {}, version: 0 });
        fs.writeFileSync(file, '  \n');
        expect(await new JsonFileConfigStore(file).read('p', 's')).toEqual({ values: {}, version: 0 });
    });

    it('refuses a file that is not JSON', async () => {
        const file = path.join(dir, 'config.json');
        fs.writeFileSync(file, '{oops');
        await expect(new JsonFileConfigStore(file).read('p', 's')).rejects.toThrow(/is not valid JSON/);
    });

    it('ignores malformed sections and versions', async () => {
        const file = path.join(dir, 'config.json');
        fs.writeFileSync(file, JSON.stringify({ p: { s: { values: [1], version: -3 }, t: 'x', u: { values: { a: 1 }, version: 2 } }, q: [] }));
        const store = new JsonFileConfigStore(file);
        expect(await store.read('p', 's')).toEqual({ values: {}, version: 0 });
        expect(await store.read('p', 't')).toEqual({ values: {}, version: 0 });
        expect(await store.read('p', 'u')).toEqual({ values: { a: 1 }, version: 2 });
    });

    it('a failed write leaves the file and the cache as they were', async () => {
        if (process.platform === 'win32' || process.getuid?.() === 0) return;
        const sub = path.join(dir, 'ro');
        fs.mkdirSync(sub);
        const file = path.join(sub, 'config.json');
        const store = new JsonFileConfigStore(file);
        await store.write('p', 's', { a: 1 });
        fs.chmodSync(sub, 0o500);
        try {
            await expect(store.write('p', 's', { a: 2 })).rejects.toThrow();
            expect(await store.read('p', 's')).toEqual({ values: { a: 1 }, version: 1 });
        } finally {
            fs.chmodSync(sub, 0o700);
        }
    });
});

let sectionDir: string;
storeContract(
    'JsonFileConfigStore (a section of a settings file)',
    async () => {
        sectionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-config-section-'));
        const file = path.join(sectionDir, 'app.json');
        fs.writeFileSync(file, JSON.stringify({ logging: { level: 'info' }, app: { name: 'demo' } }, null, 4));
        return new JsonFileConfigStore(file, { section: 'app.qd' });
    },
    async () => fs.rmSync(sectionDir, { recursive: true, force: true }),
);

describe('JsonFileConfigStore with a section (an app settings file)', () => {
    let dir: string;
    let file: string;
    const original = {
        ConnectionStrings: { main: 'Server=db;Password=keep-me' },
        logging: { level: 'info', targets: ['console', 'file'] },
        port: 8080,
        flags: [true, false],
    };
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-config-section-'));
        file = path.join(dir, 'app.json');
        fs.writeFileSync(file, `${JSON.stringify(original, null, 4)}\n`);
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('describes itself by the file and the section', () => {
        expect(new JsonFileConfigStore(file, { section: 'qd' }).describe()).toEqual({
            kind: 'file',
            title: 'JSON file',
            detail: 'app.json, section qd',
            persistent: true,
        });
        expect(new JsonFileConfigStore(path.join(process.cwd(), 'config', 'app.json'), { section: 'qd' }).describe().detail).toBe('config/app.json, section qd');
        expect(new JsonFileConfigStore(file, { section: 'app:qd' }).describe().detail).toBe('app.json, section app.qd');
        expect(describeQdConfigStoreLine(new JsonFileConfigStore(file, { section: 'qd' }).describe())).toBe('JSON file (app.json, section qd), kept across restarts');
    });

    it('keeps the settings under the section and the rest of the file as it was (keys, order, indentation, trailing newline)', async () => {
        const store = new JsonFileConfigStore(file, { section: 'qd' });
        await store.write('jobs', 'history', { maxAge: '30d' });
        const text = fs.readFileSync(file, 'utf8');
        const parsed = JSON.parse(text);
        expect(parsed).toEqual({ ...original, qd: { jobs: { history: { values: { maxAge: '30d' }, version: 1 } } } });
        expect(Object.keys(parsed)).toEqual(['ConnectionStrings', 'logging', 'port', 'flags', 'qd']);
        expect(text).toContain('\n    "logging": {\n        "level": "info"');
        expect(text.endsWith('}\n')).toBe(true);
    });

    it('a nested section (app.qd or app:qd) is created inside the existing object', async () => {
        fs.writeFileSync(file, JSON.stringify({ app: { name: 'demo' }, other: 1 }, null, 2));
        await new JsonFileConfigStore(file, { section: 'app:qd' }).write('p', 's', { a: 1 });
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ app: { name: 'demo', qd: { p: { s: { values: { a: 1 }, version: 1 } } } }, other: 1 });
        expect(await new JsonFileConfigStore(file, { section: 'app.qd' }).read('p', 's')).toEqual({ values: { a: 1 }, version: 1 });
    });

    it('re-reads the rest of the file on every write: edits made meanwhile are kept', async () => {
        const store = new JsonFileConfigStore(file, { section: 'qd' });
        await store.write('p', 's', { a: 1 });
        const edited = JSON.parse(fs.readFileSync(file, 'utf8'));
        edited.port = 9090;
        edited.added = 'by hand';
        fs.writeFileSync(file, JSON.stringify(edited, null, 4));
        await store.write('p', 's', { b: 2 });
        const after = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(after.port).toBe(9090);
        expect(after.added).toBe('by hand');
        expect(after.qd.p.s).toEqual({ values: { a: 1, b: 2 }, version: 2 });
    });

    it('versions persist across instances (a restart) and a stale version is refused', async () => {
        await new JsonFileConfigStore(file, { section: 'qd' }).write('p', 's', { a: 1 });
        const restarted = new JsonFileConfigStore(file, { section: 'qd' });
        expect(await restarted.read('p', 's')).toEqual({ values: { a: 1 }, version: 1 });
        await expect(restarted.write('p', 's', { a: 2 }, 0)).rejects.toMatchObject({ currentVersion: '1' });
        expect((await restarted.write('p', 's', { a: 2 }, 1)).version).toBe(2);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).qd.p.s.version).toBe(2);
    });

    it('writes atomically: a temporary file renamed over the original (a new inode), none left behind; the file keeps its mode', async () => {
        if (process.platform === 'win32') return;
        fs.chmodSync(file, 0o644);
        const before = fs.statSync(file).ino;
        // A reader holding the old file sees it whole: it is replaced, never rewritten in place
        const held = fs.openSync(file, 'r');
        try {
            await new JsonFileConfigStore(file, { section: 'qd' }).write('p', 's', { a: 1 });
            expect(JSON.parse(fs.readFileSync(held, 'utf8'))).toEqual(original);
        } finally {
            fs.closeSync(held);
        }
        expect(fs.statSync(file).ino).not.toBe(before);
        expect(fs.readdirSync(dir)).toEqual(['app.json']);
        expect(fs.statSync(file).mode & 0o777).toBe(0o644);
    });

    it('a new settings file is created with the section, readable by the owner only', async () => {
        if (process.platform === 'win32') return;
        const fresh = path.join(dir, 'new', 'settings.json');
        await new JsonFileConfigStore(fresh, { section: 'qd' }).write('p', 's', { a: 1 });
        expect(JSON.parse(fs.readFileSync(fresh, 'utf8'))).toEqual({ qd: { p: { s: { values: { a: 1 }, version: 1 } } } });
        expect(fs.statSync(fresh).mode & 0o777).toBe(0o600);
    });

    it('a section that is not an object, or a file that is not JSON, is refused and the file left untouched', async () => {
        fs.writeFileSync(file, JSON.stringify({ qd: 'oops', app: [1] }));
        await expect(new JsonFileConfigStore(file, { section: 'qd' }).read('p', 's')).rejects.toThrow(/qd is not an object/);
        await expect(new JsonFileConfigStore(file, { section: 'app.qd' }).read('p', 's')).rejects.toThrow(/app is not an object/);
        const store = new JsonFileConfigStore(file, { section: 'fresh' });
        expect(await store.read('p', 's')).toEqual({ values: {}, version: 0 });
        fs.writeFileSync(file, '{broken');
        await expect(store.write('p', 's', { a: 1 })).rejects.toThrow(/is not valid JSON/);
        expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
        // The failed change is not kept
        fs.writeFileSync(file, '{}');
        expect(await store.read('p', 's')).toEqual({ values: {}, version: 0 });
    });

    it('an empty part of the section path is refused', () => {
        expect(() => new JsonFileConfigStore(file, { section: 'app..qd' })).toThrow('invalid config file section: app..qd');
        expect(new JsonFileConfigStore(file, { section: '  ' }).sectionPath).toEqual([]);
    });
});

let sqlite: Database.Database;
storeContract(
    'QdDatabaseConfigStore (SQLite)',
    async () => {
        sqlite = new Database(':memory:');
        const store = new QdDatabaseConfigStore({ connection: sqliteConnection(sqlite) });
        await store.ready;
        return store;
    },
    async () => sqlite.close(),
);

describe('QdDatabaseConfigStore', () => {
    it('is the database source; creates QdConfig through the qd-config migration', async () => {
        const db = new Database(':memory:');
        const store = new QdDatabaseConfigStore({ connection: sqliteConnection(db) });
        await store.ready;
        expect(store.source).toBe('database');
        expect(store.migrationSource.name).toBe('qd-config');
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r: any) => r.name);
        expect(tables).toContain('QdConfig');
        expect(tables).toContain('QdMigrations');
        const applied = db.prepare('SELECT "Source", "Id" FROM "QdMigrations"').all();
        expect(applied).toEqual([{ Source: 'qd-config', Id: '1' }]);
        db.close();
    });

    it('describes itself by dialect, database name and table; never credentials', async () => {
        const db = new Database(':memory:');
        const memory = new QdDatabaseConfigStore({ connection: sqliteConnection(db) });
        await memory.ready;
        expect(memory.describe()).toEqual({ kind: 'database', title: 'Database', detail: 'SQLite, table QdConfig', persistent: true });
        const named = new QdDatabaseConfigStore({ connection: sqliteConnection(db), database: '/var/lib/app/qd.db', tablePrefix: 'App' });
        await named.ready;
        expect(named.describe().detail).toBe('SQLite database qd.db, table AppConfig');
        db.close();

        // PostgreSQL from a pool's connection string: the name only (the database is offline here)
        const pool = {
            options: { connectionString: 'postgresql://admin:s3cr3t@db.internal:5432/qd?sslmode=require' },
            connect: async () => {
                throw new Error('offline');
            },
        };
        const connection = postgresConnection(pool as never);
        expect(connection.database).toBe('qd');
        const pg = new QdDatabaseConfigStore({ connection, schema: 'qd' });
        await pg.ready.catch(() => undefined);
        const described = pg.describe();
        expect(described.detail).toBe('PostgreSQL database qd, table qd.QdConfig');
        expect(JSON.stringify(described)).not.toMatch(/s3cr3t|admin|db\.internal|5432/);
        expect(qdDatabaseName('Server=db;Database=qd;User Id=sa;Password=s3cr3t')).toBeUndefined();
        expect(qdDatabaseName('mysql://root:s3cr3t@localhost/shop')).toBe('shop');
        expect(qdDatabaseName('orders')).toBe('orders');
        // A connection string given as the name is never shown
        const sqlServer = new QdDatabaseConfigStore({
            connection: { dialect: 'mssql', session: async () => { throw new Error('offline'); } },
            database: 'Server=db;Database=qd;User Id=sa;Password=s3cr3t',
        });
        await sqlServer.ready.catch(() => undefined);
        expect(sqlServer.describe().detail).toBe('SQL Server, table QdConfig');
    });

    it('stores one row per section with its values as JSON', async () => {
        const db = new Database(':memory:');
        const store = new QdDatabaseConfigStore({ connection: sqliteConnection(db) });
        await store.write('cors', 'cors', { allowedOrigins: ['https://a.example'] });
        const rows = db.prepare('SELECT "Provider", "Section", "Version", "Data" FROM "QdConfig"').all() as any[];
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ Provider: 'cors', Section: 'cors', Version: 1 });
        expect(JSON.parse(rows[0].Data)).toEqual({ allowedOrigins: ['https://a.example'] });
        db.close();
    });

    it('persists across stores on the same database (a restart)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-config-db-'));
        try {
            const file = path.join(dir, 'config.db');
            const a = new Database(file);
            await new QdDatabaseConfigStore({ connection: sqliteConnection(a) }).write('p', 's', { x: 1 });
            a.close();
            const b = new Database(file);
            const store = new QdDatabaseConfigStore({ connection: sqliteConnection(b) });
            expect(await store.read('p', 's')).toEqual({ values: { x: 1 }, version: 1 });
            b.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('table prefix and per-table name', async () => {
        const db = new Database(':memory:');
        await new QdDatabaseConfigStore({ connection: sqliteConnection(db), tablePrefix: 'App' }).write('p', 's', { a: 1 });
        await new QdDatabaseConfigStore({ connection: sqliteConnection(db), tables: { Config: 'Settings' } }).write('p', 's', { a: 1 });
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r: any) => r.name);
        expect(tables).toEqual(expect.arrayContaining(['AppConfig', 'Settings']));
        expect(() => new QdDatabaseConfigStore({ connection: sqliteConnection(db), tables: { Config: 'bad name' } })).toThrow('invalid table name');
        db.close();
    });

    it('a conflict rolls the transaction back', async () => {
        const db = new Database(':memory:');
        const store = new QdDatabaseConfigStore({ connection: sqliteConnection(db) });
        await store.write('p', 's', { a: 1 });
        await expect(store.write('p', 's', { a: 2 }, 0)).rejects.toBeInstanceOf(QdConfigConflictError);
        expect(db.inTransaction).toBe(false);
        expect(await store.read('p', 's')).toEqual({ values: { a: 1 }, version: 1 });
        // Still usable
        expect((await store.write('p', 's', { a: 3 }, 1)).version).toBe(2);
        db.close();
    });

    it('corrupt data reads as empty', async () => {
        const db = new Database(':memory:');
        const store = new QdDatabaseConfigStore({ connection: sqliteConnection(db) });
        await store.write('p', 's', { a: 1 });
        db.prepare('UPDATE "QdConfig" SET "Data" = ?').run('{nope');
        expect(await store.read('p', 's')).toEqual({ values: {}, version: 1 });
        db.close();
    });

    it('can be shown in the databases plugin (migration source and connection)', async () => {
        const db = new Database(':memory:');
        const store = new QdDatabaseConfigStore({ connection: sqliteConnection(db) });
        await store.ready;
        const runner = new QdMigrationRunner('config', { connection: store.connection }).addSource(store.migrationSource);
        const states = await runner.status();
        expect(states.map((s) => `${s.source}:${s.id}:${s.status}`)).toEqual(['qd-config:1:applied']);
        db.close();
    });
});

const PG = process.env.QD_TEST_POSTGRES;
describe.skipIf(!PG)('QdDatabaseConfigStore (PostgreSQL)', () => {
    it('writes, reads and refuses a stale version', async () => {
        const { Pool } = await import('pg');
        const pool = new Pool({ connectionString: PG });
        // A prefix of its own: the config table and the migration history tables are this test's and dropped at the end
        const prefix = `T${Math.random().toString(36).slice(2, 8)}`;
        try {
            const store = new QdDatabaseConfigStore({ connection: postgresConnection(pool), tablePrefix: prefix });
            await store.ready;
            expect(await store.write('p', 's', { a: 1 })).toEqual({ values: { a: 1 }, version: 1 });
            await expect(store.write('p', 's', { a: 2 }, 0)).rejects.toBeInstanceOf(QdConfigConflictError);
            // Concurrent writers never lose a change
            await Promise.all(Array.from({ length: 5 }, (_, i) => store.write('p', 's', { [`k${i}`]: i })));
            const final = await store.read('p', 's');
            expect(final.version).toBe(6);
            expect(Object.keys(final.values).sort()).toEqual(['a', 'k0', 'k1', 'k2', 'k3', 'k4']);
        } finally {
            for (const table of ['Config', 'MigrationRuns', 'Migrations']) await pool.query(`DROP TABLE IF EXISTS "${prefix}${table}"`).catch(() => undefined);
            await pool.end();
        }
    });
});
