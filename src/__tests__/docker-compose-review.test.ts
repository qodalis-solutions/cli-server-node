/**
 * The compose review findings of the Docker plugin: the host as docker's global flags and the minimal environment of the
 * CLI (H1, H2), `composeHosts` (H2), stack folders that are real folders (M1), a project whose containers are all hidden (M2),
 * the compose log only for docker:admin (M3), usable roots (M4), `volumes` without a file (L1), the mode of a replaced file (L2),
 * the cap of a line that never ends (L3), shared version checks and one `up` at a time (L4), the real path given to the CLI (L6),
 * stopping the CLI processes with the plugin (L7) and `--host` before `exec` (E1).
 */
import { eventFields } from '@qodalis/cli-server-abstractions';
import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';

// The L4 tests run compose processes that wait for each other: under a loaded full run they need more than the default 5 s
vi.setConfig({ testTimeout: 30_000 });
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCompose } from '../../plugins/docker/compose';
import { DOCKER, startDocker, until, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { protect, runCommand, ROOT_PASS, V1 } from './command-test-helpers';
import { CliUsersBuilder } from '../../plugins/users/index';

// These tests send domain Host headers to servers without sign-in: they accept every host name (the host rule has its own tests in allowed-hosts.test.ts)
process.env.QCLI_ALLOWED_HOSTS = '*';


const harnesses: DockerHarness[] = [];
const disposables: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    while (disposables.length) await disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
    // a full run shares the CPUs with hundreds of test files: the default hook time of 10 s is short for stopping compose processes
}, 60_000);

async function start(options: DockerHarnessOptions = {}) {
    const h = await startDocker(options);
    harnesses.push(h);
    const api = (path: string) => `${DOCKER}${path}`;
    return {
        h,
        get: (path: string) => request(h.cli.app).get(api(path)),
        post: (path: string, body?: unknown) => request(h.cli.app).post(api(path)).send(body as object),
        put: (path: string, body?: unknown) => request(h.cli.app).put(api(path)).send(body as object),
        del: (path: string) => request(h.cli.app).delete(api(path)),
    };
}

