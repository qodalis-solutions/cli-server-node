/** The job definition stores (JSON file, SQLite, memory): one suite against each. */
import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { JsonJobDefinitionStore, MemoryJobDefinitionStore, SqlJobDefinitionStore, type ICliJobDefinitionStore, type JobDefinitionRecord, type JobDefinitionVersionRecord } from '../../plugins/jobs/index';

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0)) c();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'qcli-jobdefs-'));
    dirs.push(d);
    return d;
};

const definition = (name: string, extra: Record<string, unknown> = {}) => ({ name, run: { type: 'command' as const, commands: ['echo hi'] }, ...extra });
function record(name: string, revision = 1, version = 1, extra: Record<string, unknown> = {}): { record: JobDefinitionRecord; version: JobDefinitionVersionRecord } {
    const def = definition(name, extra);
    const now = `2026-12-24T10:00:0${version}.000Z`;
    return {
        record: { name, definition: def, revision, version, createdAt: '2026-12-24T10:00:00.000Z', createdBy: 'ann', updatedAt: now, updatedBy: 'ann' },
        version: { name, version, definition: def, savedAt: now, savedBy: 'ann', note: version === 1 ? null : `v${version}` },
    };
}

interface Harness {
    store: ICliJobDefinitionStore;
    /** A new store over the same data (a restart). */
    reopen?: () => Promise<ICliJobDefinitionStore>;
}

function suite(kind: string, make: () => Promise<Harness>) {
    describe(`store: ${kind}`, () => {
        it('insert, get, list by name, a duplicate name is refused', async () => {
            const { store } = await make();
            await store.ready();
            const a = record('b-job');
            const b = record('a-job');
            expect(await store.insert(a.record, a.version)).toBe(true);
            expect(await store.insert(b.record, b.version)).toBe(true);
            expect(await store.insert(a.record, a.version)).toBe(false);
            expect((await store.get('a-job'))?.definition).toEqual(definition('a-job'));
            expect(await store.get('nope')).toBeUndefined();
            expect((await store.list()).map((r) => r.name)).toEqual(['a-job', 'b-job']);
        });

        it('update checks the revision, keeps createdAt, adds a version; a stale revision changes nothing', async () => {
            const { store } = await make();
            const first = record('j');
            await store.insert(first.record, first.version);
            const second = record('j', 2, 2, { title: 'Two' });
            expect(await store.update({ ...second.record, createdAt: 'ignored', createdBy: 'ignored' }, 1, second.version)).toBe(true);
            const stale = record('j', 3, 3, { title: 'Three' });
            expect(await store.update(stale.record, 1, stale.version)).toBe(false);
            expect(await store.update(record('ghost', 2, 2).record, 1, record('ghost', 2, 2).version)).toBe(false);
            const now = (await store.get('j'))!;
            expect(now).toMatchObject({ revision: 2, version: 2, createdAt: '2026-12-24T10:00:00.000Z', createdBy: 'ann' });
            expect(now.definition).toMatchObject({ title: 'Two' });
            expect((await store.listVersions('j', { page: 1, size: 10, skip: 0 })).total).toBe(2);
        });

        it('versions: newest first, paged, with the definition on one', async () => {
            const { store } = await make();
            const v1 = record('j');
            await store.insert(v1.record, v1.version);
            for (let n = 2; n <= 5; n++) {
                const next = record('j', n, n, { title: `T${n}` });
                await store.update(next.record, n - 1, next.version);
            }
            const page = await store.listVersions('j', { page: 1, size: 2, skip: 0 });
            expect(page.total).toBe(5);
            expect(page.items.map((v) => v.version)).toEqual([5, 4]);
            expect(page.items[0]).toMatchObject({ savedBy: 'ann', note: 'v5' });
            expect((page.items[0] as { definition?: unknown }).definition).toBeUndefined();
            expect((await store.listVersions('j', { page: 3, size: 2, skip: 4 })).items.map((v) => v.version)).toEqual([1]);
            expect((await store.getVersion('j', 3))?.definition).toMatchObject({ title: 'T3' });
            expect(await store.getVersion('j', 9)).toBeUndefined();
        });

        it('remove deletes the definition and its versions', async () => {
            const { store } = await make();
            const a = record('j');
            await store.insert(a.record, a.version);
            await store.remove('j');
            expect(await store.get('j')).toBeUndefined();
            expect((await store.listVersions('j', { page: 1, size: 10, skip: 0 })).total).toBe(0);
            await store.remove('j');
            expect(await store.insert(a.record, a.version)).toBe(true);
        });

        it('documents survive: nested values, unicode, long text', async () => {
            const { store } = await make();
            const extra = { description: 'Ünïcode ✓ '.repeat(500), tags: ['a', 'b'], retry: { times: 2, delay: '1m', strategy: 'exponential' } };
            const a = record('j', 1, 1, extra);
            await store.insert(a.record, a.version);
            expect((await store.get('j'))?.definition).toEqual(definition('j', extra));
        });

        it('concurrent updates of one revision: one wins', async () => {
            const { store } = await make();
            const a = record('j');
            await store.insert(a.record, a.version);
            const x = record('j', 2, 2, { title: 'X' });
            const y = record('j', 2, 2, { title: 'Y' });
            const results = await Promise.all([store.update(x.record, 1, x.version), store.update(y.record, 1, y.version)]);
            expect(results.filter(Boolean)).toHaveLength(1);
            expect((await store.listVersions('j', { page: 1, size: 10, skip: 0 })).total).toBe(2);
        });
    });
}

