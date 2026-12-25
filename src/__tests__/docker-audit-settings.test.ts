/**
 * The Docker plugin's audit entries (every change; event, target, details, properties; failures with
 * `properties.error`; nothing for reads or refusals; no command output), its settings (types, hosts, endpoints, read on
 * every call, needs configuration) and its entry point as the plugin loader runs it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { dockerPluginEntry, parseEndpoint, readDockerSettings, DockerService, dockerSettings } from '@qodalis/cli-server-plugin-docker';
import type { CliStoredConfigProvider } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { DOCKER, startDocker, until, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { FakeEngine } from './docker/fake-engine';

const harnesses: DockerHarness[] = [];
const disposables: Array<() => unknown> = [];
afterEach(async () => {
    while (disposables.length) await disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(options: DockerHarnessOptions = {}) {
    const h = await startDocker(options);
    harnesses.push(h);
    const send = (method: 'get' | 'post' | 'delete', path: string, body?: object) => {
        const req = request(h.cli.app)[method](`${DOCKER}${path}`);
        return body ? req.send(body) : req;
    };
    return { h, get: (p: string) => send('get', p), post: (p: string, b?: object) => send('post', p, b), del: (p: string) => send('delete', p) };
}

describe('docker audit', () => {
    it.each([
        ['POST', '/containers/web/restart', undefined, 'docker.container.restart', 'docker:local/container/web', 'restart container web', { container: 'web' }],
        ['POST', '/containers/web/stop', undefined, 'docker.container.stop', 'docker:local/container/web', 'stop container web', { container: 'web' }],
        ['POST', '/containers/worker/start', undefined, 'docker.container.start', 'docker:local/container/worker', 'start container worker', { container: 'worker' }],
        ['POST', '/containers/web/kill', undefined, 'docker.container.kill', 'docker:local/container/web', 'kill container web', { container: 'web' }],
        ['POST', '/containers/web/pause', undefined, 'docker.container.pause', 'docker:local/container/web', 'pause container web', { container: 'web' }],
        ['POST', '/containers/cache/unpause', undefined, 'docker.container.unpause', 'docker:local/container/cache', 'unpause container cache', { container: 'cache' }],
        ['DELETE', '/admin/containers/worker', undefined, 'docker.container.remove', 'docker:local/container/worker', 'remove container worker', { container: 'worker', force: false, volumes: false }],
        ['POST', '/admin/containers/prune', undefined, 'docker.containers.prune', 'docker:local/containers/stopped', 'prune stopped containers', { removed: 1, reclaimedBytes: 3145728 }],
        ['DELETE', '/admin/images/busybox:musl', undefined, 'docker.image.remove', 'docker:local/image/busybox:musl', 'remove image busybox:musl', { image: 'busybox:musl', force: false }],
        ['POST', '/admin/images/prune', { all: true }, 'docker.images.prune', 'docker:local/images/unused', 'prune every unused image', { all: true, removed: 1, reclaimedBytes: 310000000 }],
        ['POST', '/admin/volumes', { name: 'qd-v', driver: 'local' }, 'docker.volume.create', 'docker:local/volume/qd-v', 'create volume qd-v', { volume: 'qd-v', driver: 'local' }],
        ['DELETE', '/admin/volumes/old_data', undefined, 'docker.volume.remove', 'docker:local/volume/old_data', 'remove volume old_data', { volume: 'old_data', force: false }],
        ['POST', '/admin/volumes/prune', undefined, 'docker.volumes.prune', 'docker:local/volumes/unused', 'prune unused volumes', { removed: 2, reclaimedBytes: 5242880 }],
        ['POST', '/admin/networks', { name: 'qd-n', internal: true }, 'docker.network.create', 'docker:local/network/qd-n', 'create network qd-n', { network: 'qd-n', driver: 'bridge', internal: true }],
        ['DELETE', '/admin/networks/backnet', undefined, 'docker.network.remove', 'docker:local/network/backnet', 'remove network backnet', { network: 'backnet' }],
        ['POST', '/admin/networks/prune', undefined, 'docker.networks.prune', 'docker:local/networks/unused', 'prune unused networks', { removed: 1 }],
        ['POST', '/stacks/jobs/restart', undefined, 'docker.stack.restart', 'docker:local/stack/jobs', 'restart stack jobs', { stack: 'jobs', containers: 2, failed: 0 }],
        ['POST', '/admin/stacks/jobs/down', undefined, 'docker.stack.down', 'docker:local/stack/jobs', 'take down stack jobs', { stack: 'jobs', containers: 2, removedContainers: 2, removedNetworks: 1, errors: 0 }],
        ['POST', '/exec/web', { command: ['echo', 'hi'], user: 'root' }, 'docker.exec.run', 'docker:local/container/web', 'run in web: echo hi', { container: 'web', command: ['echo', 'hi'], user: 'root', exitCode: 0 }],
    ] as const)('%s %s writes %s', async (method, path, body, event, target, details, properties) => {
        const { h, post, del } = await start();
        const send = method === 'DELETE' ? del(path) : post(path, body as object | undefined);
        expect((await send).status).toBeLessThan(300);
        expect(h.audit).toHaveLength(1);
        expect(h.audit[0]).toMatchObject({ timestamp: expect.any(Number), event, username: 'anonymous', actor: 'anonymous', target, details, properties: { host: 'local', ...properties } });
    });

    it('a pull is recorded when it ends (success, and failure with the error); a stack pull too', async () => {
        const { h, get, post } = await start();
        await post('/images/pull', { image: 'busybox:musl' });
        await until(() => h.audit.length === 1);
        expect(h.audit[0]).toMatchObject({ event: 'docker.image.pull', target: 'docker:local/image/busybox:musl', details: 'pull image busybox:musl', properties: { host: 'local', image: 'busybox:musl' } });
        await post('/images/pull', { image: 'broken/image' });
        await until(() => h.audit.length === 2);
        expect(h.audit[1]).toMatchObject({ event: 'docker.image.pull', target: 'docker:local/image/broken/image:latest', details: 'pull image broken/image:latest (failed: unexpected EOF)', properties: { error: 'unexpected EOF' } });
        await post('/stacks/jobs/pull');
        await until(() => h.audit.length === 3);
        expect(h.audit[2]).toMatchObject({ event: 'docker.stack.pull', target: 'docker:local/stack/jobs', properties: { stack: 'jobs', images: ['shop/jobs:2.3'] } });
        expect((await get('/operations')).body.operations).toHaveLength(3);
    });

    it('a failure is recorded with properties.error and the entry\'s details say it', async () => {
        const { h, post } = await start();
        expect((await post('/containers/worker/pause')).status).toBe(409);
        expect(h.audit).toHaveLength(1);
        expect(h.audit[0].event).toBe('docker.container.pause');
        expect(h.audit[0].properties).toMatchObject({ host: 'local', container: 'worker', error: expect.stringContaining('is not running') });
        expect(h.audit[0].details).toContain('(failed: ');
    });

    it('reads, hidden containers and validation errors write nothing; refusals by protection and read-only mode are recorded with the error; the output of an exec is never recorded', async () => {
        const { h, get, post } = await start({ settings: { protect: ['postgres*'], hide: ['internal-*'] } });
        await get('/containers');
        await get('/containers/web/logs');
        await post('/containers/internal-agent/stop');
        await post('/exec/web', { command: [] });
        await post('/admin/volumes', { name: '' });
        expect(h.audit).toHaveLength(0);
        expect((await post('/containers/postgres-prod/stop')).status).toBe(409);
        expect(h.audit).toHaveLength(1);
        expect(h.audit[0]).toMatchObject({ event: 'docker.container.stop', target: 'docker:local/container/postgres-prod', details: 'stop container postgres-prod (failed: container postgres-prod is protected)', properties: { host: 'local', container: 'postgres-prod', error: 'container postgres-prod is protected' } });
        h.settings.readOnly = true;
        expect((await post('/containers/web/stop')).status).toBe(403);
        expect(h.audit).toHaveLength(2);
        expect(h.audit[1]).toMatchObject({ event: 'docker.container.stop', target: 'docker:local/container/web', properties: { container: 'web', error: 'the Docker plugin is read-only' } });
        h.audit.length = 0;
        h.settings.readOnly = false;
        await post('/exec/web', { command: ['echo', 'hi'] });
        expect(JSON.stringify(h.audit)).not.toContain('hello from the container');
    });

    it('no audit log, no entries and no failure; a failing sink never fails the action', async () => {
        const a = await start({ withAudit: false });
        expect((await a.post('/containers/web/restart')).status).toBe(200);
        const b = await start();
        b.h.plugin.service; // the service under test
        const throwing = new DockerService({ settings: () => b.h.settings, audit: async () => Promise.reject(new Error('disk full')) });
        expect((await throwing.containerAction(undefined, 'web', 'restart', {})).ok).toBe(true);
    });
});

describe('docker settings', () => {
    it('declares the twenty settings of the contract with their types and defaults', () => {
        expect(dockerSettings.map((s) => [s.key, s.type, s.default ?? null, s.required === true])).toEqual([
            ['endpoint', 'string', null, true], ['tlsCa', 'string', null, false], ['tlsCert', 'string', null, false], ['tlsKey', 'string', null, false], ['tlsVerify', 'boolean', true, false],
            ['hosts', 'json', {}, false], ['readOnly', 'boolean', false, false], ['hide', 'string[]', [], false], ['protect', 'string[]', [], false], ['composeRoots', 'string[]', [], false], ['allowUnprotected', 'boolean', false, false], ['bindMounts', 'string[]', [], false], ['allowPrivileged', 'boolean', false, false], ['composeCommand', 'string', 'docker compose', false], ['composeHosts', 'string[]', ['local'], false], ['composeEnv', 'string[]', [], false], ['composeTimeoutSeconds', 'number', 900, false], ['statsIntervalSeconds', 'number', 30, false], ['statsHistoryHours', 'number', 24, false], ['timeoutSeconds', 'number', 15, false],
        ]);
        expect(dockerSettings.find((s) => s.key === 'timeoutSeconds')!.validation).toEqual({ min: 1, max: 120 });
        expect(dockerSettings.find((s) => s.key === 'statsIntervalSeconds')!.validation).toEqual({ min: 0, max: 3600 });
        expect(dockerSettings.find((s) => s.key === 'statsHistoryHours')!.validation).toEqual({ min: 1, max: 168 });
    });

    it('reads the values: trimmed strings, a hosts object (or its JSON text), lists, a clamped timeout', () => {
        const values: Record<string, any> = { endpoint: ' unix:///var/run/docker.sock ', tlsVerify: false, hosts: '{"a":{"endpoint":"tcp://a:2375"}}', readOnly: true, hide: [' x* ', ''], protect: ['label:a'], timeoutSeconds: 500 };
        expect(readDockerSettings((k) => values[k])).toEqual({
            endpoint: 'unix:///var/run/docker.sock', tlsCa: undefined, tlsCert: undefined, tlsKey: undefined, tlsVerify: false, hosts: { a: { endpoint: 'tcp://a:2375' } }, readOnly: true, hide: ['x*'], protect: ['label:a'], composeRoots: [], allowUnprotected: false, composeCommand: 'docker compose', composeTimeoutSeconds: 900, composeHosts: ['local'], composeEnv: [], bindMounts: [], allowPrivileged: false, statsIntervalSeconds: 30, statsHistoryHours: 24, timeoutSeconds: 120,
        });
        // the stats settings: 0 is a value (off), clamped to their ranges, an empty or invalid value is the default
        expect(readDockerSettings((k) => ({ statsIntervalSeconds: 0, statsHistoryHours: 500 } as Record<string, any>)[k])).toMatchObject({ statsIntervalSeconds: 0, statsHistoryHours: 168 });
        expect(readDockerSettings((k) => ({ statsIntervalSeconds: 9999, statsHistoryHours: 0 } as Record<string, any>)[k])).toMatchObject({ statsIntervalSeconds: 3600, statsHistoryHours: 1 });
        expect(readDockerSettings((k) => ({ statsIntervalSeconds: '', statsHistoryHours: 'x' } as Record<string, any>)[k])).toMatchObject({ statsIntervalSeconds: 30, statsHistoryHours: 24 });
        expect(readDockerSettings(() => undefined)).toMatchObject({ endpoint: '', tlsVerify: true, hosts: {}, readOnly: false, hide: [], protect: [], timeoutSeconds: 15 });
        expect(readDockerSettings((k) => (k === 'hosts' ? '{nope' : undefined)).hosts).toEqual({});
    });

    it('parses endpoints: unix, tcp (TLS on port 2376 or with a certificate), https, a bare path; the display has no credentials', () => {
        expect(parseEndpoint({ endpoint: 'unix:///var/run/docker.sock' })).toEqual({ socketPath: '/var/run/docker.sock', protocol: 'http', display: 'unix:///var/run/docker.sock' });
        expect(parseEndpoint({ endpoint: '/var/run/docker.sock' }).socketPath).toBe('/var/run/docker.sock');
        expect(parseEndpoint({ endpoint: 'tcp://docker.internal:2375' })).toMatchObject({ host: 'docker.internal', port: 2375, protocol: 'http', display: 'tcp://docker.internal:2375' });
        expect(parseEndpoint({ endpoint: 'tcp://docker.internal:2376' }).protocol).toBe('https');
        expect(parseEndpoint({ endpoint: 'tcp://docker.internal:2375', tlsCert: '/c.pem' }).protocol).toBe('https');
        expect(parseEndpoint({ endpoint: 'https://u:p@docker.internal' })).toMatchObject({ port: 2376, protocol: 'https', display: 'https://docker.internal:2376' });
        expect(parseEndpoint({ endpoint: 'tcp://[::1]:2375' }).display).toBe('tcp://[::1]:2375');
        for (const bad of ['', 'unix://relative', 'ftp://x', 'nope', 'tcp://']) expect(() => parseEndpoint({ endpoint: bad }), bad).toThrow();
    });

    it('is read on every call: hide, protect, readOnly and the timeout apply without a restart; an invalid host is dropped and logged once', async () => {
        const logs: string[] = [];
        const h = await startDocker();
        harnesses.push(h);
        const service = new DockerService({ settings: () => h.settings, logger: { warn: (m) => void logs.push(m) } });
        expect((await service.listContainers()).containers).toHaveLength(8);
        h.settings.hide = ['web'];
        expect((await service.listContainers()).containers).toHaveLength(7);
        h.settings.protect = ['db'];
        await expect(service.containerAction(undefined, 'db', 'stop')).rejects.toMatchObject({ status: 409 });
        h.settings.readOnly = true;
        await expect(service.containerAction(undefined, 'cache', 'unpause')).rejects.toMatchObject({ status: 403 });
        h.settings.hosts = { 'Bad Name': { endpoint: 'tcp://a:1' }, local: { endpoint: 'tcp://b:1' }, nourl: { endpoint: 'ftp://x' } as any };
        await service.hosts();
        await service.hosts();
        expect(logs).toEqual([
            'docker: ignoring the host "Bad Name": invalid or reserved name',
            'docker: ignoring the host "local": invalid or reserved name',
            'docker: ignoring the host "nourl": unsupported endpoint scheme: ftp',
        ]);
    });
});

describe('docker plugin entry', () => {
    const servers: CliServerResult[] = [];
    const dirs: string[] = [];
    const dataDir = () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-docker-'));
        dirs.push(dir);
        return dir;
    };
    afterEach(() => {
        for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
        for (const s of servers.splice(0)) {
            s.eventSocketManager.dispose();
            s.logSocketManager.dispose();
        }
    });

    it('without an endpoint it needs configuration: nothing is registered, its settings are there', async () => {
        const cli = createCliServer({ dataDir: dataDir(), configure: (b) => void b.addPlugin(dockerPluginEntry, {}) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        expect(cli.serverPlugins.states()[0]).toMatchObject({ name: 'docker', status: 'needs-configuration', missing: ['settings.endpoint'], settings: 'docker' });
        expect(cli.registry.findProcessor('docker')).toBeUndefined();
        expect((await request(cli.app).get(`${DOCKER}/containers`)).status).toBe(404);
        const sections = await cli.builder.configProviders.find((p) => p.id === 'docker')!.getSections();
        expect(sections[0].entries.map((e: any) => e.key)).toEqual(dockerSettings.map((s) => s.key));
    });

    it('with an endpoint (a code option) it serves routes, commands, the permissions and the page; settings changes apply live', async () => {
        const engine = await new FakeEngine().listen();
        disposables.push(() => engine.close());
        const cli = createCliServer({ dataDir: dataDir(), configure: (b) => void b.addPlugin(dockerPluginEntry, { endpoint: engine.endpoint, allowUnprotected: true }) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        expect(cli.serverPlugins.states()[0]).toMatchObject({ name: 'docker', status: 'loaded', source: 'code', order: 50, settings: 'docker' });
        expect((await request(cli.app).get(`${DOCKER}/containers`).expect(200)).body.containers).toHaveLength(8);
        expect(cli.registry.findProcessor('docker')).toBeDefined();
        expect(cli.builder.permissions.find('docker:exec')).toBeDefined();
        const provider = cli.builder.configProviders.find((p) => p.id === 'docker') as CliStoredConfigProvider;
        const result = await provider.update('settings', { readOnly: true, hide: ['internal-*'] }, undefined);
        expect(result).toBeDefined();
        expect((await request(cli.app).post(`${DOCKER}/containers/web/stop`)).body).toEqual({ error: 'the Docker plugin is read-only' });
        expect((await request(cli.app).get(`${DOCKER}/containers`)).body.containers).toHaveLength(7);
    });

    it('records audit entries through the server\'s audit sink (context.audit)', async () => {
        const engine = await new FakeEngine().listen();
        disposables.push(() => engine.close());
        const entries: any[] = [];
        const cli = createCliServer({
            dataDir: dataDir(),
            configure: (b) => {
                b.setConfigAuditStore({ log: async (e) => void entries.push(e), getEntries: async () => entries, clear: async () => undefined });
                b.addPlugin(dockerPluginEntry, { endpoint: engine.endpoint, allowUnprotected: true });
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();
        const res = await request(cli.app).post(`${DOCKER}/containers/web/restart`);
        expect([res.status, res.body]).toEqual([200, expect.anything()]);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ event: 'docker.container.restart', username: 'anonymous', target: 'docker:local/container/web' });
        expect(typeof entries[0].timestamp).toBe('number');
    });
});
