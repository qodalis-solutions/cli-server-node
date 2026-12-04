/**
 * The compose review findings of the Docker plugin: the host as docker's global flags and the minimal environment of the
 * CLI (H1, H2), `composeHosts` (H2), stack folders that are real folders (M1), a project whose containers are all hidden (M2),
 * the compose log only for docker:admin (M3), usable roots (M4), `volumes` without a file (L1), the mode of a replaced file (L2),
 * the cap of a line that never ends (L3), shared version checks and one `up` at a time (L4), the real path given to the CLI (L6),
 * stopping the CLI processes with the plugin (L7) and `--host` before `exec` (E1).
 */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCompose } from '../../plugins/docker/compose';
import { DOCKER, startDocker, until, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { protect, runCommand } from './command-test-helpers';

const harnesses: DockerHarness[] = [];
const disposables: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    while (disposables.length) await disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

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
        expect((await get('/compose?host=other')).body).toEqual({ available: false, roots: [h.composeRoot], error: 'compose is not enabled for host other' });
        for (const res of [
            await put('/admin/stacks/newone/compose?host=other', { content: 'services: {}\n' }),
            await post('/admin/stacks/analytics/up?host=other', {}),
            await post('/admin/stacks/shop/down?host=other', {}), // shop has a compose file: the CLI way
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
        await until(() => admin.some((m) => m.state === 'done') && reader.some((m) => m.state === 'done'));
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
        expect((await get('/compose')).body).toEqual({ available: false, roots: [], error: 'no composeRoots are set' });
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
        writeFileSync(script, `#!/bin/sh\ncase "$*" in *version*) echo v5.7.1; exit 0;; esac\necho s >> ${log}\nsleep 0.5\necho e >> ${log}\nexit 0\n`);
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
        expect(own(call)[1]).toBe(`--file=${join(real, 'app', 'compose.yaml')}`);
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
        expect(res.body.error).toBe('failed to parse compose.yaml: yaml: line 4: bad\nagain compose.yaml');
        expect(res.body.error).not.toContain('.qcli-');
    });
});
