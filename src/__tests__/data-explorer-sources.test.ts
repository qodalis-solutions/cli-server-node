/** The live data explorer registry and the manager of stored sources (design 3.1 to 3.3): created, changed and deleted at run time, error states, policy, usage. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DataExplorerSourceRecord, DataExplorerSourceType, IDataExplorerProvider } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { DataExplorerSourceManager } from '../../plugins/data-explorer/sources/manager';

const DE = '/api/qcli/data-explorer';
const PASSWORD = 'p@ss:w/rd?#%-secret';

let dir: string;
const servers: CliServerResult[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) {
        s.builder.connections?.stop();
        s.builder.secrets?.stop();
    }
    fs.rmSync(dir, { recursive: true, force: true });
});

interface Calls {
    created: string[];
    disposed: string[];
    release?: () => void;
    started: number;
}

function fakeType(calls: Calls, over: Partial<DataExplorerSourceType> = {}): DataExplorerSourceType {
    return {
        type: 'fake',
        title: 'Fake',
        connectionTypes: ['sqlite'],
        language: 'sql' as never,
        defaultOutputFormat: 'table' as never,
        create(connection, source): IDataExplorerProvider {
            calls.created.push(`${source.name}@${connection.settings.file}`);
            return {
                async executeAsync(context) {
                    calls.started++;
                    if (context.query.includes('hang')) {
                        await new Promise<void>((resolve, reject) => {
                            calls.release = resolve;
                            context.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
                        });
                    }
                    return { success: true, source: context.options.name, language: 'sql' as never, defaultOutputFormat: 'table' as never, executionTime: 0, columns: ['n'], rows: [[1]], rowCount: 1, truncated: false, error: null };
                },
                async getSchemaAsync() {
                    return { source: source.name, tables: [] } as never;
                },
                async disposeAsync() {
                    calls.disposed.push(source.name);
                },
            };
        },
        ...over,
    };
}

async function rig(options: { types?: (calls: Calls) => DataExplorerSourceType[]; policy?: boolean; codeSource?: boolean; stored?: DataExplorerSourceRecord[] } = {}) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-de-sources-'));
    const calls: Calls = { created: [], disposed: [], started: 0 };
    if (options.stored) {
        fs.mkdirSync(path.join(dir, 'data-explorer'));
        fs.writeFileSync(path.join(dir, 'data-explorer', 'sources.json'), JSON.stringify({ items: options.stored }));
    }
    const cli = createCliServer({
        dataDir: dir,
        allowAnonymousAdmin: true,
        configure: (b) => {
            for (const t of (options.types ?? ((c) => [fakeType(c)]))(calls)) b.addDataExplorerSourceType(t);
            if (options.codeSource) {
                b.addDataExplorerProvider(fakeType(calls).create({ name: 'x', type: 'sqlite', kind: 'sql', settings: { file: 'code.db' } }, {} as never), { name: 'codesrc', description: 'In code', language: 'sql' as never, defaultOutputFormat: 'table' as never });
            }
        },
    });
    servers.push(cli);
    await cli.serverPlugins.ready();
    const manager = cli.builder.pluginServices.get<DataExplorerSourceManager>('data-explorer.sources')!;
    const connections = cli.builder.connections!;
    const db = (name: string, file = `${name}.db`) => connections.create({ name, type: 'sqlite', settings: { file: path.join(dir, file) } });
    return { cli, calls, manager, connections, db };
}

const run = (cli: CliServerResult, source: string, query = 'select 1') => request(cli.app).post(`${DE}/execute`).send({ source, query });

describe('the sources manager', () => {
    it('start opens every stored source and lists code sources with origin code', async () => {
        const r = await rig({ codeSource: true });
        await r.db('c1');
        await r.manager.create({ name: 'old', connection: 'c1' });
        expect(r.manager.list({}).items.map((s) => [s.name, s.origin, s.state])).toEqual(expect.arrayContaining([['old', 'stored', 'ready'], ['codesrc', 'code', 'ready']]));
        const sources = (await request(r.cli.app).get(`${DE}/sources`)).body as Array<{ name: string; type?: string; origin?: string }>;
        expect(sources.find((s) => s.name === 'codesrc')).toMatchObject({ origin: 'code' });
        expect(sources.find((s) => s.name === 'old')).toMatchObject({ origin: 'stored', type: 'fake' });
    });

    it('two stored sources on one connection are both served', async () => {
        const r = await rig();
        await r.db('shared');
        await r.manager.create({ name: 'a', connection: 'shared' });
        await r.manager.create({ name: 'b', connection: 'shared', readOnly: false });
        expect((await run(r.cli, 'a')).body.success).toBe(true);
        expect((await run(r.cli, 'b')).body.success).toBe(true);
        expect(r.calls.created.filter((c) => c.endsWith('shared.db'))).toHaveLength(2);
    });

    it('create is queryable at once, without a restart', async () => {
        const r = await rig();
        await r.db('c1');
        expect((await run(r.cli, 'late')).body).toMatchObject({ success: false, errorCode: 'unknown_source' });
        const made = await r.manager.create({ name: 'late', connection: 'c1' });
        expect(made).toMatchObject({ name: 'late', type: 'fake', origin: 'stored', state: 'ready', version: 1, readOnly: true, timeoutMs: 30000, maxRows: 1000 });
        const res = await run(r.cli, 'late');
        expect(res.body).toMatchObject({ success: true, rows: [[1]] });
    });

    it('update replaces the provider, disposes the old one and drops the schema cache of that name', async () => {
        const r = await rig();
        await r.db('c1');
        await r.db('c2');
        await r.manager.create({ name: 's', connection: 'c1' });
        const registry = r.cli.builder.dataExplorerBuilder!.registry;
        registry.schemaCache = { deleteByPrefix: async (p: string) => void dropped.push(p), getOrCreate: async (_k: string, f: () => unknown) => f() } as never;
        const dropped: string[] = [];
        const updated = await r.manager.update('s', { connection: 'c2', maxRows: 50 }, 1);
        expect(updated).toMatchObject({ connection: 'c2', maxRows: 50, version: 2, state: 'ready' });
        expect(r.calls.disposed).toEqual(['s']);
        expect(r.calls.created.at(-1)).toMatch(/s@.*c2\.db$/);
        expect(dropped.some((p) => p.startsWith('schema:s:'))).toBe(true);
        expect(registry.get('s')!.options.maxRows).toBe(50);
        await expect(r.manager.update('s', { maxRows: 5 }, 1)).rejects.toMatchObject({ code: 'version_conflict' });
    });

    it('delete removes it from GET /sources and cancels its running query', async () => {
        const r = await rig();
        await r.db('c1');
        await r.manager.create({ name: 'gone', connection: 'c1' });
        const pending = run(r.cli, 'gone', "select 'hang'").then((res) => res);
        for (let i = 0; i < 100 && r.calls.started === 0; i++) await new Promise((x) => setTimeout(x, 10));
        expect(r.calls.started).toBe(1);
        expect(await r.manager.delete('gone')).toBe(true);
        const res = await pending;
        expect(res.body.success).toBe(false);
        expect(String(res.body.error)).toMatch(/cancel/i);
        expect(((await request(r.cli.app).get(`${DE}/sources`)).body as Array<{ name: string }>).some((s) => s.name === 'gone')).toBe(false);
        expect(r.calls.disposed).toContain('gone');
        expect(await r.manager.delete('gone')).toBe(false);
    });

    it('a connection that changed reopens its sources; one that is deleted leaves them in error and the list intact', async () => {
        const r = await rig();
        await r.db('c1');
        await r.manager.create({ name: 's', connection: 'c1' });
        const before = r.calls.created.length;
        const rec = r.connections.get('c1')!;
        await r.connections.update('c1', { settings: { file: path.join(dir, 'other.db') } }, rec.version);
        expect(r.calls.created.length).toBe(before + 1);
        expect(r.calls.disposed).toEqual(['s']);
        await r.connections.delete('c1', { force: true });
        const state = r.manager.get('s')!;
        expect(state).toMatchObject({ state: 'error' });
        expect(state.message).toMatch(/c1/);
        expect((await run(r.cli, 's')).body).toMatchObject({ success: false, errorCode: 'unknown_source' });
        expect(r.manager.list({}).total).toBe(1);
        // fixed: the connection exists again
        await r.db('c1');
        await new Promise((x) => setTimeout(x, 20));
        expect(r.manager.get('s')!.state).toBe('ready');
    });

    it('a source whose type is not installed or whose provider fails to open is listed with state error and no secret in the message', async () => {
        const r = await rig({
            types: (c) => [
                fakeType(c, {
                    create: () => {
                        throw new Error(`cannot open postgres://app:${PASSWORD}@db.example.com/app`);
                    },
                }),
            ],
        });
        await r.db('c1');
        const made = await r.manager.create({ name: 'broken', connection: 'c1' });
        expect(made.state).toBe('error');
        expect(made.message).not.toContain(PASSWORD);
        expect(made.message).not.toContain('postgres://');
        expect((await run(r.cli, 'broken')).body).toMatchObject({ success: false, errorCode: 'unknown_source' });
        // a record stored for a type that is not installed is kept and listed
        await r.cli.builder.pluginServices.get<DataExplorerSourceManager>('data-explorer.sources')!.createStored({ name: 'orphan', connection: 'c1', settings: {} });
        expect(r.manager.get('orphan')).toBeDefined();
    });

    it('type is inferred when exactly one type fits and required when two fit', async () => {
        const r = await rig({ types: (c) => [fakeType(c), fakeType(c, { type: 'other', title: 'Other' })] });
        await r.db('c1');
        await expect(r.manager.create({ name: 'amb', connection: 'c1' })).rejects.toMatchObject({ code: 'invalid', fields: { type: expect.any(String) } });
        expect(await r.manager.create({ name: 'amb', connection: 'c1', type: 'other' })).toMatchObject({ type: 'other' });
        const one = await rig();
        await one.db('c1');
        expect(await one.manager.create({ name: 'x', connection: 'c1' })).toMatchObject({ type: 'fake' });
        await expect(one.manager.create({ name: 'y', connection: 'c1', type: 'nope' })).rejects.toMatchObject({ code: 'invalid' });
    });

    it('validates: unknown or missing connection, name pattern, a taken name (also by a code source), limits', async () => {
        const r = await rig({ codeSource: true });
        await r.db('c1');
        await expect(r.manager.create({ name: 'a', connection: 'ghost' })).rejects.toMatchObject({ code: 'invalid', fields: { connection: expect.any(String) } });
        await expect(r.manager.create({ name: 'a', connection: '' })).rejects.toMatchObject({ code: 'invalid', fields: { connection: expect.any(String) } });
        await expect(r.manager.create({ name: 'a', connection: 'default' })).rejects.toMatchObject({ code: 'invalid' });
        await expect(r.manager.create({ name: '-bad name', connection: 'c1' })).rejects.toMatchObject({ code: 'invalid', fields: { name: expect.any(String) } });
        await expect(r.manager.create({ name: 'a', connection: 'c1', maxRows: 0 })).rejects.toMatchObject({ code: 'invalid', fields: { maxRows: expect.any(String) } });
        await expect(r.manager.create({ name: 'a', connection: 'c1', masking: 'bogus' as never })).rejects.toMatchObject({ code: 'invalid', fields: { masking: expect.any(String) } });
        await expect(r.manager.create({ name: 'codesrc', connection: 'c1' })).rejects.toMatchObject({ code: 'exists' });
        await r.manager.create({ name: 'a', connection: 'c1' });
        await expect(r.manager.create({ name: 'a', connection: 'c1' })).rejects.toMatchObject({ code: 'exists' });
        await expect(r.manager.update('codesrc', { description: 'x' }, 1)).rejects.toMatchObject({ code: 'read_only_origin' });
        await expect(r.manager.delete('codesrc')).rejects.toMatchObject({ code: 'read_only_origin' });
        await expect(r.manager.update('ghost', { description: 'x' }, 1)).rejects.toMatchObject({ code: 'not_found' });
    });

    it('the policy (forceReadOnly, maxRows cap) applies to stored sources', async () => {
        const r = await rig();
        await r.db('c1');
        r.cli.builder.pluginServices.set('data-explorer.policy', { forceReadOnly: true, maxRows: 100 });
        const made = await r.manager.create({ name: 'p', connection: 'c1', readOnly: false, maxRows: 5000 });
        expect(made).toMatchObject({ readOnly: false, maxRows: 5000 });
        const entry = r.cli.builder.dataExplorerBuilder!.registry.get('p')!;
        expect(entry.options.readOnly).toBe(true);
        expect(entry.options.maxRows).toBe(100);
    });

    it('usage: the connection lists its sources in usedBy, and a delete without force names them', async () => {
        const r = await rig();
        await r.db('c1');
        await r.manager.create({ name: 'u1', connection: 'c1' });
        expect(r.connections.usedBy('c1')).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'source', source: 'u1' })]));
        await expect(r.connections.delete('c1')).rejects.toMatchObject({ code: 'in_use' });
    });

    it('test opens a provider and runs its check; a failing one answers ok false without a secret', async () => {
        const good = await rig({ types: (c) => [fakeType(c, { check: async () => undefined })] });
        await good.db('c1');
        expect(await good.manager.test({ connection: 'c1' })).toMatchObject({ ok: true, latencyMs: expect.any(Number) });
        const bad = await rig({
            types: (c) => [
                fakeType(c, {
                    connectionTypes: ['postgres'],
                    check: async () => {
                        throw new Error(`login failed for app with ${PASSWORD} at postgres://app:${encodeURIComponent(PASSWORD)}@db.example.com:5432/app`);
                    },
                }),
            ],
        });
        await bad.connections.create({ name: 'pg', type: 'postgres', settings: { host: 'db.example.com', database: 'app', username: 'app', password: PASSWORD } });
        const result = await bad.manager.test({ connection: 'pg' });
        expect(result.ok).toBe(false);
        expect(JSON.stringify(result)).not.toContain(PASSWORD);
        expect(JSON.stringify(result)).not.toContain(encodeURIComponent(PASSWORD));
        expect(result.message).toContain('login failed');
        expect(await bad.manager.test({ connection: 'ghost' })).toMatchObject({ ok: false });
    });

    it('records hold no credential: only the connection name', async () => {
        const r = await rig();
        await r.db('c1');
        await r.manager.create({ name: 'k', connection: 'c1' });
        const file = fs.readFileSync(path.join(dir, 'data-explorer', 'sources.json'), 'utf8');
        expect(file).toContain('"connection": "c1"');
        expect(file).not.toMatch(/password|connectionString|secret/i);
        expect(fs.statSync(path.join(dir, 'data-explorer', 'sources.json')).mode & 0o777).toBe(0o600);
    });
});

describe('stored sources across starts, plugins and stores', () => {
    it('a second start over the same folder opens the stored sources again', async () => {
        const first = await rig();
        await first.db('c1');
        await first.manager.create({ name: 'keep', connection: 'c1', maxRows: 77 });
        const folder = dir;
        first.manager.stop();
        first.cli.builder.connections?.stop();
        first.cli.builder.secrets?.stop();
        servers.splice(0);
        const calls: Calls = { created: [], disposed: [], started: 0 };
        const again = createCliServer({ dataDir: folder, allowAnonymousAdmin: true, configure: (b) => void b.addDataExplorerSourceType(fakeType(calls)) });
        servers.push(again);
        await again.serverPlugins.ready();
        await new Promise((x) => setTimeout(x, 30));
        const manager = again.builder.pluginServices.get<DataExplorerSourceManager>('data-explorer.sources')!;
        expect(manager.get('keep')).toMatchObject({ state: 'ready', maxRows: 77, version: 1 });
        expect(calls.created).toHaveLength(1);
        expect((await run(again, 'keep')).body.success).toBe(true);
    });

    it('stored sources are served although no source type is registered at first (error), and the routes are mounted for them', async () => {
        const first = await rig();
        await first.db('c1');
        await first.manager.create({ name: 'orphan', connection: 'c1' });
        const folder = dir;
        first.manager.stop();
        first.cli.builder.connections?.stop();
        first.cli.builder.secrets?.stop();
        servers.splice(0);
        const bare = createCliServer({ dataDir: folder, allowAnonymousAdmin: true });
        servers.push(bare);
        await bare.serverPlugins.ready();
        await new Promise((x) => setTimeout(x, 30));
        const list = await request(bare.app).get(`${DE}/admin/sources`);
        expect(list.status).toBe(200);
        expect(list.body.items[0]).toMatchObject({ name: 'orphan', state: 'error', message: expect.stringContaining('fake') });
    });

    it('a source a plugin adds from its own settings is listed with origin plugin and cannot be changed', async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-de-sources-'));
        const calls: Calls = { created: [], disposed: [], started: 0 };
        const cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addDataExplorerSourceType(fakeType(calls));
                b.addPlugin({
                    plugin: { id: 'old-provider', package: '@acme/old-provider' },
                    createPlugin: async (context: { builder: { addDataExplorerProvider(p: IDataExplorerProvider, o: unknown): unknown } }) => {
                        context.builder.addDataExplorerProvider(fakeType(calls).create({ name: 'x', type: 'sqlite', kind: 'sql', settings: { file: 'old.db' } }, { name: 'legacy' } as never), { name: 'legacy', description: 'Old', language: 'sql', defaultOutputFormat: 'table' });
                        return undefined;
                    },
                } as never);
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();
        const got = await request(cli.app).get(`${DE}/admin/sources/legacy`);
        expect(got.body).toMatchObject({ name: 'legacy', origin: 'plugin', state: 'ready' });
        const put = await request(cli.app).put(`${DE}/admin/sources/legacy`).send({ description: 'x', expectedVersion: 1 });
        expect(put.status).toBe(409);
        expect(put.body.code).toBe('read_only_origin');
        expect(((await request(cli.app).get(`${DE}/sources`)).body as Array<{ name: string; origin: string }>).find((s) => s.name === 'legacy')?.origin).toBe('plugin');
    });

    it('the settings-store backed store keeps records under item.<name> and refuses a stale version', async () => {
        const { InMemoryConfigStore } = await import('@qodalis/cli-server-abstractions');
        const { ConfigStoreDataExplorerSourceStore } = await import('../../plugins/data-explorer/sources/config-store');
        const store = new ConfigStoreDataExplorerSourceStore(new InMemoryConfigStore());
        const now = new Date().toISOString();
        const record: DataExplorerSourceRecord = { name: 'a', type: 'fake', connection: 'c', readOnly: true, timeoutMs: 1, maxRows: 1, origin: 'stored', version: 1, createdAt: now, updatedAt: now };
        await store.put(record, 0);
        expect((await store.list()).map((r) => r.name)).toEqual(['a']);
        await expect(store.put({ ...record, version: 2 }, 0)).rejects.toMatchObject({ code: 'version_conflict' });
        await store.put({ ...record, version: 2 }, 1);
        expect((await store.get('a'))?.version).toBe(2);
        expect(await store.delete('a')).toBe(true);
        expect(await store.delete('a')).toBe(false);
    });
});