suite('memory', async () => ({ store: new MemoryJobDefinitionStore() }));

suite('json file', async () => {
    const dir = tmp();
    return { store: new JsonJobDefinitionStore(dir) };
});

suite('sqlite', async () => {
    const db = new Database(':memory:');
    closers.push(() => db.close());
    return { store: new SqlJobDefinitionStore({ connection: sqliteConnection(db) }) };
});

const PG = process.env.JOBS_TEST_PG;
if (PG) {
    suite('postgresql', async () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Pool } = require('pg') as typeof import('pg');
        const { postgresConnection } = await import('@qodalis/cli-server-plugin-databases');
        const pool = new Pool({ connectionString: PG, max: 6 });
        const prefix = `T${Math.random().toString(36).slice(2, 8)}`;
        closers.push(() => void pool.query(`DROP TABLE IF EXISTS "${prefix}JobDefinitionVersions"`).then(() => pool.query(`DROP TABLE IF EXISTS "${prefix}JobDefinitions"`)).then(() => pool.query(`DROP TABLE IF EXISTS "${prefix}MigrationRuns"`)).then(() => pool.query(`DROP TABLE IF EXISTS "${prefix}Migrations"`)).finally(() => pool.end()));
        return { store: new SqlJobDefinitionStore({ connection: postgresConnection(pool as never), tablePrefix: prefix }) };
    });
}

describe('the JSON store file', () => {
    it('is written atomically (no temp file left), survives a restart, and a missing file is an empty store', async () => {
        const dir = tmp();
        const first = new JsonJobDefinitionStore(dir);
        await first.ready();
        expect(await first.list()).toEqual([]);
        const a = record('j');
        await first.insert(a.record, a.version);
        const b = record('j', 2, 2, { title: 'Two' });
        await first.update(b.record, 1, b.version);
        expect(readdirSync(join(dir, 'jobs'))).toEqual(['definitions.json']);
        const file = JSON.parse(readFileSync(join(dir, 'jobs', 'definitions.json'), 'utf8'));
        expect(file.definitions).toHaveLength(1);
        expect(file.versions).toHaveLength(2);
        const second = new JsonJobDefinitionStore(dir);
        await second.ready();
        expect((await second.get('j'))?.definition).toMatchObject({ title: 'Two' });
        expect((await second.listVersions('j', { page: 1, size: 10, skip: 0 })).total).toBe(2);
        expect(second.file).toBe(join(dir, 'jobs', 'definitions.json'));
    });

    it('a file that is not JSON fails ready with its path', async () => {
        const dir = tmp();
        mkdirSync(join(dir, 'jobs'));
        writeFileSync(join(dir, 'jobs', 'definitions.json'), '{ nope');
        const store = new JsonJobDefinitionStore(dir);
        await expect(store.ready()).rejects.toThrow(/definitions\.json is not valid JSON/);
        expect(existsSync(join(dir, 'jobs', 'definitions.json'))).toBe(true);
    });
});

describe('the SQL store', () => {
    it('creates its tables with the migration source qcli-jobs and survives a restart', async () => {
        const db = new Database(':memory:');
        closers.push(() => db.close());
        const first = new SqlJobDefinitionStore({ connection: sqliteConnection(db) });
        await first.ready();
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
        expect(tables).toEqual(expect.arrayContaining(['QcliJobDefinitions', 'QcliJobDefinitionVersions']));
        expect(first.migrationSource.name).toBe('qcli-jobs');
        const a = record('j');
        await first.insert(a.record, a.version);
        const second = new SqlJobDefinitionStore({ connection: sqliteConnection(db) });
        await second.ready();
        expect((await second.get('j'))?.name).toBe('j');
    });
});
