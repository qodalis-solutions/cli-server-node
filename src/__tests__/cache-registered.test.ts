/** Registered local caches (contract 35.4): listed under `stores` with kind `registered`, cleared by route and command, gone when the owner stops. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createCliServer } from '../create-cli-server';
import { V1, protect, runCommand } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0)) c();
});

async function rig() {
    const cli = createCliServer({});
    const audit: Array<Record<string, unknown>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const { plugin, tokens } = await protect(cli, { reader: ['cache:read', 'commands:execute'], manager: ['cache:read', 'cache:manage', 'commands:execute'] });
    closers.push(() => plugin.dispose());
    let graphs = ['SECRET-KEY-1', 'SECRET-KEY-2'];
    const view = cli.cache.namespaceFor('demo', '@acme/cli-server-plugin-demo');
    const off = view.registerLocal({ name: 'demo.graphs', title: 'Compiled graphs', stats: () => ({ entries: graphs.length, bytes: 100, hits: 3, misses: 1 }), clear: () => void (graphs = []) });
    view.registerLocal({ name: 'demo.readonly', title: 'Only stats', stats: () => ({ entries: 5 }) });
    return { cli, tokens, audit, off, graphs: () => graphs };
}

const registered = async (cli: Awaited<ReturnType<typeof rig>>['cli'], token: string) =>
    ((await request(cli.app).get(`${V1}/cache/stats`).set(bearer(token)).expect(200)).body.stores as Array<Record<string, unknown>>).filter((s) => s.kind === 'registered');

describe('registered local caches', () => {
    it('are listed under stores with kind registered, their plugin and numbers, never keys or values', async () => {
        const { cli, tokens } = await rig();
        const list = await registered(cli, tokens.reader);
        expect(list).toEqual([
            { id: 'demo.graphs', kind: 'registered', title: 'Compiled graphs', plugin: 'demo', shared: false, lists: false, entries: 2, bytes: 100, hits: 3, misses: 1, evictions: 0, canClear: true },
            { id: 'demo.readonly', kind: 'registered', title: 'Only stats', plugin: 'demo', shared: false, lists: false, entries: 5, bytes: 0, hits: 0, misses: 0, evictions: 0, canClear: false },
        ]);
        expect(JSON.stringify(list)).not.toContain('SECRET');
        // not selectable as a store of the keys route
        expect((await request(cli.app).get(`${V1}/cache/keys?store=demo.graphs`).set(bearer(tokens.reader))).status).toBe(400);
    });

    it('a name is <plugin>.<what> and unique', async () => {
        const { cli } = await rig();
        const view = cli.cache.namespaceFor('demo', '@acme/cli-server-plugin-demo');
        expect(() => view.registerLocal({ name: 'nodot', title: 't', stats: () => ({ entries: 0 }) })).toThrow(/<plugin>\.<what>/);
        expect(() => view.registerLocal({ name: 'demo.graphs', title: 't', stats: () => ({ entries: 0 }) })).toThrow(/already registered/);
    });

    it('a stats() that throws does not break the listing', async () => {
        const { cli, tokens } = await rig();
        cli.cache.namespaceFor('demo', '@acme/cli-server-plugin-demo').registerLocal({ name: 'demo.broken', title: 'Broken', stats: () => { throw new Error('boom'); } });
        const list = await registered(cli, tokens.reader);
        expect(list.map((s) => s.id)).toEqual(['demo.broken', 'demo.graphs', 'demo.readonly']);
        expect(list[0]).toMatchObject({ entries: 0, bytes: 0, unavailable: true });
        expect(list[1]).toMatchObject({ entries: 2 });
    });

    it('clear (cache:manage, audited, this copy only) empties the cache; one without clear is 400; an unknown name is 404', async () => {
        const { cli, tokens, audit, graphs } = await rig();
        const clear = (token: string, body: object) => request(cli.app).post(`${V1}/cache/clear`).set(bearer(token)).send(body);
        expect((await clear(tokens.reader, { registered: 'demo.graphs' })).status).toBe(403);
        expect(graphs()).toHaveLength(2);
        expect((await clear(tokens.manager, { registered: 'demo.readonly' })).body).toMatchObject({ code: 'invalid_request' });
        expect((await clear(tokens.manager, { registered: 'demo.nothing' })).status).toBe(404);
        expect((await clear(tokens.manager, { registered: 'demo.graphs', all: true })).status).toBe(400);
        expect((await clear(tokens.manager, { registered: 'demo.graphs' })).body).toEqual({ cleared: true, copy: cli.instanceId, deleted: 2 });
        expect(graphs()).toEqual([]);
        expect(audit.filter((a) => a.event === 'cache.clear').map((a) => a.details)).toEqual(['registered demo.graphs (this copy only): 2 cleared']);
    });

    it('the cache command lists them and clears one with --registered and --yes', async () => {
        const { cli, tokens, graphs } = await rig();
        const stats = await runCommand(cli, 'cache stats', tokens.reader);
        expect(stats.plain).toContain('demo.graphs');
        expect(stats.plain).toContain('Compiled graphs');
        expect((await runCommand(cli, 'cache clear --registered demo.graphs', tokens.manager)).exitCode).toBe(1);
        expect((await runCommand(cli, 'cache clear --registered demo.graphs --yes', tokens.reader)).exitCode).not.toBe(0);
        const done = await runCommand(cli, 'cache clear --registered demo.graphs --yes', tokens.manager);
        expect(done.exitCode).toBe(0);
        expect(graphs()).toEqual([]);
        expect((await runCommand(cli, 'cache clear --registered demo.nothing --yes', tokens.manager)).exitCode).toBe(1);
    });

    it('are unregistered by the returned function and when their owner stops', async () => {
        const { cli, tokens, off } = await rig();
        off();
        expect((await registered(cli, tokens.reader)).map((s) => s.id)).toEqual(['demo.readonly']);
        cli.cache.unregisterOwner('@acme/cli-server-plugin-demo');
        expect(await registered(cli, tokens.reader)).toEqual([]);
        // the name is free again
        cli.cache.namespaceFor('demo', '@acme/cli-server-plugin-demo').registerLocal({ name: 'demo.graphs', title: 'again', stats: () => ({ entries: 1 }) });
        expect((await registered(cli, tokens.reader)).map((s) => s.id)).toEqual(['demo.graphs']);
    });

    it('the plugin service and local views register too', async () => {
        const cli = createCliServer({});
        const service = cli.builder.pluginServices.get('cache') as { registerLocal(r: unknown): () => void } | undefined;
        const off = (service ?? cli.cache.local).registerLocal({ name: 'x.y', title: 'X', stats: () => ({ entries: 1 }) });
        expect((await cli.cache.storesStats()).map((s) => s.id)).toContain('x.y');
        off();
        expect((await cli.cache.storesStats()).map((s) => s.id)).not.toContain('x.y');
    });
});
