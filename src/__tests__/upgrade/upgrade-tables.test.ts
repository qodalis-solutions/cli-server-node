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
/** The tables the runner's sources declare in the fixture (what the 3.0.0 database holds). */
const NAMES = ['QdMigrations', 'QdMigrationRuns', 'QdUsers', 'QdGroups', 'QdScheduledEvents', 'QdEventOutbox', 'QdFlows', 'QdFlowVersions', 'QdFlowActions', 'QdConfig'];
const session = async <T>(db: Database.Database, fn: (s: QdSqlSession) => Promise<T>): Promise<T> => sqliteConnection(db).session(fn);
const tables = (db: Database.Database) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
const count = (db: Database.Database, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;

describe('upgradeTablesFrom300', () => {
    it('renames every Qcli table with its indexes and rewrites the history, keeping the rows; the second call does nothing', async () => {
        const db = open();
        const first = await session(db, (s) => upgradeTablesFrom300(s, { names: NAMES }));
        expect(first.renamed.map((r) => r.to)).toEqual(expect.arrayContaining(['QdGroups', 'QdMigrationRuns', 'QdMigrations', 'QdUsers']));
        expect(tables(db).filter((t) => t.startsWith('Qcli'))).toEqual([]);
        expect(count(db, 'QdUsers')).toBe(2);
        expect(count(db, 'QdGroups')).toBe(1);
        expect(count(db, 'QdMigrationRuns')).toBe(1);
        expect(tables(db)).toContain('AcmeOrders');
        expect((db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'QdUsers' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((r) => r.name)).toEqual(['IX_QdUsers_Name']);
        expect((db.prepare('SELECT "Source" FROM "QdMigrations" ORDER BY "Source"').all() as Array<{ Source: string }>).map((r) => r.Source)).toEqual(['app', 'qd-users']);
        const second = await session(db, (s) => upgradeTablesFrom300(s, { names: NAMES }));
        expect(second).toEqual({ renamed: [], historyRewritten: 0 });
        expect(count(db, 'QdUsers')).toBe(2);
    });

    it('finishes an interrupted rename: half renamed tables, then every table is renamed and row counts are unchanged', async () => {
        const db = open();
        db.exec('ALTER TABLE "QcliUsers" RENAME TO "QdUsers"; ALTER TABLE "QcliMigrations" RENAME TO "QdMigrations";');
        await session(db, (s) => upgradeTablesFrom300(s, { names: NAMES }));
        expect(tables(db).filter((t) => t.startsWith('Qcli'))).toEqual([]);
        expect([count(db, 'QdUsers'), count(db, 'QdGroups'), count(db, 'QdMigrations')]).toEqual([2, 1, 2]);
        expect((db.prepare('SELECT "Source" FROM "QdMigrations" ORDER BY "Source"').all() as Array<{ Source: string }>).map((r) => r.Source)).toEqual(['app', 'qd-users']);
    });

    it('refuses when the old and the new table both exist, naming both, and changes nothing', async () => {
        const db = open();
        db.exec('CREATE TABLE "QdUsers" ("Id" TEXT)');
        await expect(session(db, (s) => upgradeTablesFrom300(s, { names: NAMES }))).rejects.toThrow(/QcliUsers.*QdUsers.*both exist/s);
        expect(tables(db)).toContain('QcliGroups');
        expect(tables(db)).not.toContain('QdGroups');
    });

    it('leaves a custom prefix, explicit table names and a host that owns its schema alone', async () => {
        for (const options of [{ tablePrefix: 'Acme' }, { ownsSchema: true }]) {
            const db = open();
            expect(await session(db, (s) => upgradeTablesFrom300(s, { names: NAMES, ...options }))).toEqual({ renamed: [], historyRewritten: 0 });
            expect(tables(db)).toContain('QcliUsers');
        }
        const db = open();
        await session(db, (s) => upgradeTablesFrom300(s, { names: ['QcliUsers', 'QdGroups'], tables: { Users: 'QcliUsers' } }));
        expect(tables(db)).toContain('QcliUsers');
        expect(tables(db)).toContain('QdGroups');
    });

    it('renames only the tables the runner declares: a host table QcliOrders and a table another plugin pinned stay as they are', async () => {
        const db = open();
        db.exec('CREATE TABLE "QcliOrders" ("Id" TEXT); INSERT INTO "QcliOrders" VALUES (\'o1\');');
        // plugin B's runner declares only the groups table (and the history): QcliUsers is plugin A's, pinned to its old name
        const b = await session(db, (s) => upgradeTablesFrom300(s, { names: ['QdMigrations', 'QdMigrationRuns', 'QdGroups'] }));
        expect(b.renamed.map((r) => r.to).sort()).toEqual(['QdGroups', 'QdMigrationRuns', 'QdMigrations']);
        expect(tables(db)).toEqual(expect.arrayContaining(['QcliOrders', 'QcliUsers', 'QdGroups']));
        expect(count(db, 'QcliOrders')).toBe(1);
        expect(count(db, 'QcliUsers')).toBe(2);
    });

    it('is one transaction: a failure after a rename leaves every table under its old name', async () => {
        const db = open();
        // the index name the rename wants is taken: the failure comes after QcliUsers was renamed
        db.exec('CREATE TABLE "Other" ("Name" TEXT); CREATE INDEX "IX_QdUsers_Name" ON "Other" ("Name");');
        await expect(session(db, (s) => upgradeTablesFrom300(s, { names: NAMES }))).rejects.toThrow();
        expect(tables(db).filter((t) => t.startsWith('Qd'))).toEqual([]);
        expect(tables(db)).toContain('QcliUsers');
        expect(count(db, 'QcliUsers')).toBe(2);
    });

    it('renames leftover Qcli indexes of a declared table at every start, however the table got its name', async () => {
        const db = open();
        db.exec('ALTER TABLE "QcliUsers" RENAME TO "QdUsers"');
        const indexes = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'QdUsers' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((r) => r.name);
        expect(indexes()).toEqual(['IX_QcliUsers_Name']);
        await session(db, (s) => upgradeTablesFrom300(s, { names: NAMES }));
        expect(indexes()).toEqual(['IX_QdUsers_Name']);
        await session(db, (s) => upgradeTablesFrom300(s, { names: NAMES }));
        expect(indexes()).toEqual(['IX_QdUsers_Name']);
    });

    it('empties the tables declared as ending with 3.0.0 (sessions, API tokens) in the step that renames them, not on a later start', async () => {
        const db = open();
        db.exec(`CREATE TABLE "QcliSessions" ("Id" TEXT); INSERT INTO "QcliSessions" VALUES ('s1'), ('s2');
                 CREATE TABLE "QcliApiTokens" ("Id" TEXT); INSERT INTO "QcliApiTokens" VALUES ('t1');`);
        const options = { names: [...NAMES, 'QdSessions', 'QdApiTokens'], clearedOnRename: ['QdSessions', 'QdApiTokens'] };
        await session(db, (s) => upgradeTablesFrom300(s, options));
        expect([count(db, 'QdSessions'), count(db, 'QdApiTokens'), count(db, 'QdUsers')]).toEqual([0, 0, 2]);
        db.exec(`INSERT INTO "QdSessions" VALUES ('s3'); INSERT INTO "QdApiTokens" VALUES ('t2');`);
        await session(db, (s) => upgradeTablesFrom300(s, options));
        expect([count(db, 'QdSessions'), count(db, 'QdApiTokens')]).toEqual([1, 1]);
    });
});

describe('the runner on a 3.0.0 database', () => {
    it('renames at the first run, gives the applied migration the checksum it has now (not "changed") and re-runs nothing', async () => {
        const db = open();
        let ran = 0;
        const runner = new QdMigrationRunner('main', { connection: sqliteConnection(db) });
        runner.addSource(codeSource('qd-users', [{ id: '1', name: 'users and groups', up: async () => void ran++ }], { tables: NAMES }));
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

    it('event sources and package names (from the start of the value) and permission names (by key) are rewritten once; payloads and other text stay', async () => {
        const db = open();
        const runner = new QdMigrationRunner('main', { connection: sqliteConnection(db) });
        runner.addSource(codeSource('qd-users', [{ id: '1', name: 'users and groups', up: async () => undefined }], { tables: NAMES }));
        await runner.up({ wait: true });
        expect(one(db, 'SELECT "Source" AS v FROM "QdScheduledEvents"').v).toBe('qd/orders');
        // an event's payload and options are never changed
        expect(one(db, 'SELECT "DataJson" AS v FROM "QdScheduledEvents"').v).toBe('{"x":1}');
        expect(one(db, 'SELECT "DataJson" AS v FROM "QdEventOutbox"').v).toBe('{"a":"qcli/flows"}');
        expect(one(db, 'SELECT "OptionsJson" AS v FROM "QdEventOutbox"').v).toBe('{"source":"qcli/jobs"}');
        const flow = one(db, 'SELECT * FROM "QdFlows"');
        expect(flow.TriggerEvent).toBe('qcli/orders:created');
        expect(flow.TriggerFilter).toBe('{"from":"qcli/orders"}');
        expect(flow.DraftJson).toBe('{"steps":[{"type":"x","by":"qcli/jobs"}],"runners":{"permission":"console:install"}}');
        expect(flow.RunnersJson).toBe('{"permission":"console:install","also":"dashboard:*"}');
        expect(flow.OriginSource).toBe('@qodalis/server-plugin-jobs');
        expect(one(db, 'SELECT "DefinitionJson" AS v FROM "QdFlowVersions"').v).toBe('{"trigger":"qcli/orders:created","runners":["dashboard:*"]}');
        expect(one(db, 'SELECT "DefinitionJson" AS v FROM "QdFlowActions"').v).toBe('{"run":{"command":"x"},"permission":"console:install","source":"qcli/flows"}');
        expect(one(db, 'SELECT "Data" AS v FROM "QdConfig"').v).toBe('{"installPermission":"dashboard:install","other":"keep qcli/ words"}');
        // a second runner (the next start) changes nothing
        const again = await session(db, (s) => rewriteStoredNamesFrom300(s));
        expect(again.rewritten).toEqual({});
    });

    it('runtime job definitions and their versions: permission names are rewritten by key, once', async () => {
        const db = new Database(':memory:');
        db.exec(`CREATE TABLE "QdJobDefinitions" ("Name" TEXT PRIMARY KEY, "DefinitionJson" TEXT NOT NULL);
            CREATE TABLE "QdJobDefinitionVersions" ("Name" TEXT, "Version" INTEGER, "DefinitionJson" TEXT NOT NULL);
            INSERT INTO "QdJobDefinitions" VALUES ('j', '{"permission":"dashboard:install","note":"dashboard:install"}');
            INSERT INTO "QdJobDefinitionVersions" VALUES ('j', 1, '{"permissions":["dashboard:*"]}');`);
        await session(db, (s) => rewriteStoredNamesFrom300(s));
        expect(one(db, 'SELECT "DefinitionJson" AS v FROM "QdJobDefinitions"').v).toBe('{"permission":"console:install","note":"dashboard:install"}');
        expect(one(db, 'SELECT "DefinitionJson" AS v FROM "QdJobDefinitionVersions"').v).toBe('{"permissions":["console:*"]}');
        expect((await session(db, (s) => rewriteStoredNamesFrom300(s))).rewritten).toEqual({});
    });

    it('a flow trigger event and a wait on a dashboard: event type go through the event-type map; invalid JSON is left as it is', async () => {
        const db = open();
        db.exec(`UPDATE "QcliFlows" SET "TriggerEvent" = 'dashboard:extensions-changed', "DraftJson" = 'not json {dashboard:install'`);
        await session(db, (s) => upgradeTablesFrom300(s, { names: NAMES }));
        await session(db, (s) => rewriteStoredNamesFrom300(s));
        const flow = one(db, 'SELECT * FROM "QdFlows"');
        expect(flow.TriggerEvent).toBe('console:extensions-changed');
        expect(flow.DraftJson).toBe('not json {dashboard:install');
    });

    it('config sections move from qcli.<x> to qd.<x> once; where both exist the new one wins and the old one is removed', async () => {
        const db = open();
        db.exec(`INSERT INTO "QcliConfig" VALUES ('qcli.secrets', 'secrets', 1, '{"keepVersions":4}', 'x'), ('qcli.connections', 'c', 1, '{"a":1}', 'x'), ('qd.connections', 'c', 3, '{"a":2}', 'x'), ('acme.qcli.secrets', 's', 1, '{}', 'x')`);
        await session(db, (s) => upgradeTablesFrom300(s, { names: NAMES }));
        await session(db, (s) => rewriteStoredNamesFrom300(s));
        const rows = (db.prepare('SELECT "Provider", "Section", "Data" FROM "QdConfig" ORDER BY "Provider", "Section"').all() as Array<Record<string, string>>).map((r) => `${r.Provider}/${r.Section}=${r.Data}`);
        expect(rows).toEqual(expect.arrayContaining(['qd.secrets/secrets={"keepVersions":4}', 'qd.connections/c={"a":2}', 'acme.qcli.secrets/s={}']));
        expect(rows.filter((r) => /^qcli\./.test(r))).toEqual([]);
    });
});
