/**
 * Sections 14.2 to 14.4 of the contract: containers that belong to a stack (managed or not), what a Stack says about
 * editing (`editable`, `reason`, no private paths), the merged logs of a stack, the containers using a volume, and the
 * network connect and disconnect routes with their audit entries.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { DOCKER, startDocker, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { ENGINE_FIXTURES } from './docker/fake-engine';
import { pluginDataDir } from './docker/registry-scenarios';
import { unmanagedWarning } from '@qodalis/server-plugin-docker';

const harnesses: DockerHarness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(options: DockerHarnessOptions = {}) {
    const h = await startDocker({ ...options, settings: { allowPrivileged: true, ...options.settings } });
    harnesses.push(h);
    const api = (path: string) => `${DOCKER}${path}`;
    return {
        h,
        get: (path: string) => request(h.cli.app).get(api(path)),
        post: (path: string, body?: unknown) => request(h.cli.app).post(api(path)).send(body as object),
        put: (path: string, body?: unknown) => request(h.cli.app).put(api(path)).send(body as object),
        /** Edits a container through its spec and waits for the operation. */
        async edit(ref: string, change: (spec: any) => object) {
            const spec = (await request(h.cli.app).get(api(`/admin/containers/${ref}/spec`)).expect(200)).body.spec;
            const res = await request(h.cli.app).put(api(`/admin/containers/${ref}`)).send({ spec: change(spec) });
            expect(res.status, JSON.stringify(res.body)).toBe(202);
            return h.plugin.service.waitOperation(res.body.operation.id);
        },
    };
}

const audits = (h: DockerHarness, prefix: string) => h.audit.filter((e) => e.event.startsWith(prefix));

describe('14.2 containers that belong to a stack', () => {
    it('a managed stack: the spec says editable false, the reason, the stack and stackEditable; the edit stays 409', async () => {
        const { get, put } = await start();
        const res = (await get('/admin/containers/web/spec').expect(200)).body;
        expect(res).toMatchObject({ stack: 'shop', stackEditable: true, editable: false, reason: 'container web belongs to stack shop; edit the stack' });
        expect(res.warning).toBeUndefined();
        const edit = await put('/admin/containers/web', { spec: { image: 'nginx:1.27' } });
        expect([edit.status, edit.body.error]).toEqual([409, 'container web belongs to stack shop; edit the stack']);
    });

    it('stackEditable says whether the stack itself can be edited (compose missing, protected member), the container edit is still 409', async () => {
        const { h, get } = await start();
        h.settings.protect = ['db'];
        expect((await get('/admin/containers/web/spec').expect(200)).body).toMatchObject({ stackEditable: false, editable: false, reason: 'container web belongs to stack shop; edit the stack' });
        h.settings.protect = [];
        h.settings.composeCommand = '/nonexistent/docker compose';
        expect((await get('/admin/containers/web/spec').expect(200)).body.stackEditable).toBe(false);
    });

    it('a stack the plugin does not manage: editable with a warning; the edit works and a recreate keeps every com.docker.compose.* label', async () => {
        const { h, get, edit } = await start();
        const read = (await get('/admin/containers/scheduler/spec').expect(200)).body;
        expect(read).toMatchObject({ stack: 'jobs', stackEditable: false, editable: true, warning: unmanagedWarning('scheduler', 'jobs') });
        expect(read.warning).toBe('container scheduler belongs to stack jobs, whose compose file the Console does not manage: docker compose up of that stack will undo these changes');
        expect(read.reason).toBeUndefined();
        // the spec does not carry the compose labels (they are reserved), the recreate keeps them anyway
        expect(read.spec.labels ?? {}).toEqual({});
        const hashBefore = (await get('/containers/scheduler').expect(200)).body.container.labels['com.docker.compose.config-hash'];
        const op = await edit('scheduler', (s) => ({ ...s, env: [...(s.env ?? []), 'EXTRA=1'] }));
        expect(op.state).toBe('done');
        const created = h.engine.calls('POST', '/containers/create').at(-1)!;
        expect(created.body.Labels).toEqual({
            'com.docker.compose.project': 'jobs',
            'com.docker.compose.service': 'scheduler',
            'com.docker.compose.project.working_dir': '/srv/jobs',
            // the fixtures' /srv is the harness's compose root
            'com.docker.compose.project.config_files': `${h.composeRoot}/jobs/compose.yaml,${h.composeRoot}/jobs/compose.override.yaml`,
        });
        expect(created.body.Env).toContain('EXTRA=1');
        // the config hash was on the old container and is not kept: the next `docker compose up` recreates it from its file
        expect(Object.keys(created.body.Labels)).not.toContain('com.docker.compose.config-hash');
        expect(hashBefore).toMatch(/^[0-9a-f]{64}$/);
        expect((await get('/containers/scheduler').expect(200)).body.container.labels['com.docker.compose.config-hash']).toBeUndefined();
    });

    it('the labels of the spec are kept together with the compose ones, and the spec still cannot name a compose label', async () => {
        const { h, put, edit } = await start();
        await edit('scheduler', (s) => ({ ...s, labels: { 'team': 'ops' }, env: [...(s.env ?? []), 'EXTRA=1'] }));
        expect(h.engine.calls('POST', '/containers/create').at(-1)!.body.Labels).toMatchObject({ team: 'ops', 'com.docker.compose.project': 'jobs', 'com.docker.compose.service': 'scheduler' });
        const res = await put('/admin/containers/scheduler', { spec: { image: 'shop/jobs:2.3', labels: { 'com.docker.compose.project': 'other' } } });
        expect([res.status, res.body.error]).toEqual([400, 'labels com.docker.compose.* are reserved']);
    });

    it('an in-place edit of an unmanaged stack container does not recreate it', async () => {
        const { h, edit } = await start();
        const op = await edit('scheduler', (s) => ({ ...s, memoryBytes: 67108864 }));
        expect(op.message).toBe('updated in place');
        expect(h.engine.calls('POST', '/containers/create')).toEqual([]);
    });

    it('with no composeRoots every stack is unmanaged, so its containers can be edited (with the warning)', async () => {
        const { h, get } = await start({ settings: { composeRoots: [] } });
        expect((await get('/admin/containers/web/spec').expect(200)).body).toMatchObject({ editable: true, warning: unmanagedWarning('web', 'shop'), stackEditable: false });
        expect(h.settings.composeRoots).toEqual([]);
    });

    it('protected and hidden containers stay as before: a protected one of a managed or unmanaged stack is 409 protected, a hidden one 404', async () => {
        const { h, get, put } = await start({ settings: { protect: ['db', 'scheduler'], hide: ['worker'] } });
        expect((await get('/admin/containers/db/spec').expect(200)).body).toMatchObject({ editable: false, reason: 'container db is protected' });
        expect((await get('/admin/containers/scheduler/spec').expect(200)).body).toMatchObject({ editable: false, reason: 'container scheduler is protected' });
        expect((await get('/admin/containers/worker/spec')).status).toBe(404);
        const edit = await put('/admin/containers/scheduler', { spec: { image: 'shop/jobs:2.3' } });
        expect([edit.status, edit.body.error]).toEqual([409, 'container scheduler is protected']);
        expect(audits(h, 'docker.container.update').map((e) => e.properties.error)).toEqual(['container scheduler is protected']);
    });

    it('a container of no stack has no stack fields but stack: null', async () => {
        const { get } = await start();
        const res = (await get('/admin/containers/toolbox/spec').expect(200)).body;
        expect(res).toMatchObject({ stack: null, editable: true });
        expect(Object.keys(res)).not.toContain('stackEditable');
        expect(Object.keys(res)).not.toContain('warning');
    });
});

