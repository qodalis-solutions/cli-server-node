import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import Database from 'better-sqlite3';
import { QdMigrationRunner, codeSource, rewriteStoredNamesFrom300, sqliteConnection, upgradeTablesFrom300, type QdSqlSession } from '@qodalis/server-plugin-databases';

const FIXTURE = readFileSync(join(__dirname, '..', 'fixtures', 'upgrade', '3.0.0', 'qcli-database.sql'), 'utf8');
const open = () => {
    const db = new Database(':memory:');
    db.exec(FIXTURE);
    return db;
};
const session = async <T>(db: Database.Database, fn: (s: QdSqlSession) => Promise<T>): Promise<T> => sqliteConnection(db).session(fn);
const tables = (db: Database.Database) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
const count = (db: Database.Database, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;

describe('upgradeTablesFrom300', () => {
    it('renames every Qcli table with its indexes and rewrites the history, keeping the rows; the second call does nothing', async () => {
        const db = open();
        const first = await session(db, (s) => upgradeTablesFrom300(s));
        expect(first.renamed.map((r) => r.to)).toEqual(expect.arrayContaining(['QdGroups', 'QdMigrationRuns', 'QdMigrations', 'QdUsers']));
        expect(tables(db).filter((t) => t.startsWith('Qcli'))).toEqual([]);
        expect(count(db, 'QdUsers')).toBe(2);
        expect(count(db, 'QdGroups')).toBe(1);
        expect(count(db, 'QdMigrationRuns')).toBe(1);
        expect(tables(db)).toContain('AcmeOrders');
        expect((db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'QdUsers' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((r) => r.name)).toEqual(['IX_QdUsers_Name']);
        expect((db.prepare('SELECT "Source" FROM "QdMigrations" ORDER BY "Source"').all() as Array<{ Source: string }>).map((r) => r.Source)).toEqual(['app', 'qd-users']);
        const second = await session(db, (s) => upgradeTablesFrom300(s));
        expect(second).toEqual({ renamed: [], historyRewritten: 0 });
        expect(count(db, 'QdUsers')).toBe(2);
    });

    it('finishes an interrupted rename: half renamed tables, then every table is renamed and row counts are unchanged', async () => {
        const db = open();
        db.exec('ALTER TABLE "QcliUsers" RENAME TO "QdUsers"; ALTER TABLE "QcliMigrations" RENAME TO "QdMigrations";');
        await session(db, (s) => upgradeTablesFrom300(s));
        expect(tables(db).filter((t) => t.startsWith('Qcli'))).toEqual([]);
        expect([count(db, 'QdUsers'), count(db, 'QdGroups'), count(db, 'QdMigrations')]).toEqual([2, 1, 2]);
        expect((db.prepare('SELECT "Source" FROM "QdMigrations" ORDER BY "Source"').all() as Array<{ Source: string }>).map((r) => r.Source)).toEqual(['app', 'qd-users']);
    });

    it('refuses when the old and the new table both exist, naming both, and changes nothing', async () => {
        const db = open();
        db.exec('CREATE TABLE "QdUsers" ("Id" TEXT)');
        await expect(session(db, (s) => upgradeTablesFrom300(s))).rejects.toThrow(/QcliUsers.*QdUsers.*both exist/s);
        expect(tables(db)).toContain('QcliGroups');
        expect(tables(db)).not.toContain('QdGroups');
    });

    it('leaves a custom prefix, explicit table names and a host that owns its schema alone', async () => {
        for (const options of [{ tablePrefix: 'Acme' }, { ownsSchema: true }]) {
            const db = open();
            expect(await session(db, (s) => upgradeTablesFrom300(s, options))).toEqual({ renamed: [], historyRewritten: 0 });
            expect(tables(db)).toContain('QcliUsers');
        }
        const db = open();
        await session(db, (s) => upgradeTablesFrom300(s, { tables: { Users: 'QcliUsers' } }));
        expect(tables(db)).toContain('QcliUsers');
        expect(tables(db)).toContain('QdGroups');
    });
});

describe('the runner on a 3.0.0 database', () => {
    it('renames at the first run, gives the applied migration the checksum it has now (not "changed") and re-runs nothing', async () => {
        const db = open();
        let ran = 0;
        const runner = new QdMigrationRunner('main', { connection: sqliteConnection(db) });
        runner.addSource(codeSource('qd-users', [{ id: '1', name: 'users and groups', up: async () => void ran++ }]));
        const run = await runner.up({ wait: true });
        expect(ran).toBe(0);
        expect('applied' in run ? run.applied : []).toEqual([]);
        expect(tables(db).filter((t) => t.startsWith('Qcli'))).toEqual([]);
        expect(count(db, 'QdUsers')).toBe(2);
        const states = await runner.status();
        expect(states.find((s) => s.source === 'qd-users')).toMatchObject({ id: '1', status: 'applied' });
    });
});

describe('the names a 3.0.0 server stored inside the tables', () => {
    const one = (db: Database.Database, sql: string) => db.prepare(sql).get() as Record<string, string>;

    it('event sources, package names and removed permission names are rewritten once, other text stays, and the tables carry their rows', async () => {
        const db = open();
        const runner = new QdMigrationRunner('main', { connection: sqliteConnection(db) });
        runner.addSource(codeSource('qd-users', [{ id: '1', name: 'users and groups', up: async () => undefined }]));
        await runner.up({ wait: true });
        expect(one(db, 'SELECT "Source" AS v FROM "QdScheduledEvents"').v).toBe('qd/orders');
        expect(one(db, 'SELECT "DataJson" AS v FROM "QdEventOutbox"').v).toBe('{"a":"qd/flows"}');
        expect(one(db, 'SELECT "OptionsJson" AS v FROM "QdEventOutbox"').v).toBe('{"source":"qd/jobs"}');
        const flow = one(db, 'SELECT * FROM "QdFlows"');
        expect(flow.TriggerEvent).toBe('qd/orders:created');
        expect(flow.TriggerFilter).toBe('{"from":"qd/orders"}');
        expect(flow.DraftJson).toBe('{"steps":[{"type":"x","by":"qd/jobs"}],"runners":{"permission":"console:install"}}');
        expect(flow.RunnersJson).toBe('{"permission":"console:install","also":"console:*"}');
        expect(flow.OriginSource).toBe('@qodalis/server-plugin-jobs');
        expect(one(db, 'SELECT "DefinitionJson" AS v FROM "QdFlowVersions"').v).toBe('{"trigger":"qd/orders:created","runners":["console:*"]}');
        expect(one(db, 'SELECT "DefinitionJson" AS v FROM "QdFlowActions"').v).toBe('{"run":{"command":"x"},"permission":"console:install","source":"qd/flows"}');
        // a config value keeps its words, only the removed permission name changes
        expect(one(db, 'SELECT "Data" AS v FROM "QdConfig"').v).toBe('{"installPermission":"console:install","other":"keep qcli/ words"}');
        // a second runner (the next start) changes nothing
        const again = await session(db, (s) => rewriteStoredNamesFrom300(s));
        expect(again.rewritten).toEqual({});
    });
});