const folder = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qd-rev-')));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const stackFile = (root: string, name: string, file = 'compose.yaml', content = 'services: {}\n') => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, file), content);
    return join(root, name, file);
};
/** The arguments of a call without the leading `--host <engine>` and the TLS flags the plugin adds. */
const own = (call: { args: string[] }): string[] => (call.args[0] === '--host' ? call.args.slice(2) : call.args);
const FAKE = join(__dirname, '..', '..', 'plugins', 'docker', 'fixtures', 'compose', 'fake-compose.sh');
const waitOp = async (get: (p: string) => request.Test, id: string) => {
    await until(async () => (await get(`/operations/${id}`)).body.operation.state !== 'running');
    return (await get(`/operations/${id}`)).body.operation;
};
/** Sets environment variables of the server for the rest of the test. */
const withEnv = (vars: Record<string, string>) => {
    const before: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(vars)) {
        before[k] = process.env[k];
        process.env[k] = v;
    }
    disposables.push(() => {
        for (const [k, v] of Object.entries(before)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
};
const upCalls = (h: DockerHarness) => h.composeCalls().filter((c) => c.args.includes('up'));

describe('H1: the host is always passed as docker global flags', () => {
    it('the default unix socket is a --host flag too; DOCKER_HOST, DOCKER_CONTEXT and COMPOSE_FILE of the server never reach the CLI', async () => {
        withEnv({ DOCKER_HOST: 'tcp://evil.example:2375', DOCKER_CONTEXT: 'evil', COMPOSE_FILE: '/etc/evil.yml', TEST_SECRET: 'leak' });
        const { h, post, get } = await start({ unix: true });
        await post('/admin/stacks/analytics/up', {}).expect(202);
        await waitOp(get, 'op-1');
        const call = upCalls(h)[0];
        expect(call.args.slice(0, 2)).toEqual(['--host', h.engine.endpoint]);
        expect(h.engine.endpoint.startsWith('unix://')).toBe(true);
        expect([call.env.DOCKER_HOST, call.env.DOCKER_CONTEXT, call.env.COMPOSE_FILE, call.env.TEST_SECRET]).toEqual(['', '', '', '']);
        // the version check goes to the same engine
        expect(h.composeCalls().find((c) => c.args.includes('version'))!.args.slice(0, 2)).toEqual(['--host', h.engine.endpoint]);
    });

    it('docker-compose (no global flags) gets DOCKER_HOST of the host, never the server\'s', async () => {
        withEnv({ DOCKER_HOST: 'tcp://evil.example:2375' });
        const root = folder();
        const script = join(root, 'docker-compose');
        writeFileSync(script, `#!/bin/sh\nexec ${FAKE} "$@"\n`);
        chmodSync(script, 0o755);
        const { h, post, get } = await start({ unix: true, settings: { composeRoots: [root], composeCommand: script } });
        stackFile(root, 'one');
        await post('/admin/stacks/one/up', {}).expect(202);
        await waitOp(get, 'op-1');
        const call = upCalls(h)[0];
        expect(call.args[0]).toBe('--project-name=one');
        expect(call.env.DOCKER_HOST).toBe(h.engine.endpoint);
    });
});

describe('H2: a minimal environment, composeHosts', () => {
    it('only PATH, HOME, USER, LANG, TMPDIR, the names of composeEnv and the three fixed variables; DOCKER_* and COMPOSE_* names in composeEnv are ignored', async () => {
        withEnv({ TEST_LISTED: 'yes', TEST_SECRET: 'no', COMPOSE_FILE: '/x.yml', DOCKER_CONTEXT: 'x' });
        const { h, post, get } = await start();
        h.settings.composeEnv = ['FAKE_COMPOSE_LOG', 'TEST_LISTED', 'COMPOSE_FILE', 'DOCKER_CONTEXT', 'docker_host', 'not a name'];
        await post('/admin/stacks/analytics/up', {}).expect(202);
        await waitOp(get, 'op-1');
        const env = upCalls(h)[0].env;
        expect(env).toMatchObject({ TEST_LISTED: 'yes', TEST_SECRET: '', COMPOSE_FILE: '', DOCKER_CONTEXT: '', NO_COLOR: '1', COMPOSE_INTERACTIVE_NO_CLI: '1', COMPOSE_MENU: 'false' });
        expect(env.PATH).toBe(process.env.PATH);
        expect(env.HOME).toBe(process.env.HOME ?? '');
    });

    it('composeHosts (default local): write, up, compose down and delete are 409 for another host and GET /compose says so; the Engine API way of down still works', async () => {
        const { h, get, post, put, del } = await start();
        h.settings.hosts = { other: { endpoint: h.engine.endpoint } };
        const error = { error: 'compose is not enabled for host other' };
        expect((await get('/compose?host=other')).body).toEqual({ available: false, roots: [h.composeRoot], error: 'compose is not enabled for host other', bindMounts: [], allowPrivileged: false });
        for (const res of [
            await put('/admin/stacks/newone/compose?host=other', { content: 'services: {}\n' }),
            await post('/admin/stacks/analytics/up?host=other', {}),
            await del('/admin/stacks/analytics/compose?host=other'),
        ]) {
            expect([res.status, res.body]).toEqual([409, error]);
        }
        expect(existsSync(join(h.composeRoot, 'newone'))).toBe(false);
        expect(h.composeCalls().filter((c) => !c.args.includes('version'))).toEqual([]);
        // jobs has no compose file: down through the Engine API, on any host
        const down = await post('/admin/stacks/jobs/down?host=other', {});
        expect(down.status).toBe(200);
        expect(down.body.removedContainers).toEqual(['scheduler', 'worker']);
        // listed: served
        h.settings.composeHosts = ['local', 'other'];
        expect((await get('/compose?host=other')).body.available).toBe(true);
        expect((await post('/admin/stacks/analytics/up?host=other', {})).status).toBe(202);
    });
});

describe('roots belong to the hosts of composeHosts (the Engine API way for the others)', () => {
    it('for a host not listed no root file is used and no down stack is listed; down works the Engine API way and never runs the CLI', async () => {
        const { h, get, post } = await start();
        h.settings.hosts = { other: { endpoint: h.engine.endpoint } };
        const local = (await get('/stacks').expect(200)).body.stacks;
        expect(local.find((s: any) => s.name === 'analytics')).toMatchObject({ state: 'down', composeFile: expect.any(String) });
        expect(local.find((s: any) => s.name === 'shop').composeFile).toBeTruthy();
        const other = (await get('/stacks?host=other').expect(200)).body.stacks;
        expect(other.find((s: any) => s.name === 'analytics')).toBeUndefined();
        expect(other.find((s: any) => s.name === 'shop').composeFile).toBeNull();
        const detail = (await get('/stacks/shop?host=other').expect(200)).body;
        expect([detail.stack.composeFile, detail.composeFile]).toEqual([null, null]);
        expect((await get('/stacks/analytics?host=other')).status).toBe(404);
        const down = await post('/admin/stacks/shop/down?host=other', {});
        expect(down.status).toBe(200);
        expect(down.body.removedContainers.length).toBeGreaterThan(0);
        expect(h.composeCalls().filter((c) => !c.args.includes('version'))).toEqual([]);
        expect((await post('/admin/stacks/shop/down?host=other', { volumes: true })).body).toEqual({ error: 'volumes needs a compose file' });
    });
});

describe('M1: a stack folder is a real folder directly under a root', () => {
    it('a link is no stack: not discovered, no up, no delete, no write', async () => {
        const root = folder();
        const elsewhere = folder();
        stackFile(elsewhere, 'real');
        stackFile(root, 'plain');
        symlinkSync(join(elsewhere, 'real'), join(root, 'linked')); // a link to a folder outside the root
        symlinkSync(join(root, 'plain'), join(root, 'alias')); // a link to a folder inside the root
        const { h, get, post, put, del } = await start({ settings: { composeRoots: [root, elsewhere] } });
        const names = (await get('/stacks').expect(200)).body.stacks.filter((s: any) => s.state === 'down').map((s: any) => s.name);
        expect(names).toContain('plain');
        expect(names).toContain('real'); // directly under the second root
        expect(names).not.toContain('linked');
        expect(names).not.toContain('alias');
        expect((await get('/stacks/linked')).status).toBe(404);
        expect((await get('/stacks/alias')).status).toBe(404);
        for (const name of ['linked', 'alias']) {
            const up = await post(`/admin/stacks/${name}/up`, {});
            expect([up.status, up.body], name).toEqual([400, { error: `stack ${name} has no compose file under composeRoots` }]);
            expect((await del(`/admin/stacks/${name}/compose`)).status, name).toBe(404);
            expect((await put(`/admin/stacks/${name}/compose`, { content: 'services: {}\n' })).status, name).toBe(400);
        }
        expect(existsSync(join(root, 'plain', 'compose.yaml'))).toBe(true);
        expect(readFileSync(join(elsewhere, 'real', 'compose.yaml'), 'utf8')).toBe('services: {}\n');
        expect(h.composeCalls().filter((c) => !c.args.includes('version'))).toEqual([]);
    });
});

describe('M2: a project with containers (hidden ones too) is never a down stack', () => {
    it('a folder whose project has only hidden containers is not listed, and GET /stacks/<name> is 404', async () => {
        const root = folder();
        stackFile(root, 'jobs'); // the fixtures' project `jobs`: scheduler and worker
        stackFile(root, 'fresh');
        const { get } = await start({ settings: { composeRoots: [root], hide: ['scheduler', 'worker'] } });
        const stacks = (await get('/stacks').expect(200)).body.stacks;
        expect(stacks.map((s: any) => s.name)).toContain('fresh');
        expect(stacks.map((s: any) => s.name)).not.toContain('jobs');
        expect((await get('/stacks/jobs')).status).toBe(404);
        expect((await get('/stacks/fresh')).body.stack.state).toBe('down');
        // visible again: it is the running stack, not a down one
        const visible = await start({ settings: { composeRoots: [root] } });
        expect((await visible.get('/stacks').expect(200)).body.stacks.find((s: any) => s.name === 'jobs').state).not.toBe('down');
    });
});

describe('M3: the compose log is for docker:admin only', () => {
    const readers = { admin: ['commands:execute', 'docker:read', 'docker:admin'], reader: ['commands:execute', 'docker:read'] };

    it('GET /operations and /operations/:id blank log and message for a reader; the admin sees them; the audit has the fixed text', async () => {
        const { h, post } = await start({ settings: { allowUnprotected: false } });
        const { plugin, tokens } = await protect(h.cli, readers);
        disposables.push(() => plugin.dispose());
        const as = (token: string) => ({ Authorization: `Bearer ${token}` });
        const up = await request(h.cli.app).post(`${DOCKER}/admin/stacks/analytics/up`).set(as(tokens.admin)).send({}).expect(202);
        const id = up.body.operation.id;
        await until(async () => (await request(h.cli.app).get(`${DOCKER}/operations/${id}`).set(as(tokens.admin))).body.operation.state !== 'running');
        const admin = (await request(h.cli.app).get(`${DOCKER}/operations/${id}`).set(as(tokens.admin))).body.operation;
        expect(admin.log.length).toBeGreaterThan(0);
        expect(admin.message).toBeTruthy();
        const reader = (await request(h.cli.app).get(`${DOCKER}/operations/${id}`).set(as(tokens.reader))).body.operation;
        expect([reader.state, reader.log, reader.message]).toEqual(['done', [], undefined]);
        const list = (await request(h.cli.app).get(`${DOCKER}/operations`).set(as(tokens.reader))).body.operations;
        expect(list.find((o: any) => o.id === id)).toMatchObject({ log: [] });
        expect(list.find((o: any) => o.id === id).message).toBeUndefined();
        const listAdmin = (await request(h.cli.app).get(`${DOCKER}/operations`).set(as(tokens.admin))).body.operations;
        expect(listAdmin.find((o: any) => o.id === id).log.length).toBeGreaterThan(0);
        void post;
    });

    it('the docker:operation event: the plugin blanks it for sockets without docker:admin (one message per socket, never two for an admin)', async () => {
        const { h } = await start({ settings: { allowUnprotected: false } });
        const { plugin, tokens } = await protect(h.cli, readers);
        disposables.push(() => plugin.dispose());
        const server = http.createServer(h.cli.app);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        h.cli.eventSocketManager.attach(server);
        disposables.push(async () => {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server.close(() => r()));
        });
        const port = (server.address() as AddressInfo).port;
        const ticket = async (token: string) => (await request(h.cli.app).post('/api/v1/qcli/sessions/ws-ticket').set('Authorization', `Bearer ${token}`).expect(201)).body.ticket;
        const connect = async (token: string) => {
            const messages: any[] = [];
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v1/qcli/events?ticket=${await ticket(token)}`);
            ws.on('message', (raw) => {
                const m = JSON.parse(raw.toString());
                if (m.type === 'docker:operation') messages.push(m);
            });
            await new Promise<void>((resolve, reject) => {
                ws.on('open', () => resolve());
                ws.on('error', reject);
            });
            disposables.push(() => ws.close());
            return messages;
        };
        const admin = await connect(tokens.admin);
        const reader = await connect(tokens.reader);
        await request(h.cli.app).post(`${DOCKER}/admin/stacks/analytics/up`).set('Authorization', `Bearer ${tokens.admin}`).send({}).expect(202);
        await until(() => admin!.some((m) => m.state === 'done') && reader.some((m) => m.state === 'done'));
        const finalAdmin = admin.filter((m) => m.state === 'done');
        expect(finalAdmin).toHaveLength(1);
        expect(finalAdmin[0].log.length).toBeGreaterThan(0);
        expect(admin.some((m) => m.message)).toBe(true);
        for (const m of reader) expect([m.log, m.message]).toEqual([[], undefined]);
        expect(reader.filter((m) => m.state === 'done')).toHaveLength(1);
    });

    it('docker stacks up keeps showing the log to an admin; a failed write or up is audited with the fixed text, never compose\'s message', async () => {
        const { h, put, post, get } = await start();
        const failed = await runCommand(h.cli, 'docker stacks up fail-x --file ' + stackFile(h.composeRoot, 'fail-x'), undefined, { outputVersion: 2 });
        expect(failed.exitCode).toBe(1);
        expect(JSON.stringify(failed.body.outputs)).toContain('Compose output');
        await put('/admin/stacks/broken/compose', { content: 'services:\n  web:\n    image: INVALID\n' }).expect(400);
        const write = h.audit.find((e) => e.event === 'docker.stack.compose.write')!;
        expect(write.properties).toMatchObject({ error: 'compose exited with code 1' });
        expect(JSON.stringify(h.audit)).not.toContain('INVALID');
        void post;
        void get;
    });
});

describe('M4: composeRoots that are usable', () => {
    it('a relative root is ignored; a new stack goes under the first root that exists, and no folder is made outside a root', async () => {
        const root = folder();
        const missing = join(folder(), 'missing');
        const { h, get, put } = await start({ settings: { composeRoots: ['relative/dir', missing, root] } });
        expect((await get('/compose')).body.roots).toEqual([missing, root]);
        const res = await put('/admin/stacks/newone/compose', { content: 'services: {}\n' });
        expect(res.status).toBe(200);
        expect(existsSync(join(root, 'newone', 'compose.yaml'))).toBe(true);
        expect(existsSync(missing)).toBe(false);
        expect(existsSync('relative')).toBe(false);
        void h;
    });

    it('only relative roots: no composeRoots are set', async () => {
        const { get, put } = await start({ settings: { composeRoots: ['relative/dir'] } });
        expect((await get('/compose')).body).toEqual({ available: false, roots: [], error: 'no composeRoots are set', bindMounts: [], allowPrivileged: false });
        const res = await put('/admin/stacks/newone/compose', { content: 'services: {}\n' });
        expect([res.status, res.body]).toEqual([409, { error: 'no composeRoots are set' }]);
    });

    it('roots that do not exist: a new stack is refused, and nothing is created', async () => {
        const missing = join(folder(), 'nope');
        const { put } = await start({ settings: { composeRoots: [missing] } });
        const res = await put('/admin/stacks/newone/compose', { content: 'services: {}\n' });
        expect(res.status).toBe(409);
        expect(existsSync(missing)).toBe(false);
    });
});

describe('L1: volumes needs a compose file', () => {
    it('REST and the command refuse volumes without a file, the command before the confirm', async () => {
        const { h, post } = await start();
        const res = await post('/admin/stacks/jobs/down', { volumes: true });
        expect([res.status, res.body]).toEqual([400, { error: 'volumes needs a compose file' }]);
        const cmd = await runCommand(h.cli, 'docker stacks down jobs --volumes', undefined, { outputVersion: 2 });
        expect([cmd.exitCode, cmd.body.outputs[0].value]).toEqual([1, 'Error: volumes needs a compose file']);
        expect(JSON.stringify(cmd.body.outputs)).not.toContain('Remove the containers');
        expect(h.composeCalls().filter((c) => !c.args.includes('version'))).toEqual([]);
    });
});

describe('L2: the mode of a replaced file', () => {
    it('keeps the mode of the file it replaces; a new file is 0644', async () => {
        const root = folder();
        const file = stackFile(root, 'kept', 'compose.yaml', 'old: 1\n');
        chmodSync(file, 0o600);
        const { put } = await start({ settings: { composeRoots: [root] } });
        await put('/admin/stacks/kept/compose', { content: 'services: {}\n' }).expect(200);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        await put('/admin/stacks/brandnew/compose', { content: 'services: {}\n' }).expect(200);
        expect(statSync(join(root, 'brandnew', 'compose.yaml')).mode & 0o777).toBe(0o644);
    });
});

describe('L3: a line that never ends', () => {
    it('is cut at 2000 characters and the rest is dropped (memory stays bounded)', async () => {
        const res = await runCompose({ argv: ['sh', '-c', 'head -c 3000000 /dev/zero | tr "\\0" x; echo; echo done'], cwd: tmpdir(), env: { PATH: process.env.PATH }, timeoutMs: 20000 });
        expect(res.exitCode).toBe(0);
        expect(res.lines).toHaveLength(2);
        expect(res.lines[0].length).toBeLessThanOrEqual(2001);
        expect(res.lines[1]).toBe('done');
        expect(res.text.length).toBeLessThan(5000);
    });
});

describe('L4: version check and processes', () => {
    it('concurrent GET /compose share one version check', async () => {
        const { h, get } = await start();
        const all = await Promise.all([1, 2, 3, 4, 5].map(() => get('/compose')));
        expect(all.map((r) => r.body.available)).toEqual([true, true, true, true, true]);
        expect(h.composeCalls().filter((c) => c.args.includes('version'))).toHaveLength(1);
    });

    it('while an up runs, down, write, delete and another up of the stack are 409 `stack <name> is already being updated`', async () => {
        const root = folder();
        stackFile(root, 'slow-a');
        const { h, post, put, del } = await start({ settings: { composeRoots: [root] } });
        disposables.push(() => h.plugin.dispose());
        await post('/admin/stacks/slow-a/up', {}).expect(202);
        await until(() => upCalls(h).length === 1);
        const busy = { error: 'stack slow-a is already being updated' };
        for (const res of [await post('/admin/stacks/slow-a/down', {}), await put('/admin/stacks/slow-a/compose', { content: 'services: {}\n' }), await del('/admin/stacks/slow-a/compose'), await post('/admin/stacks/slow-a/up', {})]) {
            expect([res.status, res.body]).toEqual([409, busy]);
        }
        h.plugin.dispose();
    });

    it('at most 5 compose processes run outside operations; the others wait', async () => {
        const root = folder();
        const log = join(root, 'concurrency.log');
        const script = join(root, 'cli');
        writeFileSync(script, `#!/bin/sh\ncase "$*" in *version*) echo v5.7.1; exit 0;; esac\ncase "$*" in *json*) echo '{"services":{}}'; exit 0;; esac\necho s >> ${log}\nsleep 0.5\necho e >> ${log}\nexit 0\n`);
        chmodSync(script, 0o755);
        const { put } = await start({ settings: { composeRoots: [root], composeCommand: script } });
        const results = await Promise.all(Array.from({ length: 8 }, (_, i) => put(`/admin/stacks/n${i}/compose`, { content: 'services: {}\n' })));
        expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
        let running = 0;
        let max = 0;
        for (const line of readFileSync(log, 'utf8').split('\n').filter(Boolean)) {
            running += line === 's' ? 1 : -1;
            max = Math.max(max, running);
        }
        expect(max).toBeGreaterThan(1);
        expect(max).toBeLessThanOrEqual(5);
    });
});

describe('L6: the CLI is given the real path', () => {
    it('a root that is a link: --file and the working folder are real paths', async () => {
        const real = folder();
        const link = join(folder(), 'link');
        symlinkSync(real, link);
        stackFile(real, 'app');
        const { h, post, get } = await start({ settings: { composeRoots: [link] } });
        await post('/admin/stacks/app/up', {}).expect(202);
        await waitOp(get, 'op-1');
        const call = upCalls(h)[0];
        expect(own(call)[2]).toBe(`--project-directory=${join(real, 'app')}`);
        expect(call.cwd).toBe(join(real, 'app'));
    });
});

describe('L7: the plugin stops its compose processes', () => {
    it('dispose kills a running up: the operation fails, nothing keeps running', async () => {
        const root = folder();
        stackFile(root, 'slow-b');
        const { h, post, get } = await start({ settings: { composeRoots: [root] } });
        const up = await post('/admin/stacks/slow-b/up', {}).expect(202);
        await until(() => upCalls(h).length === 1);
        const started = Date.now();
        h.plugin.dispose();
        const op = await waitOp(get, up.body.operation.id);
        expect(op.state).toBe('failed');
        expect(Date.now() - started).toBeLessThan(10000);
    });
});

describe('E1: a --host before exec', () => {
    it('docker --host <name> exec <container> ... takes the host from before exec when none follows the container', async () => {
        const { h } = await start();
        h.settings.hosts = { prod: { endpoint: h.engine.endpoint } };
        const missing = await runCommand(h.cli, 'docker --host nohost exec web', undefined, { outputVersion: 2 });
        expect(JSON.stringify(missing.body.outputs)).toContain('nohost');
        const known = await runCommand(h.cli, 'docker --host prod exec web', undefined, { outputVersion: 2 });
        expect(JSON.stringify(known.body.outputs)).toContain('This command opens an interactive session (web)');
        // a --host after exec still wins
        const after = await runCommand(h.cli, 'docker --host nohost exec --host prod web', undefined, { outputVersion: 2 });
        expect(JSON.stringify(after.body.outputs)).toContain('This command opens an interactive session (web)');
    });
});

describe('the temp file of config --quiet is not shown', () => {
    it('compose\'s message names compose.yaml, not the server\'s temp path (as given and real)', async () => {
        const real = folder();
        const link = join(folder(), 'link');
        symlinkSync(real, link);
        const script = join(real, 'cli');
        writeFileSync(script, `#!/bin/sh\ncase "$*" in *version*) echo v5.7.1; exit 0;; esac\nf="\${@#--file=}"\nfor a in "$@"; do case "$a" in --file=*) f="\${a#--file=}";; esac; done\necho "failed to parse $f: yaml: line 4: bad" >&2\necho "again $f" >&2\nexit 1\n`);
        chmodSync(script, 0o755);
        const { put } = await start({ settings: { composeRoots: [link], composeCommand: script } });
        const res = await put('/admin/stacks/bad/compose', { content: 'x: 1\n' });
        expect(res.status).toBe(400);
        // the 400 carries only compose's first line
        expect(res.body.error).toBe('failed to parse compose.yaml: yaml: line 4: bad');
        expect(res.body.error).not.toContain('.qcli-');
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Second review: the personalizer, the operations trim, one change per stack, TLS paths, the compose file's folder
// ---------------------------------------------------------------------------------------------------------------

/** A compose CLI that sleeps in `config` and in `down` (and touches `<marker>.<sub>` when it starts), for holding a change. */
const slowCli = (dir: string, seconds = 1) => {
    const script = join(dir, 'slow-cli');
    const marker = join(dir, 'started');
    writeFileSync(script, `#!/bin/sh\ncase "$*" in\n*version*) echo v5.7.1;;\n*json*) echo '{"services":{}}';;\n*config*) touch "${marker}.config"; sleep ${seconds};;\n*" down"*) touch "${marker}.down"; sleep ${seconds};;\n*" up "*) echo up;;\nesac\nexit 0\n`);
    chmodSync(script, 0o755);
    return { script, started: (sub: string) => existsSync(`${marker}.${sub}`) };
};

describe('the event personalizer fails closed and has one owner per type', () => {
    const open = async (h: DockerHarness) => {
        const server = http.createServer(h.cli.app);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        h.cli.eventSocketManager.attach(server);
        disposables.push(async () => {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server.close(() => r()));
        });
        const messages: any[] = [];
        const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/v1/qcli/events`);
        ws.on('message', (raw) => {
            const m = JSON.parse(raw.toString());
            if (String(m.type).startsWith('test:')) messages.push(m);
        });
        await new Promise<void>((resolve, reject) => {
            ws.on('open', () => resolve());
            ws.on('error', reject);
        });
        disposables.push(() => ws.close());
        return messages;
    };
    const emit = (h: DockerHarness, type: string) => {
        // a test type declared for every signed-in user, with the one field it sends
        h.cli.builder.pluginServices.get<{ add(source: string, e: unknown[]): void }>('events.catalog').add('test', [{ type, description: type, group: 'Test', audience: 'authenticated', schema: eventFields('secret') }]);
        h.cli.eventSocketManager.deliverEvent({ type, timestamp: new Date().toISOString(), data: { secret: 'log' }, audience: { authenticated: true }, id: 'x', source: 'test', hops: 0 });
    };

    it('a personalizer that throws: the socket gets nothing for that event (never the raw message); the next event goes on', async () => {
        const { h } = await start();
        const messages = await open(h);
        let throwing = true;
        h.cli.eventSocketManager.setPersonalizer('test:fail', (m) => {
            if (throwing) throw new Error('boom');
            return { ...m, secret: 'blank' };
        }, 'owner-a');
        emit(h, 'test:fail');
        throwing = false;
        emit(h, 'test:fail');
        await until(() => messages.length >= 1);
        await new Promise((r) => setTimeout(r, 50));
        expect(messages.map((m) => m.secret)).toEqual(['blank']);
    });

    it('a second owner for a type is refused (the first wins); the same owner may replace its own; only the owner removes it', async () => {
        const { h } = await start();
        const messages = await open(h);
        const manager = h.cli.eventSocketManager;
        manager.setPersonalizer('test:own', (m) => ({ ...m, secret: 'first' }), 'owner-a');
        manager.setPersonalizer('test:own', (m) => ({ ...m, secret: 'second' }), 'owner-b');
        emit(h, 'test:own');
        await until(() => messages.length === 1);
        expect(messages[0].secret).toBe('first');
        manager.setPersonalizer('test:own', (m) => ({ ...m, secret: 'again' }), 'owner-a');
        manager.setPersonalizer('test:own', undefined, 'owner-b'); // not the owner: nothing is removed
        emit(h, 'test:own');
        await until(() => messages.length === 2);
        expect(messages[1].secret).toBe('again');
        manager.setPersonalizer('test:own', undefined, 'owner-a');
        emit(h, 'test:own');
        await until(() => messages.length === 3);
        expect(messages[2].secret).toBe('log');
    });
});

describe('the operations trim keeps the running ones', () => {
    it('after more than 100 operations a still running up holds its stack and counts toward the cap of 5', async () => {
        const root = folder();
        stackFile(root, 'slow-hold');
        const { h, post, put, get } = await start({ settings: { composeRoots: [root] } });
        await post('/admin/stacks/slow-hold/up', {}).expect(202);
        await until(() => upCalls(h).length === 1);
        for (let i = 0; i < 105; i++) {
            const res = await post('/images/pull', { image: 'nginx' }).expect(202);
            await waitOp(get, res.body.operation.id);
        }
        const second = await put('/admin/stacks/slow-hold/compose', { content: 'services: {}\n' });
        expect([second.status, second.body]).toEqual([409, { error: 'stack slow-hold is already being updated' }]);
        const again = await post('/admin/stacks/slow-hold/up', {});
        expect([again.status, again.body]).toEqual([409, { error: 'stack slow-hold is already being updated' }]);
        // the list keeps the running one (the oldest) and the newest finished ones up to 50 in all, newest first
        const list = (await get('/operations').expect(200)).body.operations;
        expect(list).toHaveLength(50);
        expect(list.filter((o: any) => o.state === 'running').map((o: any) => o.title)).toEqual(['Deploy stack slow-hold']);
        expect(list.at(-1).title).toBe('Deploy stack slow-hold');
        expect(list.slice(0, -1).every((o: any) => o.state === 'done')).toBe(true);
    });
});

describe('one change per stack: up, down, write and delete reserve <host>/<stack> for the whole change', () => {
    const busy = { error: 'stack s is already being updated' };

    it('a write in progress (config --quiet running) refuses up, down, a second write and a delete with 409', async () => {
        const dir = folder();
        const root = folder();
        const cli = slowCli(dir, 1);
        stackFile(root, 's');
        const { post, put, del } = await start({ settings: { composeRoots: [root], composeCommand: cli.script } });
        const first = put('/admin/stacks/s/compose', { content: 'services: {}\n' }).then((r) => r);
        await until(() => cli.started('config'));
        for (const res of [await post('/admin/stacks/s/up', {}), await post('/admin/stacks/s/down', {}), await put('/admin/stacks/s/compose', { content: 'services: {}\n' }), await del('/admin/stacks/s/compose')]) {
            expect([res.status, res.body]).toEqual([409, busy]);
        }
        expect((await first).status).toBe(200);
        // released: the next change goes through
        expect((await post('/admin/stacks/s/up', {})).status).toBe(202);
    });

    it('a compose down in progress refuses up, write and delete with 409', async () => {
        const dir = folder();
        const root = folder();
        const cli = slowCli(dir, 1);
        stackFile(root, 's');
        const { post, put, del } = await start({ settings: { composeRoots: [root], composeCommand: cli.script } });
        const first = post('/admin/stacks/s/down', {}).then((r) => r);
        await until(() => cli.started('down'));
        for (const res of [await post('/admin/stacks/s/up', {}), await put('/admin/stacks/s/compose', { content: 'services: {}\n' }), await del('/admin/stacks/s/compose'), await post('/admin/stacks/s/down', {})]) {
            expect([res.status, res.body]).toEqual([409, busy]);
        }
        expect((await first).status).toBe(200);
    });

    it('a failed change releases the stack', async () => {
        const root = folder();
        const { post, put } = await start({ settings: { composeRoots: [root] } });
        expect((await put('/admin/stacks/bad/compose', { content: 'services:\n  web:\n    image: INVALID\n' })).status).toBe(400);
        expect((await put('/admin/stacks/bad/compose', { content: 'services: {}\n' })).status).toBe(200);
        expect((await post('/admin/stacks/nofile/up', {})).status).toBe(400);
        expect((await post('/admin/stacks/bad/up', {})).status).toBe(202);
    });
});

describe('TLS file paths are not shown or logged', () => {
    it('GET /compose error, the write 400 and Operation.log show <tls file> for the configured tlsCa, tlsCert and tlsKey', async () => {
        const dir = folder();
        const root = folder();
        const script = join(dir, 'tls-cli');
        writeFileSync(
            script,
            `#!/bin/sh\nca=""; cert=""; key=""; prev=""\nfor a in "$@"; do case "$prev" in --tlscacert) ca="$a";; --tlscert) cert="$a";; --tlskey) key="$a";; esac; prev="$a"; done\n` +
                `case "$*" in *version*) [ -n "$FAIL_VERSION" ] && { echo "could not read CA certificate \\"$ca\\"" >&2; exit 1; }; echo v5.7.1; exit 0;; esac\n` +
                `case "$*" in *json*) echo '{"services":{}}'; exit 0;; esac\n` +
                `echo "could not read CA certificate \\"$ca\\": open $cert: no such file; key $key" >&2\nexit 1\n`,
        );
        chmodSync(script, 0o755);
        stackFile(root, 'one');
        const paths = { tlsCa: '/etc/tls/ca.pem', tlsCert: '/etc/tls/cert.pem', tlsKey: '/etc/tls/key.pem' };
        withEnv({ FAIL_VERSION: '1' });
        const { h, get, put, post } = await start({ settings: { composeRoots: [root], composeCommand: script, composeHosts: ['local', 'tls', 'tls2'], composeEnv: ['FAIL_VERSION'] } });
        h.settings.hosts = { tls: { endpoint: 'tcp://127.0.0.1:2376', ...paths }, tls2: { endpoint: 'tcp://127.0.0.1:2376', ...paths } };
        const status = await get('/compose?host=tls').expect(200);
        expect(status.body.available).toBe(false);
        expect(status.body.error).toBe('could not read CA certificate "<tls file>"');
        // the write's 400 and the log of an up
        withEnv({ FAIL_VERSION: '' });
        h.settings.composeEnv = [];
        // the engine of a TLS host is not served by the fake: the lists the write and the up make come from a stub
        const service = h.plugin.service as any;
        service.rawContainers = async () => [];
        service.allRawContainers = async () => [];
        const write = await put('/admin/stacks/two/compose?host=tls2', { content: 'services: {}\n' });
        expect(write.status).toBe(400);
        for (const p of Object.values(paths)) expect(write.body.error).not.toContain(p);
        expect(write.body.error).toContain('<tls file>');
        const up = await post('/admin/stacks/one/up?host=tls2', {});
        expect(up.status).toBe(202);
        const op = await waitOp(get, up.body.operation.id);
        expect(JSON.stringify(op)).not.toContain('/etc/tls');
    });
});

describe('the compose file of a label and of up --file must sit in a real folder directly under a root', () => {
    it('a deeper or symlinked folder is not used: up --file is 400, and a label file is composeFile: null', async () => {
        const root = folder();
        stackFile(root, 'ok');
        const deep = stackFile(join(root, 'group'), 'deep');
        const elsewhere = folder();
        stackFile(elsewhere, 'real');
        symlinkSync(join(elsewhere, 'real'), join(root, 'linked'));
        const { h, post, get } = await start({ settings: { composeRoots: [root, elsewhere] } });
        const refusal = { error: 'file must be a compose file under composeRoots' };
        for (const file of [deep, join(root, 'linked', 'compose.yaml')]) {
            const res = await post('/admin/stacks/free/up', { file });
            expect([res.status, res.body], file).toEqual([400, refusal]);
        }
        expect(h.composeCalls().filter((c) => !c.args.includes('version'))).toEqual([]);
        // a plain folder directly under a root is accepted
        expect((await post('/admin/stacks/free/up', { file: join(root, 'ok', 'compose.yaml') })).status).toBe(202);
        void get;
    });

    it('the label of a running stack: a file one level too deep or in a symlinked folder gives composeFile: null; a direct one is shown', async () => {
        const root = folder();
        const deep = stackFile(join(root, 'group'), 'x'); // <root>/group/x/compose.yaml
        const direct = stackFile(root, 'other'); // <root>/other/compose.yaml
        const elsewhere = folder();
        stackFile(elsewhere, 'real');
        symlinkSync(join(elsewhere, 'real'), join(root, 'shoplink'));
        const link = join(root, 'shoplink', 'compose.yaml');
        const composeFileOf = async (label: string) => {
            const { get } = await start({ settings: { composeRoots: [root, elsewhere] }, engine: { configFilesLabel: label }, unix: true });
            return (await get('/stacks/shop').expect(200)).body.composeFile;
        };
        expect(await composeFileOf(deep)).toBeNull();
        expect(await composeFileOf(link)).toBeNull();
        expect((await composeFileOf(direct))?.path).toBe(direct);
    });
});

describe('composeEnv and the exec socket user', () => {
    it('DOCKER_ and COMPOSE_ names are excluded whatever their case', async () => {
        withEnv({ Docker_Config: '/x', compose_profiles: 'p', TEST_LISTED: 'yes' });
        const { h, post, get } = await start();
        h.settings.composeEnv = ['FAKE_COMPOSE_LOG', 'TEST_LISTED', 'Docker_Config', 'compose_profiles'];
        await post('/admin/stacks/analytics/up', {}).expect(202);
        await waitOp(get, 'op-1');
        const env = upCalls(h)[0].env as Record<string, string>;
        expect(env.TEST_LISTED).toBe('yes');
        expect(Object.keys(env).map((k) => k.toLowerCase())).not.toContain('docker_config');
        expect(Object.keys(env).map((k) => k.toLowerCase())).not.toContain('compose_profiles');
    });

    it('the exec WebSocket refuses a user longer than 256 characters with one error message and close 1000', async () => {
        const { h } = await start();
        const server = http.createServer(h.cli.app);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        h.cli.eventSocketManager.attach(server);
        disposables.push(async () => {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server.close(() => r()));
        });
        const port = (server.address() as AddressInfo).port;
        const attempt = (user: string) =>
            new Promise<{ code: number; messages: any[] }>((resolve) => {
                const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v1/qcli/docker/exec?container=web&user=${user}`);
                const messages: any[] = [];
                ws.on('error', () => undefined);
                ws.on('message', (raw) => {
                    messages.push(JSON.parse(raw.toString()));
                    if (messages[0].type !== 'error') ws.terminate(); // a started session: enough
                });
                ws.on('close', (code) => resolve({ code, messages }));
            });
        const long = await attempt('u'.repeat(257));
        expect(long.code).toBe(1000);
        expect(long.messages).toHaveLength(1);
        expect(long.messages[0]).toEqual({ type: 'error', message: 'user must be a string' });
        const fits = await attempt('u'.repeat(256));
        expect(fits.messages[0].type).toBe('ready');
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Review of the ports: a principal on a server that is not protected, the deploy log, cross-site calls, hidden events
// ---------------------------------------------------------------------------------------------------------------

/** A users plugin that does NOT protect the server: sockets and routes still carry a principal when a ticket or token is given. */
async function usersWithoutProtection(h: DockerHarness, groups: Record<string, string[]>) {
    const plugin = new CliUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setMinPasswordLength(4).setProtectServer(false).build();
    await plugin.ready;
    disposables.push(() => plugin.dispose());
    h.cli.mountPlugin(plugin);
    const login = async (username: string, password: string) => (await request(h.cli.app).post(`${V1}/sessions`).send({ username, password })).body.token as string;
    const tokens: Record<string, string> = { root: await login('root', ROOT_PASS) };
    for (const [name, permissions] of Object.entries(groups)) {
        await request(h.cli.app).post(`${V1}/groups`).set('Authorization', `Bearer ${tokens.root}`).send({ name: `${name}s`, permissions }).expect(201);
        await request(h.cli.app).post(`${V1}/users`).set('Authorization', `Bearer ${tokens.root}`).send({ name, email: `${name}@x.io`, password: `${name}pass`, groups: [`${name}s`] }).expect(201);
        tokens[name] = await login(name, `${name}pass`);
    }
    const ticket = async (token: string) => (await request(h.cli.app).post(`${V1}/sessions/ws-ticket`).set('Authorization', `Bearer ${token}`).expect(201)).body.ticket as string;
    return { tokens, ticket };
}

async function listen(h: DockerHarness) {
    const server = http.createServer(h.cli.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    h.cli.eventSocketManager.attach(server);
    disposables.push(async () => {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
    });
    return (server.address() as AddressInfo).port;
}

/** Opens a socket; resolves with its messages once it closed or `until` held. */
const socket = (url: string, headers: Record<string, string> = {}) =>
    new Promise<{ ws: WebSocket; messages: any[]; closed: Promise<{ code: number; reason: string }> }>((resolve) => {
        const ws = new WebSocket(url, { headers });
        const messages: any[] = [];
        const closed = new Promise<{ code: number; reason: string }>((r) => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
        ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
        ws.on('error', () => undefined);
        ws.on('unexpected-response', (_q, res) => {
            messages.push({ type: 'http', status: res.statusCode });
        });
        disposables.push(() => ws.terminate());
        resolve({ ws, messages, closed });
    });

describe('a principal needs the permission of a plugin socket on a server that is not protected', () => {
    const groups = { nobody: ['commands:execute'], shell: ['commands:execute', 'docker:read', 'docker:exec'], admin: ['commands:execute', 'docker:read', 'docker:admin'] };

    it('the exec socket refuses a ticketed account without docker:exec with 4403, serves one with it; no ticket is the anonymous caller', async () => {
        const { h } = await start({ settings: { allowUnprotected: true } });
        const { tokens, ticket } = await usersWithoutProtection(h, groups);
        const port = await listen(h);
        const url = async (token?: string) => `ws://127.0.0.1:${port}/ws/v1/qcli/docker/exec?container=web${token ? `&ticket=${await ticket(token)}` : ''}`;
        const nobody = await socket(await url(tokens.nobody));
        expect((await nobody.closed).code).toBe(4403);
        expect(nobody.messages.filter((m) => m.type === 'stdout')).toEqual([]);
        const shell = await socket(await url(tokens.shell));
        await until(() => shell.messages.some((m) => m.type === 'ready'));
        shell.ws.terminate();
        const anonymous = await socket(await url());
        await until(() => anonymous.messages.some((m) => m.type === 'ready'));
        anonymous.ws.terminate();
    });

    it('the framework hook refuses any plugin socket that declares a permission (not only the exec socket): 4403 for a principal without it', async () => {
        const { h } = await start();
        const { tokens, ticket } = await usersWithoutProtection(h, groups);
        h.cli.eventSocketManager.addSocket({ path: '/ws/v1/qcli/test-perm', permission: 'thing:use', handle: (ws: any) => ws.send(JSON.stringify({ type: 'hello' })) } as any);
        const port = await listen(h);
        const nobody = await socket(`ws://127.0.0.1:${port}/ws/v1/qcli/test-perm?ticket=${await ticket(tokens.nobody)}`);
        expect((await nobody.closed).code).toBe(4403);
        expect(nobody.messages).toEqual([]);
        const root = await socket(`ws://127.0.0.1:${port}/ws/v1/qcli/test-perm?ticket=${await ticket(tokens.root)}`);
        await until(() => root.messages.length === 1);
        root.ws.terminate();
    });

    it('the permission is checked again: a session whose user loses docker:exec is closed with 4401 permission removed', async () => {
        const { h } = await start({ settings: { allowUnprotected: true } });
        const { tokens, ticket } = await usersWithoutProtection(h, groups);
        const port = await listen(h);
        const s = await socket(`ws://127.0.0.1:${port}/ws/v1/qcli/docker/exec?container=web&ticket=${await ticket(tokens.shell)}`);
        await until(() => s.messages.some((m) => m.type === 'ready'));
        await request(h.cli.app).put(`${V1}/groups/shells`).set('Authorization', `Bearer ${tokens.root}`).send({ permissions: ['commands:execute', 'docker:read'] }).expect(200);
        expect(await s.closed).toEqual({ code: 4401, reason: 'permission removed' });
    });
});

describe('the deploy log goes to a caller without a principal only with allowUnprotected', () => {
    const groups = { admin: ['commands:execute', 'docker:read', 'docker:admin'] };
    const run = async (allowUnprotected: boolean) => {
        const { h } = await start({ settings: { allowUnprotected } });
        const { tokens, ticket } = await usersWithoutProtection(h, groups);
        const port = await listen(h);
        const collect = async (token?: string) => {
            const messages: any[] = [];
            // an events socket needs a ticket whenever there is an auth provider: without one the upgrade is refused (401)
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v1/qcli/events${token ? `?ticket=${await ticket(token)}` : ''}`);
            ws.on('message', (raw) => {
                const m = JSON.parse(raw.toString());
                if (m.type === 'docker:operation') messages.push(m);
            });
            const opened = await new Promise<boolean>((resolve) => {
                ws.on('open', () => resolve(true));
                ws.on('error', () => resolve(false));
            });
            if (!opened) return undefined;
            disposables.push(() => ws.close());
            return messages;
        };
        const anonymous = await collect();
        const admin = await collect(tokens.admin);
        // routes do not resolve a principal on a server that is not protected: the admin starts the deploy through the service
        const up = await (h.plugin.service as any).upStack(undefined, 'analytics', {}, { name: 'admin', signedIn: true, admin: true });
        // a socket without a principal on a server that has an auth provider receives no event at all, whatever its content
        await until(() => admin.some((m) => m.state === 'done'));
        await new Promise((r) => setTimeout(r, 50));
        const op = allowUnprotected ? (await request(h.cli.app).get(`${DOCKER}/operations/${up.id}`)).body.operation : undefined; // no principal
        return { anonymous: anonymous?.filter((m) => m.state === 'done')[0], admin: admin!.filter((m) => m.state === 'done')[0], op };
    };

    it('allowUnprotected off: a socket without a principal is refused at the upgrade; the admin principal sees the event', async () => {
        const r = await run(false);
        expect(r.admin.log.length).toBeGreaterThan(0);
        expect(r.anonymous).toBeUndefined();
    });

    it('allowUnprotected on: a call without a principal sees them', async () => {
        const r = await run(true);
        // the socket of a caller without a principal gets nothing; the REST call without a principal sees the operation
        expect(r.anonymous).toBeUndefined();
        expect(r.op!.log.length).toBeGreaterThan(0);
        expect(r.op!.message).toBeTruthy();
    });
});

describe('cross-site calls without a signed-in caller are refused (allowUnprotected)', () => {
    it('a change with a foreign Origin is 403 cross-site requests are refused; the same Origin as Host, no Origin and any GET pass', async () => {
        const { h, post, put, del, get } = await start();
        const refused = { error: 'cross-site requests are refused' };
        for (const res of [
            await post('/admin/stacks/analytics/up', {}).set('Origin', 'https://evil.example'),
            await put('/admin/stacks/x/compose', { content: 'services: {}\n' }).set('Origin', 'http://evil.example:8046'),
            await del('/admin/stacks/analytics/compose').set('Origin', 'null'),
            await post('/containers/web/restart', {}).set('Origin', 'https://evil.example'),
        ]) {
            expect([res.status, res.body]).toEqual([403, refused]);
        }
        expect(h.engine.calls('POST', '/containers/').length).toBe(0);
        expect((await get('/stacks').set('Origin', 'https://evil.example')).status).toBe(200);
        expect((await post('/images/pull', { image: 'nginx' }).set('Host', 'docker.test:8046').set('Origin', 'http://docker.test:8046')).status).toBe(202);
        expect((await post('/images/pull', { image: 'nginx' })).status).toBe(202);
        expect((await post('/images/pull', { image: 'nginx' }).set('Host', 'docker.test:8046').set('Origin', 'http://docker.test:9999')).status).toBe(403);
    });

    it('a signed-in caller is not subject to it', async () => {
        const { h } = await start({ settings: { allowUnprotected: false } });
        const { plugin, tokens } = await protect(h.cli, { admin: ['commands:execute', 'docker:read', 'docker:manage', 'docker:admin'] });
        disposables.push(() => plugin.dispose());
        const res = await request(h.cli.app).post(`${DOCKER}/images/pull`).set('Authorization', `Bearer ${tokens.admin}`).set('Origin', 'https://console.example').send({ image: 'nginx' });
        expect(res.status).toBe(202);
    });

    it('the exec socket upgrade is refused with 403 for a foreign Origin; the same host and no Origin are served', async () => {
        const { h } = await start();
        const port = await listen(h);
        const url = `ws://127.0.0.1:${port}/ws/v1/qcli/docker/exec?container=web`;
        // the server refuses the upgrade itself (HTTP 403) for a foreign Origin, before the plugin's socket sees it
        const status = await new Promise<number>((resolve) => {
            const ws = new WebSocket(url, { headers: { Origin: 'https://evil.example' } });
            ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
            ws.on('open', () => resolve(101));
            ws.on('error', () => undefined);
        });
        expect(status).toBe(403);
        const same = await socket(url, { Origin: `http://127.0.0.1:${port}` });
        await until(() => same.messages.some((m) => m.type === 'ready'));
        same.ws.terminate();
        const none = await socket(url);
        await until(() => none.messages.some((m) => m.type === 'ready'));
        none.ws.terminate();
    });
});

describe('events and the exec socket of hidden and stopped containers', () => {
    it('--follow drops the events of a hidden container created after the follow started (its later events name its id only)', async () => {
        const { h } = await start({ settings: { hide: ['secret-*'] } });
        const seen: any[] = [];
        const controller = new AbortController();
        const done = (h.plugin.service as any).followEvents(undefined, 1, controller.signal, (events: any[]) => seen.push(...events));
        await until(() => h.engine.requests.some((r) => r.path.startsWith('/events')));
        await new Promise((r) => setTimeout(r, 50));
        const id = 'cc'.repeat(32);
        h.engine.pushEvent({ Type: 'container', Action: 'create', Actor: { ID: id, Attributes: { name: 'secret-new', image: 'x' } }, scope: 'local', time: 1796380000 });
        h.engine.pushEvent({ Type: 'network', Action: 'connect', Actor: { ID: 'net1', Attributes: { container: id, name: 'bridge' } }, scope: 'local', time: 1796380001 });
        h.engine.pushEvent({ Type: 'container', Action: 'start', Actor: { ID: id, Attributes: { image: 'x' } }, scope: 'local', time: 1796380002 });
        h.engine.pushEvent({ Type: 'container', Action: 'create', Actor: { ID: 'dd'.repeat(32), Attributes: { name: 'visible-new', image: 'x' } }, scope: 'local', time: 1796380003 });
        await until(() => seen.some((e) => e.name === 'visible-new'));
        controller.abort();
        await done;
        expect(seen.map((e) => `${e.type}:${e.action}:${e.name}`)).toEqual(['container:create:visible-new']);
    });

    it('the exec socket on a stopped container says container <name> is not running (not the engine\'s text)', async () => {
        const { h } = await start();
        const port = await listen(h);
        const stopped = (await h.cli.app && (await request(h.cli.app).get(`${DOCKER}/containers?all=true`)).body.containers.find((c: any) => c.state === 'exited'))?.name;
        expect(stopped).toBeTruthy();
        const s = await socket(`ws://127.0.0.1:${port}/ws/v1/qcli/docker/exec?container=${stopped}`);
        expect(await s.closed).toMatchObject({ code: 1000 });
        expect(s.messages).toEqual([{ type: 'error', message: `container ${stopped} is not running` }]);
        expect(h.engine.calls('POST', '/containers/').filter((c) => c.path.endsWith('/exec'))).toEqual([]);
    });
});