describe('14.3 stacks', () => {
    it('editable, or why not, in the order: compose, the file, a protected container, a hidden one', async () => {
        const { h, get } = await start();
        const reasons = async () => Object.fromEntries((await get('/stacks').expect(200)).body.stacks.map((s: any) => [s.name, s.reason ?? s.editable]));
        expect(await reasons()).toEqual({
            analytics: true,
            jobs: `the compose file of stack jobs is outside the compose folders (composeRoots): ${h.composeRoot}/jobs/compose.yaml`,
            shop: true,
        });
        h.settings.protect = ['db'];
        h.settings.hide = ['cache'];
        expect((await reasons()).shop).toBe('stack shop has a protected container');
        h.settings.protect = [];
        expect((await reasons()).shop).toBe('stack shop has containers this plugin may not change');
        // a missing file comes before a protected container, a missing compose before everything
        h.settings.protect = ['scheduler'];
        h.settings.hide = [];
        expect((await reasons()).jobs).toContain('is outside the compose folders');
        h.settings.composeCommand = '/nonexistent/docker compose';
        expect(await reasons()).toEqual({ analytics: 'the docker compose CLI was not found on this server', jobs: 'the docker compose CLI was not found on this server', shop: 'the docker compose CLI was not found on this server' });
        h.settings.composeRoots = [];
        expect((await reasons()).shop).toBe('no composeRoots are set');
        h.settings.composeRoots = [h.composeRoot];
        h.settings.composeCommand = h.settings.composeCommand!.replace('/nonexistent/docker compose', 'x');
    });

    it('a stack without a label file and without a file in a root says it has no compose file; a host compose is not enabled for says so', async () => {
        const { h, get } = await start({ engine: { configFilesLabel: '' } });
        const jobs = (await get('/stacks/jobs').expect(200)).body.stack;
        expect([jobs.editable, jobs.reason]).toEqual([false, 'stack jobs has no compose file under composeRoots']);
        h.settings.composeHosts = [];
        expect((await get('/stacks/shop').expect(200)).body.stack).toMatchObject({ editable: false, reason: 'compose is not enabled for host local' });
    });

    it('GET /stacks/:name answers editable and reason too, also for a stack that is down', async () => {
        const { get } = await start();
        expect((await get('/stacks/shop').expect(200)).body.stack).toMatchObject({ editable: true });
        expect((await get('/stacks/analytics').expect(200)).body.stack).toMatchObject({ state: 'down', editable: true });
    });

    describe('a folder whose compose file runs as a project of another name is not a second, down stack', () => {
        const names = async (get: (path: string) => request.Test) => ((await get('/stacks').expect(200)).body.stacks as Array<{ name: string }>).map((s) => s.name);
        const gone = async (get: (path: string) => request.Test) => {
            expect(await names(get)).not.toContain('analytics');
            expect((await get('/stacks/analytics')).body).toEqual({ error: 'no such stack: analytics' });
            expect((await get('/stacks/analytics/logs')).status).toBe(404);
        };

        it('the label of a running project of another name that names the folder\'s file claims it: not listed, 404 on the stack and its logs', async () => {
            const { h, get } = await start();
            expect(await names(get)).toContain('analytics');
            h.engine.setConfigFilesLabel(` ,${h.composeRoot}/analytics/compose.yaml, `);
            expect(await names(get)).toContain('shop');
            await gone(get);
        });

        it('a label that names another file does not claim it: the folder stays down', async () => {
            const { h, get } = await start();
            h.engine.setConfigFilesLabel(`${h.composeRoot}/shop/docker-compose.yml`);
            expect(await names(get)).toContain('analytics');
            expect((await get('/stacks/analytics').expect(200)).body.stack).toMatchObject({ state: 'down' });
            expect((await get('/stacks/analytics/logs').expect(200)).body.lines).toEqual([]);
        });

        it('hidden containers claim the file too', async () => {
            const { h, get } = await start();
            h.engine.setConfigFilesLabel(`${h.composeRoot}/analytics/compose.yaml`);
            h.settings.hide = ['web', 'db', 'cache', 'scheduler'];
            await gone(get);
        });

        it('a path through a link that resolves to the file claims it', async () => {
            const { h, get } = await start();
            const dir = mkdtempSync(join(tmpdir(), 'qd-link-'));
            try {
                const link = join(dir, 'linked.yaml');
                symlinkSync(join(h.composeRoot, 'analytics', 'compose.yaml'), link);
                h.engine.setConfigFilesLabel(link);
                await gone(get);
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });
    });

    describe('the plugin\'s private files are never named', () => {
        const label = (h: DockerHarness, rest: string) => join(pluginDataDir(h), 'tmp', rest);

        it('a label that points into the private folder is reported as the stack\'s managed file', async () => {
            const { h, get } = await start();
            h.engine.setConfigFilesLabel(label(h, 'c-abc123/compose.json'));
            const shop = (await get('/stacks/shop').expect(200)).body;
            expect(shop.stack.configFiles).toEqual([`${h.composeRoot}/shop/docker-compose.yml`]);
            expect(shop.stack.composeFile).toBe(`${h.composeRoot}/shop/docker-compose.yml`);
            expect(shop.composeFile.path).toBe(`${h.composeRoot}/shop/docker-compose.yml`);
            expect(shop.stack.editable).toBe(true);
            const listed = (await get('/stacks').expect(200)).body.stacks.find((s: any) => s.name === 'shop');
            expect(listed.configFiles).toEqual([`${h.composeRoot}/shop/docker-compose.yml`]);
            // what the stack says (not the engine's own labels of its containers) never names the private folder
            expect(JSON.stringify([shop, listed])).not.toContain('c-abc123');
            // the containers' labels say the same (also in the container routes)
            const managed = `${h.composeRoot}/shop/docker-compose.yml`;
            expect(shop.containers.map((c: any) => c.labels['com.docker.compose.project.config_files'])).toEqual([managed, managed, managed]);
            const all = (await get('/containers').expect(200)).body.containers;
            expect(all.find((c: any) => c.name === 'web').labels['com.docker.compose.project.config_files']).toBe(managed);
            const detail = (await get('/containers/web').expect(200)).body.container;
            expect(detail.labels['com.docker.compose.project.config_files']).toBe(managed);
            expect(JSON.stringify(all)).not.toContain('c-abc123');
        });

        it('...or left out when the stack has no managed file', async () => {
            const { h, get } = await start();
            h.engine.setConfigFilesLabel(label(h, 'c-abc123/compose.json'));
            const jobs = (await get('/stacks/jobs').expect(200)).body;
            expect(jobs.stack.configFiles).toEqual([]);
            expect(jobs.stack.composeFile).toBeNull();
            expect(jobs.stack).toMatchObject({ editable: false, reason: 'stack jobs has no compose file under composeRoots' });
            expect(JSON.stringify(jobs)).not.toContain('compose.json');
            expect(jobs.containers.map((c: any) => 'com.docker.compose.project.config_files' in c.labels)).toEqual([false, false]);
            expect(Object.keys((await get('/containers/scheduler').expect(200)).body.container.labels)).not.toContain('com.docker.compose.project.config_files');
        });

        it('a list of several files shows each once, a private one replaced by the managed file', async () => {
            const { h, get } = await start();
            h.engine.setConfigFilesLabel(`${label(h, 'c-1/compose.json')},${h.composeRoot}/shop/docker-compose.yml`);
            expect((await get('/stacks/shop').expect(200)).body.stack.configFiles).toEqual([`${h.composeRoot}/shop/docker-compose.yml`]);
        });

        it('the system temporary folder\'s qd-docker-* (the private folder without a data folder) counts too; a folder that only starts with the same letters does not', async () => {
            const { h, get } = await start();
            h.engine.setConfigFilesLabel(join(tmpdir(), 'qd-docker-xyz', 'compose.json'));
            expect((await get('/stacks/shop').expect(200)).body.stack.configFiles).toEqual([`${h.composeRoot}/shop/docker-compose.yml`]);
            h.engine.setConfigFilesLabel(join(pluginDataDir(h), 'tmpfoo', 'compose.json'));
            const other = (await get('/stacks/shop').expect(200)).body.stack;
            expect(other.configFiles).toEqual([join(pluginDataDir(h), 'tmpfoo', 'compose.json')]);
        });
    });

    describe('GET /stacks/:name/logs', () => {
        type Line = { container: string; service: string; stream: string; time: string; text: string };
        /** The merged lines the fixtures give, worked out here from the fixture files: by time (nine fractional digits), then container name, then order. */
        const expected = (containers: Array<[string, string]>, tail = 100, since?: string): Line[] => {
            const pad = (t: string) => t.replace(/(\.\d*)?Z$/, (_m, f: string | undefined) => `.${(f ?? '').slice(1).padEnd(9, '0')}Z`);
            const lines: Array<Line & { c: number; i: number }> = [];
            [...containers].sort((a, b) => (a[0] < b[0] ? -1 : 1)).forEach(([name, service], c) => {
                const all = JSON.parse(readFileSync(join(ENGINE_FIXTURES, `logs-${name}.json`), 'utf8')) as Array<{ stream: string; time: string; text: string }>;
                const kept = all.filter((l) => since === undefined || Date.parse(l.time) >= Date.parse(since)).slice(-tail);
                kept.forEach((l, i) => lines.push({ container: name, service, stream: l.stream, time: l.time, text: l.text, c, i }));
            });
            lines.sort((a, b) => (pad(a.time) < pad(b.time) ? -1 : pad(a.time) > pad(b.time) ? 1 : a.c - b.c || a.i - b.i));
            return lines.map(({ c: _c, i: _i, ...line }) => line);
        };
        const SHOP: Array<[string, string]> = [['web', 'web'], ['db', 'db'], ['cache', 'cache']];
        const JOBS: Array<[string, string]> = [['scheduler', 'scheduler'], ['worker', 'worker']];

        it('the logs of the stack\'s containers merged by time, with container, service and stream', async () => {
            const { get } = await start();
            const res = (await get('/stacks/shop/logs').expect(200)).body;
            expect(res.host).toBe('local');
            expect(res.lines).toEqual(expected(SHOP));
            expect(res.lines.map((l: Line) => l.container)).toEqual(['cache', 'db', 'db', 'web', 'web', 'web', 'web']);
            expect(res.lines.find((l: Line) => l.stream === 'stderr')).toMatchObject({ container: 'web', service: 'web' });
        });

        it('equal times keep the container order; every stream is kept', async () => {
            const { get } = await start();
            const res = (await get('/stacks/jobs/logs').expect(200)).body;
            expect(res.lines).toEqual(expected(JOBS));
            expect(res.lines.slice(0, 2).map((l: Line) => l.container)).toEqual(['scheduler', 'worker']);
            expect(res.lines.filter((l: Line) => l.stream === 'stderr').map((l: Line) => l.container)).toEqual(['worker', 'scheduler']);
        });

        it('tail is each container\'s tail (default 100, 1-2000) and since passes on', async () => {
            const { h, get } = await start();
            expect((await get('/stacks/shop/logs?tail=1').expect(200)).body.lines).toEqual(expected(SHOP, 1));
            expect((await get('/stacks/shop/logs?since=2026-12-04T08:00:06Z').expect(200)).body.lines).toEqual(expected(SHOP, 100, '2026-12-04T08:00:06Z'));
            const logsCalls = h.engine.calls('GET', '/containers/').filter((r) => r.path.endsWith('/logs'));
            expect(logsCalls.slice(0, 3).map((r) => r.query.tail)).toEqual(['1', '1', '1']);
            expect(logsCalls.slice(3).every((r) => r.query.since === String(Date.parse('2026-12-04T08:00:06Z') / 1000))).toBe(true);
            for (const bad of ['0', '2001', 'x', '1.5']) {
                const res = await get(`/stacks/shop/logs?tail=${bad}`);
                expect([bad, res.status]).toEqual([bad, 400]);
            }
            expect((await get('/stacks/shop/logs?tail=2000')).status).toBe(200);
            expect((await get('/stacks/shop/logs?since=yesterday')).body.error).toBe('since must be an ISO 8601 time');
        });

        it('hidden containers are left out, protected ones are read; a down stack has no lines; an unknown stack and host are 404', async () => {
            const { h, get } = await start();
            h.settings.hide = ['cache'];
            h.settings.protect = ['web'];
            expect((await get('/stacks/shop/logs').expect(200)).body.lines).toEqual(expected([['web', 'web'], ['db', 'db']]));
            expect((await get('/stacks/analytics/logs').expect(200)).body).toEqual({ host: 'local', lines: [] });
            expect((await get('/stacks/nope/logs')).body).toEqual({ error: 'no such stack: nope' });
            expect((await get('/stacks/shop/logs?host=nope')).body).toEqual({ error: 'unknown Docker host: nope' });
            h.settings.hide = ['db', 'web', 'cache'];
            expect((await get('/stacks/shop/logs')).status).toBe(404);
        });

        it('a stack whose containers are all hidden does not exist even when its folder does', async () => {
            const { h, get } = await start();
            h.settings.hide = ['web', 'db', 'cache'];
            expect((await get('/stacks/shop/logs')).status).toBe(404);
        });
    });
});

describe('14.4 volumes and networks', () => {
    it('GET /volumes/:name lists the visible containers that mount the volume (id, name), sorted by name', async () => {
        const { h, get } = await start();
        const res = (await get('/volumes/shop_pgdata').expect(200)).body;
        expect(res.containers).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{64}$/), name: 'db' }]);
        expect(res.volume.inUse).toBe(true);
        expect((await get('/volumes/old_data').expect(200)).body.containers).toEqual([]);
        // a volume two containers use
        h.settings.hide = ['db'];
        const hidden = (await get('/volumes/shop_pgdata').expect(200)).body;
        expect(hidden.containers).toEqual([]);
        expect(hidden.volume.inUse).toBe(true);
        // the list has no containers field
        expect((await get('/volumes').expect(200)).body.volumes[0]).not.toHaveProperty('containers');
    });

    it('a container created with the volume is listed too (stopped or running), by name', async () => {
        const { h, get, post } = await start();
        const create = await post('/admin/containers', { spec: { name: 'aaa-reader', image: 'nginx:1.27', mounts: [{ type: 'volume', source: 'shop_cache', destination: '/d', readOnly: true }] }, start: false }).expect(202);
        await h.plugin.service.waitOperation(create.body.operation.id);
        expect((await get('/volumes/shop_cache').expect(200)).body.containers.map((c: any) => c.name)).toEqual(['aaa-reader', 'cache']);
    });

    describe('connect and disconnect', () => {
        const connectBody = (h: DockerHarness) => h.engine.calls('POST', '/networks/').map((r) => ({ path: r.path, body: r.body }));

        it('connect sends the container\'s full id and the aliases to the network\'s id; disconnect sends force', async () => {
            const { h, post, get } = await start();
            const toolbox = (await get('/containers/toolbox').expect(200)).body.container.id;
            const net = (await get('/networks/backnet').expect(200)).body.network.id;
            expect((await post('/admin/networks/backnet/connect', { container: 'toolbox', aliases: ['tb', 'box.internal'] })).body).toEqual({ ok: true });
            expect((await post('/admin/networks/backnet/disconnect', { container: 'toolbox' })).body).toEqual({ ok: true });
            expect((await post('/admin/networks/backnet/disconnect', { container: 'toolbox', force: true })).body).toEqual({ ok: true });
            expect(connectBody(h)).toEqual([
                { path: `/networks/${net}/connect`, body: { Container: toolbox, EndpointConfig: { Aliases: ['tb', 'box.internal'] } } },
                { path: `/networks/${net}/disconnect`, body: { Container: toolbox, Force: false } },
                { path: `/networks/${net}/disconnect`, body: { Container: toolbox, Force: true } },
            ]);
        });

        it('a connected container shows on the network and is gone after the disconnect (an engine refusal passes through)', async () => {
            const { h, post, get } = await start();
            const made = await post('/admin/containers', { spec: { name: 'tmp1', image: 'alpine:3.20' } }).expect(202);
            await h.plugin.service.waitOperation(made.body.operation.id);
            await post('/admin/networks/backnet/connect', { container: 'tmp1' }).expect(200);
            expect((await get('/networks/backnet').expect(200)).body.containers.map((c: any) => c.name)).toContain('tmp1');
            await post('/admin/networks/backnet/disconnect', { container: 'tmp1' }).expect(200);
            const again = await post('/admin/networks/backnet/disconnect', { container: 'tmp1' });
            expect(again.status).toBe(400);
            expect(again.body.error).toMatch(/^container [0-9a-f]{64} is not connected to network backnet$/);
        });

        it('the network by name or id; the container by name, id or id prefix (at least 3 characters); built-in networks other than bridge, protected and hidden containers are refused', async () => {
            const { h, post, get } = await start({ settings: { hide: ['internal-*'], protect: ['postgres*'] } });
            const id = (await get('/containers/toolbox').expect(200)).body.container.id as string;
            const net = (await get('/networks/backnet').expect(200)).body.network.id as string;
            await post(`/admin/networks/${net}/connect`, { container: id.slice(0, 8) }).expect(200);
            await post(`/admin/networks/${net.slice(0, 12)}/connect`, { container: id }).expect(200);
            await post('/admin/networks/bridge/connect', { container: 'toolbox' }).expect(200);
            for (const builtin of ['host', 'none']) {
                const res = await post(`/admin/networks/${builtin}/connect`, { container: 'toolbox' });
                expect([builtin, res.status, res.body.error]).toEqual([builtin, 409, `${builtin} is a built-in network`]);
            }
            expect((await post('/admin/networks/backnet/connect', { container: 'postgres-prod' })).body.error).toBe('container postgres-prod is protected');
            expect((await post('/admin/networks/backnet/connect', { container: 'internal-agent' })).status).toBe(404);
            expect((await post('/admin/networks/backnet/disconnect', { container: 'internal-agent' })).status).toBe(404);
            expect((await post('/admin/networks/backnet/connect', { container: 'aa11bb' })).body.error).toBe('more than one container matches aa11bb');
            expect(connectBody(h).length).toBe(3);
        });

        it('a network of a driver that reaches the physical network is refused for a connect unless allowPrivileged; a disconnect is free', async () => {
            const { h, post } = await start({ settings: { allowPrivileged: false } });
            expect((await post('/admin/networks/lan/connect', { container: 'toolbox' })).body.error).toBe('network lan: driver macvlan needs the allowPrivileged setting');
            expect((await post('/admin/networks/lan/disconnect', { container: 'scheduler' })).status).toBe(200);
            h.settings.allowPrivileged = true;
            expect((await post('/admin/networks/lan/connect', { container: 'toolbox' })).status).toBe(200);
        });

        it('input errors: container, aliases, force', async () => {
            const { post } = await start();
            const bad = async (path: string, body: unknown, text: string) => {
                const res = await post(path, body);
                expect([path, JSON.stringify(body), res.status, res.body.error]).toEqual([path, JSON.stringify(body), 400, text]);
            };
            await bad('/admin/networks/backnet/connect', {}, 'container must be a container name or id');
            await bad('/admin/networks/backnet/connect', { container: '  ' }, 'container must be a container name or id');
            await bad('/admin/networks/backnet/connect', { container: 5 }, 'container must be a container name or id');
            await bad('/admin/networks/backnet/connect', { container: 'toolbox', aliases: 'tb' }, 'aliases must be a list of up to 20 names (letters, digits, _ . -)');
            await bad('/admin/networks/backnet/connect', { container: 'toolbox', aliases: ['-x'] }, 'aliases must be a list of up to 20 names (letters, digits, _ . -)');
            await bad('/admin/networks/backnet/connect', { container: 'toolbox', aliases: [1] }, 'aliases must be a list of up to 20 names (letters, digits, _ . -)');
            await bad('/admin/networks/backnet/disconnect', { container: 'toolbox', force: 1 }, 'force must be true or false');
            expect((await post('/admin/networks/backnet/connect', { container: 'toolbox', aliases: Array.from({ length: 20 }, (_, i) => `a${i}`) })).status).toBe(200);
        });

        it('unknown network and unknown container are 404 with the engine\'s and the plugin\'s texts', async () => {
            const { post } = await start();
            expect((await post('/admin/networks/nope/connect', { container: 'toolbox' })).body).toEqual({ error: 'network nope not found' });
            expect((await post('/admin/networks/backnet/connect', { container: 'nope' })).body).toEqual({ error: 'no such container: nope' });
            expect((await post('/admin/networks/../connect', { container: 'toolbox' })).status).toBe(404);
        });

        it('read-only mode refuses both, and the entries are in the audit log with the error', async () => {
            const { h, post } = await start({ settings: { protect: ['postgres*'] } });
            await post('/admin/networks/backnet/connect', { container: 'toolbox', aliases: ['tb'] }).expect(200);
            await post('/admin/networks/backnet/disconnect', { container: 'toolbox', force: true }).expect(200);
            await post('/admin/networks/host/connect', { container: 'toolbox' }).expect(409);
            await post('/admin/networks/backnet/connect', { container: 'postgres-prod' }).expect(409);
            h.settings.readOnly = true;
            await post('/admin/networks/backnet/connect', { container: 'toolbox' }).expect(403);
            await post('/admin/networks/backnet/disconnect', { container: 'toolbox' }).expect(403);
            expect(audits(h, 'docker.network.').map((e) => [e.event, e.target, e.properties])).toEqual([
                ['docker.network.connect', 'docker:local/network/backnet', { host: 'local', network: 'backnet', container: 'toolbox', aliases: ['tb'] }],
                ['docker.network.disconnect', 'docker:local/network/backnet', { host: 'local', network: 'backnet', container: 'toolbox', force: true }],
                ['docker.network.connect', 'docker:local/network/host', { host: 'local', network: 'host', container: 'toolbox', error: 'host is a built-in network' }],
                ['docker.network.connect', 'docker:local/network/backnet', { host: 'local', network: 'backnet', container: 'postgres-prod', error: 'container postgres-prod is protected' }],
                ['docker.network.connect', 'docker:local/network/backnet', { host: 'local', error: 'the Docker plugin is read-only' }],
                ['docker.network.disconnect', 'docker:local/network/backnet', { host: 'local', error: 'the Docker plugin is read-only' }],
            ]);
        });

        it('the commands: docker networks connect and disconnect, with --alias and --force', async () => {
            const { h } = await start();
            const run = async (line: string) => {
                const words = line.split(' ').slice(1);
                const [sub, ...rest] = words;
                const positionals: string[] = [];
                const args: Record<string, unknown> = {};
                for (let i = 1; i < rest.length; i++) {
                    if (rest[i].startsWith('--')) {
                        const next = rest[i + 1];
                        if (next !== undefined && !next.startsWith('--')) args[rest[i].slice(2)] = rest[++i];
                        else args[rest[i].slice(2)] = true;
                    } else positionals.push(rest[i]);
                }
                const res = await request(h.cli.app).post('/api/v1/qd/execute').send({ command: 'docker', chainCommands: [sub, rest[0]], rawCommand: line, positionals, args, outputVersion: 2 });
                return res.body.outputs.map((o: any) => o.value).join('\n');
            };
            expect(await run('docker networks connect backnet toolbox --alias tb')).toBe('Connected toolbox to backnet');
            expect(h.engine.calls('POST', '/networks/').at(-1)!.body.EndpointConfig).toEqual({ Aliases: ['tb'] });
            expect(await run('docker networks disconnect backnet toolbox --force')).toBe('Disconnected toolbox from backnet');
            expect(h.engine.calls('POST', '/networks/').at(-1)!.body.Force).toBe(true);
        });
    });
});

