/** The link secret of a split host: a database store shares one between the processes (`reports.linkSecret`); a configured secret wins. */
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { CliDatabasesBuilder, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { CliReportsBuilder, LINK_SECRET_SETTING } from '../../plugins/reports/index';

const dirs: string[] = [];
const dbs: Database.Database[] = [];
afterEach(() => {
    while (dbs.length) dbs.pop()!.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'qcli-link-secret-'));
    dirs.push(dir);
    return dir;
};
const newDb = () => {
    const db = new Database(':memory:');
    dbs.push(db);
    return db;
};

/** One reports process on `db`; the state directory is its own (a container's). */
async function process(db: Database.Database | undefined, options: { secret?: string; stateDir?: string } = {}) {
    const builder = new CliReportsBuilder().stateDir(options.stateDir ?? tempDir()).filesDir(join(tempDir(), 'files')).setConsoleDir(false).background(false);
    if (options.secret) builder.linkSecret(options.secret);
    if (db) builder.useDatabase(new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build(), 'main');
    const result = builder.build();
    await result.ready;
    return result;
}

const secretRows = (db: Database.Database) => db.prepare('SELECT Name, Value FROM QcliReportSettings').all() as Array<{ Name: string; Value: string }>;
/** Whether `token` carries a valid signature for `service`: an expired link with a valid one is "expired", with another secret it is "not valid". */
async function verdict(service: { fileByToken(t: string): Promise<unknown> }, token: string): Promise<string> {
    try {
        await service.fileByToken(token);
        return 'ok';
    } catch (err) {
        return (err as { code?: string }).code ?? String(err);
    }
}

describe('link secret shared through the database store', () => {
    it('two instances on one database get the same secret, stored under reports.linkSecret (64 hex)', async () => {
        const db = newDb();
        const a = await process(db);
        const b = await process(db);
        const rows = secretRows(db);
        expect(rows).toHaveLength(1);
        expect(rows[0].Name).toBe(LINK_SECRET_SETTING);
        expect(rows[0].Value).toMatch(/^[0-9a-f]{64}$/);
        const token = a.service.makeToken('run1', 'csv', 1);
        expect(await verdict(b.service, token)).toBe('link_expired');
        expect(await verdict(a.service, b.service.makeToken('run1', 'csv', 1))).toBe('link_expired');
    });

    it('processes inserting at the same time agree on one value (insert if absent, then read back)', async () => {
        const db = newDb();
        const { store } = await process(db);
        const values = await Promise.all(['x', 'y', 'z', 'w'].map((v) => store.getOrCreateSetting!('race', v.repeat(64))));
        expect(new Set(values).size).toBe(1);
        expect(db.prepare("SELECT COUNT(*) AS n FROM QcliReportSettings WHERE Name = 'race'").get()).toEqual({ n: 1 });
    });

    it('a configured linkSecret wins over the stored one and writes nothing', async () => {
        const db = newDb();
        const stored = await process(db);
        const configured = await process(db, { secret: 'configured' });
        const token = configured.service.makeToken('run1', 'csv', 1);
        expect(await verdict(stored.service, token)).toBe('not_found');
        expect(await verdict(configured.service, token)).toBe('link_expired');
        const other = await process(db, { secret: 'configured' });
        expect(await verdict(other.service, token)).toBe('link_expired');
    });

    it('a secret file of an older version seeds the row, so links already sent still work', async () => {
        const db = newDb();
        const stateDir = tempDir();
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, 'link-secret'), 'a'.repeat(64));
        const first = await process(db, { stateDir });
        expect(secretRows(db)[0].Value).toBe('a'.repeat(64));
        const old = new CliReportsBuilder().linkSecret('a'.repeat(64)).filesDir(join(tempDir(), 'f')).setConsoleDir(false).build();
        expect(await verdict(first.service, old.service.makeToken('r', 'csv', 1))).toBe('link_expired');
        // another process without the file agrees with the row
        const second = await process(db);
        expect(await verdict(second.service, old.service.makeToken('r', 'csv', 1))).toBe('link_expired');
    });

    it('the in-memory store keeps a generated secret per process', async () => {
        const a = await process(undefined);
        const b = await process(undefined);
        expect(await verdict(b.service, a.service.makeToken('run1', 'csv', 1))).toBe('not_found');
        expect(await verdict(a.service, a.service.makeToken('run1', 'csv', 1))).toBe('link_expired');
    });
});