describe('14.7 rules found in review', () => {
    const FILE = 'services:\n  web:\n    image: nginx:1.27\n';

    it('PUT and DELETE of a stack\'s compose file are refused like up: a protected container (409), hidden ones (409), recorded in the audit log', async () => {
        const { h, get, put } = await start();
        const del = (path: string) => request(h.cli.app).delete(`${DOCKER}${path}`);
        h.settings.protect = ['db'];
        let res = await put('/admin/stacks/shop/compose', { content: FILE });
        expect([res.status, res.body.error]).toEqual([409, 'container db is protected']);
        res = await del('/admin/stacks/shop/compose');
        expect([res.status, res.body.error]).toEqual([409, 'container db is protected']);
        h.settings.protect = [];
        h.settings.hide = ['cache'];
        res = await put('/admin/stacks/shop/compose', { content: FILE });
        expect([res.status, res.body.error]).toEqual([409, 'stack shop has containers this plugin may not change']);
        res = await del('/admin/stacks/shop/compose');
        expect([res.status, res.body.error]).toEqual([409, 'stack shop has containers this plugin may not change']);
        h.settings.hide = [];
        expect((await del('/admin/stacks/shop/compose')).body.error).toBe('stack shop still has containers');
        expect(audits(h, 'docker.stack.compose.').map((e) => [e.event, e.properties.error])).toEqual([
            ['docker.stack.compose.write', 'container db is protected'],
            ['docker.stack.compose.remove', 'container db is protected'],
            ['docker.stack.compose.write', 'stack shop has containers this plugin may not change'],
            ['docker.stack.compose.remove', 'stack shop has containers this plugin may not change'],
        ]);
        // the file is untouched
        expect((await get('/stacks/shop').expect(200)).body.composeFile.content).toContain('image: nginx:1.27');
        expect((await get('/stacks/shop').expect(200)).body.composeFile.content).toContain('pgdata');
    });

    describe('the server\'s data folder is never a stack folder', () => {
        const names = async (get: (p: string) => request.Test) => (await get('/stacks').expect(200)).body.stacks.map((s: any) => s.name);
        const folder = (h: DockerHarness, ...parts: string[]) => {
            mkdirSync(join(h.composeRoot, ...parts), { recursive: true });
            return join(h.composeRoot, ...parts);
        };

        it('a stack folder that holds a link to the data folder is ignored for discovery, up, write, down and delete, with one warning', async () => {
            const logs: string[] = [];
            const { h, get, post, put } = await start({ logs });
            const del = (path: string) => request(h.cli.app).delete(`${DOCKER}${path}`);
            writeFileSync(join(folder(h, 'holder'), 'compose.yaml'), FILE);
            symlinkSync(h.dataDir, join(h.composeRoot, 'holder', 'data'));
            expect(await names(get)).toEqual(['analytics', 'jobs', 'shop']);
            expect((await get('/stacks/holder')).body).toEqual({ error: 'no such stack: holder' });
            expect((await post('/admin/stacks/holder/up', {})).body.error).toBe('stack holder has no compose file under composeRoots');
            expect((await put('/admin/stacks/holder/compose', { content: FILE })).body.error).toBe('the folder of the compose file is not a plain folder under composeRoots');
            expect(readFileSync(join(h.composeRoot, 'holder', 'compose.yaml'), 'utf8')).toBe(FILE);
            expect((await del('/admin/stacks/holder/compose')).body.error).toBe('stack holder has no compose file under composeRoots');
            expect((await post('/admin/stacks/holder/down', {})).status).toBe(404);
            expect(logs.filter((l) => l.includes('ignoring the stack folder'))).toHaveLength(1);
            expect(logs.find((l) => l.includes('ignoring the stack folder'))).toContain(join(h.composeRoot, 'holder'));
        });

        it('the folder that is the plugin\'s own (found through a second path to the data folder: a root that is a link) or contains it is ignored; others are not', async () => {
            const { h, get } = await start();
            // a root that is a link to the server's data folder: its folder `plugin-data` contains the plugin's folder
            const link = join(h.composeRoot, 'via-link');
            symlinkSync(h.dataDir, link);
            writeFileSync(join(h.dataDir, 'plugin-data', 'compose.yaml'), FILE);
            h.settings.composeRoots = [link, h.composeRoot];
            const listed = await names(get);
            expect(listed).not.toContain('plugin-data');
            expect(listed).toEqual(expect.arrayContaining(['analytics', 'shop']));
            expect((await get('/stacks/plugin-data')).status).toBe(404);
        });

        it('the search goes 4 levels deep: a link at level 4 is found, one at level 5 is not', async () => {
            const { h, get } = await start();
            for (const [name, levels] of [['deep4', ['a', 'b', 'c']], ['deep5', ['a', 'b', 'c', 'd']]] as Array<[string, string[]]>) {
                const dir = folder(h, name, ...levels);
                writeFileSync(join(h.composeRoot, name, 'compose.yaml'), FILE);
                symlinkSync(h.dataDir, join(dir, 'link'));
            }
            const listed = await names(get);
            expect(listed).not.toContain('deep4');
            expect(listed).toContain('deep5');
        });

        it('at most 2000 entries are looked at', async () => {
            const { h, get } = await start();
            const dir = folder(h, 'wide');
            writeFileSync(join(dir, 'compose.yaml'), FILE);
            for (let i = 0; i < 2001; i++) writeFileSync(join(dir, `f${String(i).padStart(4, '0')}`), '');
            symlinkSync(h.dataDir, join(dir, 'zz-link'));
            expect(await names(get)).toContain('wide');
        });

        it('without data folders nothing is ignored', async () => {
            const { h, get } = await start({ noDataDir: true });
            writeFileSync(join(folder(h, 'holder'), 'compose.yaml'), FILE);
            symlinkSync(h.dataDir, join(h.composeRoot, 'holder', 'data'));
            expect(await names(get)).toContain('holder');
        });
    });
});
