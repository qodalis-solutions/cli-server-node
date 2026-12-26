/**
 * Compose support of the Docker plugin against the fake compose CLI (`plugins/docker/fixtures/compose/fake-compose.sh`):
 * discovery of stacks under `composeRoots`, the compose-file rule and the path attacks on it, `GET /compose`, the write,
 * `up` (an operation with a log), compose `down`, deleting the file, the refusals, the audit, permissions and commands.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { readDockerSettings } from '@qodalis/cli-server-plugin-docker';
import { DOCKER, startDocker, until, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { protect, runCommand } from './command-test-helpers';

const harnesses: DockerHarness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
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
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qd-cmp-')));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const stackFile = (root: string, name: string, file = 'compose.yaml', content = 'services: {}\n') => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, file), content);
    return join(root, name, file);
};
const waitOp = async (get: (p: string) => request.Test, id: string) => {
    await until(async () => (await get(`/operations/${id}`)).body.operation.state !== 'running');
    return (await get(`/operations/${id}`)).body.operation;
};
/** `up` runs the checked configuration from a private temp file, with the stack's folder as project directory (the compose file's own folder) and no .env. */
const UP = (project: string, file: string) => [`--project-name=${project}`, expect.stringMatching(/plugin-data\/docker\/tmp\/c-[^/]+\/compose\.json$/), `--project-directory=${dirname(file)}`, '--env-file=/dev/null', 'up', '-d', '--remove-orphans'];
/** The arguments of a call without the leading `--host <engine>` the tests' TCP (or temporary unix) host adds. */
const own = (call: { args: string[] }): string[] => (call.args[0] === '--host' ? call.args.slice(2) : call.args);
/** A compose CLI of the tests: answers `version`, and runs `body` for every other call. */
const cli = (body: string) => {
    const dir = folder();
    const path = join(dir, 'compose-cli');
    writeFileSync(path, `#!/bin/sh\ncase "$*" in *version*) echo v5.7.1; exit 0;; esac\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
};

describe('compose settings', () => {
    it('composeCommand (default docker compose) and composeTimeoutSeconds (10-3600, default 900) are read as such', () => {
        expect(readDockerSettings(() => undefined)).toMatchObject({ composeCommand: 'docker compose', composeTimeoutSeconds: 900 });
        const v: Record<string, any> = { composeCommand: ' docker-compose ', composeTimeoutSeconds: 5 };
        expect(readDockerSettings((k) => v[k])).toMatchObject({ composeCommand: 'docker-compose', composeTimeoutSeconds: 900 });
        expect(readDockerSettings((k) => ({ composeTimeoutSeconds: 99999 })[k as 'composeTimeoutSeconds']).composeTimeoutSeconds).toBe(3600);
    });
});

describe('GET /compose', () => {
    it('says whether the CLI answers (version --short), with its version and the roots; cached for 60 s', async () => {
        const { h, get } = await start();
        const res = await get('/compose').expect(200);
        expect(res.body).toEqual({ available: true, version: 'v5.7.1', roots: [h.composeRoot], bindMounts: [], allowPrivileged: false });
        await get('/compose').expect(200);
        const versions = h.composeCalls().filter((c) => c.args.includes('version'));
        expect(versions).toHaveLength(1);
        expect(own(versions[0])).toEqual(['version', '--short']);
    });

    it('a CLI that cannot be started, and empty roots, say so', async () => {
        const { h, get } = await start({ settings: { composeCommand: '/nonexistent/docker compose' } });
        expect((await get('/compose')).body).toEqual({ available: false, roots: [h.composeRoot], error: 'the docker compose CLI was not found on this server', bindMounts: [], allowPrivileged: false });
        h.settings.composeCommand = '/nonexistent/other';
        h.settings.composeRoots = [];
        expect((await get('/compose')).body).toEqual({ available: false, roots: [], error: 'no composeRoots are set', bindMounts: [], allowPrivileged: false });
    });

    it('needs docker:read only', async () => {
        const { h } = await start({ settings: { allowUnprotected: false } });
        const { plugin, tokens } = await protect(h.cli, { reader: ['commands:execute', 'docker:read'] });
        disposables.push(() => plugin.dispose());
        expect((await request(h.cli.app).get(`${DOCKER}/compose`).set({ Authorization: `Bearer ${tokens.reader}` })).status).toBe(200);
    });
});

describe('stacks of the roots', () => {
    it('a folder directly under a root with one of the four files and a valid name is a down stack; the first file name wins', async () => {
        const root = folder();
        stackFile(root, 'alpha', 'compose.yml', 'services:\n  a:\n    image: a\n');
        stackFile(root, 'beta', 'docker-compose.yaml');
        stackFile(root, 'both', 'docker-compose.yml', 'second: 1\n');
        stackFile(root, 'both', 'compose.yaml', 'first: 1\n');
        stackFile(root, 'Bad_Name', 'compose.yaml'); // not a valid name
        stackFile(root, 'other', 'readme.yaml'); // not one of the four
        mkdirSync(join(root, 'empty'));
        mkdirSync(join(root, 'deep', 'nested'), { recursive: true });
        writeFileSync(join(root, 'deep', 'nested', 'compose.yaml'), 'x: 1\n'); // only immediate sub-folders count
        const { get } = await start({ settings: { composeRoots: [root] } });
        const stacks = (await get('/stacks').expect(200)).body.stacks.filter((s: any) => s.state === 'down');
        expect(stacks.map((s: any) => s.name)).toEqual(['alpha', 'beta', 'both']);
        expect(stacks[0]).toEqual({ name: 'alpha', state: 'down', containers: 0, running: 0, services: [], workingDir: join(root, 'alpha'), configFiles: [join(root, 'alpha', 'compose.yml')], composeFile: join(root, 'alpha', 'compose.yml'), editable: true });
        expect(stacks[2].composeFile).toBe(join(root, 'both', 'compose.yaml'));
        const one = (await get('/stacks/alpha').expect(200)).body;
        expect(one).toMatchObject({ host: 'local', containers: [], stack: { name: 'alpha', state: 'down' }, composeFile: { path: join(root, 'alpha', 'compose.yml'), content: 'services:\n  a:\n    image: a\n' } });
        expect((await get('/stacks/nope')).status).toBe(404);
    });

    it('with several roots the first wins; at most 200 sub-folders per root are looked at', async () => {
        const a = folder();
        const b = folder();
        stackFile(a, 'dup', 'compose.yaml', 'from: a\n');
        stackFile(b, 'dup', 'compose.yaml', 'from: b\n');
        stackFile(b, 'only-b');
        const { get } = await start({ settings: { composeRoots: [a, b] } });
        expect((await get('/stacks/dup')).body.composeFile.content).toBe('from: a\n');
        expect((await get('/stacks/only-b')).body.stack.state).toBe('down');
        const many = folder();
        for (let i = 0; i < 205; i++) stackFile(many, `s${String(i).padStart(3, '0')}`);
        const t = await start({ settings: { composeRoots: [many] } });
        const names = (await t.get('/stacks')).body.stacks.filter((s: any) => s.state === 'down').map((s: any) => s.name);
        expect(names).toHaveLength(200);
        expect(names).not.toContain('s204');
    });

    it('a stack with containers has the file of its label (unix socket host) or of the roots; down is not its state', async () => {
        const { h, get } = await start({ unix: true });
        const shop = (await get('/stacks').expect(200)).body.stacks.find((s: any) => s.name === 'shop');
        expect(shop).toMatchObject({ state: 'partial', composeFile: `${h.composeRoot}/shop/docker-compose.yml` });
        expect((await get('/stacks').expect(200)).body.stacks.find((s: any) => s.name === 'jobs').composeFile).toBeNull();
        expect((await get('/stacks').expect(200)).body.stacks.find((s: any) => s.name === 'analytics')).toMatchObject({ state: 'down', composeFile: `${h.composeRoot}/analytics/compose.yaml` });
    });

    describe('the path attacks of the compose-file rule apply to the sub-folders of the roots', () => {
        it('links out of the root, files that are too big, other extensions and empty roots are not stacks', async () => {
            const root = folder();
            const outside = folder();
            writeFileSync(join(outside, 'secret.yaml'), 'password: hunter2\n');
            mkdirSync(join(outside, 'dir'));
            writeFileSync(join(outside, 'dir', 'compose.yaml'), 'x: 1\n');
            mkdirSync(join(root, 'linkfile'));
            symlinkSync(join(outside, 'secret.yaml'), join(root, 'linkfile', 'compose.yaml'));
            symlinkSync(join(outside, 'dir'), join(root, 'linkdir'));
            stackFile(root, 'big', 'compose.yaml', 'x'.repeat(256 * 1024 + 1));
            mkdirSync(join(root, 'asdir', 'compose.yaml'), { recursive: true });
            stackFile(root, 'good');
            const sibling = `${root}-sibling`;
            stackFile(sibling, 'inside');
            disposables.push(() => rmSync(sibling, { recursive: true, force: true }));
            const { get } = await start({ settings: { composeRoots: [root] } });
            const names = (await get('/stacks')).body.stacks.filter((s: any) => s.state === 'down').map((s: any) => s.name);
            expect(names).toEqual(['good']);
            for (const name of ['linkfile', 'linkdir', 'big', 'asdir', 'inside']) expect((await get(`/stacks/${name}`)).status, name).toBe(404);
            const none = await start({ settings: { composeRoots: [] } });
            expect((await none.get('/stacks')).body.stacks.filter((s: any) => s.state === 'down')).toEqual([]);
        });
    });
});

describe('PUT /admin/stacks/:name/compose', () => {
    it('a new stack: the folder and compose.yaml under the first root, validated with config --quiet on a temp file in the same folder', async () => {
        const root = folder();
        const { h, put, get } = await start({ settings: { composeRoots: [root] } });
        const content = 'services:\n  web:\n    image: nginx\n';
        const res = await put('/admin/stacks/newapp/compose', { content }).expect(200);
        expect(res.body.composeFile).toEqual({ path: join(root, 'newapp', 'compose.yaml'), content });
        expect(res.body.stack).toMatchObject({ name: 'newapp', state: 'down', composeFile: join(root, 'newapp', 'compose.yaml') });
        expect(readFileSync(join(root, 'newapp', 'compose.yaml'), 'utf8')).toBe(content);
        const config = h.composeCalls().find((c) => c.args.includes('config'))!;
        expect(config.cwd).toBe(join(root, 'newapp'));
        expect(own(config)[0]).toBe('--project-name=newapp');
        expect(own(config)[1]).toMatch(new RegExp(`^--file=${join(root, 'newapp').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.qcli-newapp-`));
        expect(own(config).slice(2)).toEqual(['config', '--quiet']);
        expect(readdirSync(join(root, 'newapp'))).toEqual(['compose.yaml']); // no temp file left
        expect((await get('/stacks/newapp')).body.composeFile.content).toBe(content);
    });

    it('an existing file is replaced in place (the label file under a root, else the rule\'s file)', async () => {
        const { h, put } = await start({ unix: true });
        await put('/admin/stacks/shop/compose', { content: 'services:\n  web:\n    image: nginx:1.28\n' }).expect(200);
        expect(readFileSync(join(h.composeRoot, 'shop', 'docker-compose.yml'), 'utf8')).toContain('nginx:1.28');
        expect(readdirSync(join(h.composeRoot, 'shop'))).toEqual(['docker-compose.yml']);
        await put('/admin/stacks/analytics/compose', { content: 'services: {}\n' }).expect(200);
        expect(readFileSync(join(h.composeRoot, 'analytics', 'compose.yaml'), 'utf8')).toBe('services: {}\n');
    });

    it('an invalid file is 400 with compose\'s message and nothing changes (no file, no folder, no temp file)', async () => {
        const root = folder();
        const { put } = await start({ settings: { composeRoots: [root] } });
        const bad = await put('/admin/stacks/broken/compose', { content: 'services:\n  web:\n    image: INVALID\n' });
        expect([bad.status, bad.body]).toEqual([400, { error: 'services.web.image must be a string: INVALID' }]);
        expect(existsSync(join(root, 'broken'))).toBe(false);
        stackFile(root, 'kept', 'compose.yaml', 'old: 1\n');
        expect((await put('/admin/stacks/kept/compose', { content: 'INVALID' })).status).toBe(400);
        expect(readFileSync(join(root, 'kept', 'compose.yaml'), 'utf8')).toBe('old: 1\n');
        expect(readdirSync(join(root, 'kept'))).toEqual(['compose.yaml']);
    });

    it('validates the name and the content; too large is 400', async () => {
        const root = folder();
        const { put } = await start({ settings: { composeRoots: [root] } });
        for (const name of ['Bad', '-x', 'a'.repeat(64), 'a.b']) {
            const res = await put(`/admin/stacks/${name}/compose`, { content: 'services: {}\n' });
            expect([res.status, res.body], name).toEqual([400, { error: 'invalid stack name' }]);
        }
        expect((await put('/admin/stacks/ok/compose', {})).body.error).toBe('content must be the compose file as text');
        expect((await put('/admin/stacks/ok/compose', { content: 5 })).status).toBe(400);
        const big = await put('/admin/stacks/ok/compose', { content: 'a: 1\n'.repeat(60_000) });
        expect([big.status, big.body]).toEqual([400, { error: 'the compose file is too large (256 KB at most)' }]);
        expect(readdirSync(root)).toEqual([]);
    });

    it('never writes through a link: a symlinked target or folder is refused, nothing outside the root changes', async () => {
        const root = folder();
        const outside = folder();
        writeFileSync(join(outside, 'target.yaml'), 'keep: me\n');
        mkdirSync(join(root, 'linked'));
        symlinkSync(join(outside, 'target.yaml'), join(root, 'linked', 'compose.yaml'));
        symlinkSync(outside, join(root, 'folderlink'));
        const { put } = await start({ settings: { composeRoots: [root] } });
        // the link points out of the root, so the stack has no file by the rule and the target would be the link
        const a = await put('/admin/stacks/linked/compose', { content: 'services: {}\n' });
        expect([a.status, a.body.error]).toEqual([400, 'the compose file is a symbolic link']);
        const b = await put('/admin/stacks/folderlink/compose', { content: 'services: {}\n' });
        expect(b.status).toBe(400);
        expect(readFileSync(join(outside, 'target.yaml'), 'utf8')).toBe('keep: me\n');
        expect(readdirSync(outside)).toEqual(['target.yaml']);
    });

    it('a stack inside a link-free folder whose real path is under the root is fine; refused without roots, without the CLI, in read-only mode', async () => {
        const { h, put } = await start();
        h.settings.readOnly = true;
        expect((await put('/admin/stacks/x/compose', { content: 'services: {}\n' })).body).toEqual({ error: 'the Docker plugin is read-only' });
        h.settings.readOnly = false;
        h.settings.composeRoots = [];
        expect((await put('/admin/stacks/x/compose', { content: 'services: {}\n' })).body).toEqual({ error: 'no composeRoots are set' });
        h.settings.composeRoots = [h.composeRoot];
        h.settings.composeCommand = '/nonexistent/docker compose';
        const res = await put('/admin/stacks/x/compose', { content: 'services: {}\n' });
        expect([res.status, res.body]).toEqual([409, { error: 'the docker compose CLI was not found on this server' }]);
    });

    it('is audited (docker.stack.compose.write) without the content; refusals too', async () => {
        const { h, put } = await start();
        await put('/admin/stacks/audited/compose', { content: 'services:\n  secret: here\n' }).expect(200);
        expect(h.audit).toHaveLength(1);
        expect(h.audit[0]).toMatchObject({ event: 'docker.stack.compose.write', target: 'docker:local/stack/audited', details: 'write the compose file of stack audited', properties: { host: 'local', stack: 'audited', file: join(h.composeRoot, 'audited', 'compose.yaml') } });
        expect(JSON.stringify(h.audit)).not.toContain('secret');
        h.settings.readOnly = true;
        await put('/admin/stacks/audited/compose', { content: 'services: {}\n' });
        expect(h.audit[1]).toMatchObject({ event: 'docker.stack.compose.write', properties: { error: 'the Docker plugin is read-only' } });
    });
});

describe('POST /admin/stacks/:name/up', () => {
    it('202 with a stack-up operation; runs compose up -d --remove-orphans in the file\'s folder, with the environment of the contract; log and message', async () => {
        const { h, post, get } = await start();
        const res = await post('/admin/stacks/analytics/up', {}).expect(202);
        expect(res.body.operation).toMatchObject({ id: 'op-1', kind: 'stack-up', title: 'Deploy stack analytics', state: 'running', host: 'local', log: [], progress: null });
        const op = await waitOp(get, 'op-1');
        expect(op).toMatchObject({ state: 'done', message: ' Container analytics-web  Started', log: [' Container analytics-web  Creating', ' Container analytics-web  Created', ' Container analytics-web  Started'] });
        const call = h.composeCalls().find((c) => c.args.includes('up'))!;
        expect(own(call)).toEqual(UP('analytics', join(h.composeRoot, 'analytics', 'compose.yaml')));
        expect(call.cwd).toBe(realpathSync(join(h.composeRoot, 'analytics')));
        expect(call.env).toMatchObject({ NO_COLOR: '1', COMPOSE_INTERACTIVE_NO_CLI: '1', COMPOSE_MENU: 'false' });
    });

    it('pull adds --pull always; a failed run is failed with compose exited with code n and its output; ANSI codes are stripped and long lines cut; at most 200 lines', async () => {
        const { h, post, get } = await start();
        stackFile(h.composeRoot, 'fail-one');
        stackFile(h.composeRoot, 'ansi-one');
        stackFile(h.composeRoot, 'many-one');
        await post('/admin/stacks/analytics/up', { pull: true }).expect(202);
        await waitOp(get, 'op-1');
        expect(own(h.composeCalls().find((c) => c.args.includes('up'))!)).toEqual([...UP('analytics', join(h.composeRoot, 'analytics', 'compose.yaml')), '--pull', 'always']);
        await post('/admin/stacks/fail-one/up', {}).expect(202);
        const failed = await waitOp(get, 'op-2');
        expect(failed).toMatchObject({ state: 'failed', error: 'compose exited with code 1', log: [' Container fail-one-web  Creating', 'Error: boom'], message: 'Error: boom' });
        await post('/admin/stacks/ansi-one/up', {}).expect(202);
        const ansi = await waitOp(get, 'op-3');
        expect(ansi.log[0]).toBe(' Container ansi-one-web  Created');
        expect(ansi.log[1]).toBe(`${'x'.repeat(2000)}…`);
        await post('/admin/stacks/many-one/up', {}).expect(202);
        const many = await waitOp(get, 'op-4');
        expect(many.log).toHaveLength(200);
        expect([many.log[0], many.log.at(-1), many.message]).toEqual(['line 51', 'line 250', 'line 250']);
    });

    it('the time limit kills the process: failed, compose did not finish in n s', async () => {
        const { h, post, get } = await start({ testing: { composeTimeoutMs: 400 } });
        stackFile(h.composeRoot, 'slow-one');
        const started = Date.now();
        await post('/admin/stacks/slow-one/up', {}).expect(202);
        const op = await waitOp(get, 'op-1');
        expect(op).toMatchObject({ state: 'failed', error: 'compose did not finish in 0.4 s' });
        expect(Date.now() - started).toBeLessThan(5000); // not the 30 s the fake sleeps
    });

    it('a stack has at most one running up (409); the others are free; it counts towards the 5 running operations', async () => {
        // the limit ends the slow ups: it must outlast the six calls below even when a full run starves this file of CPU
        const { h, post, get } = await start({ testing: { composeTimeoutMs: 3000 } });
        for (const n of ['slow-a', 'slow-b', 'slow-c', 'slow-d', 'slow-e', 'slow-f']) stackFile(h.composeRoot, n);
        await post('/admin/stacks/slow-a/up', {}).expect(202);
        const again = await post('/admin/stacks/slow-a/up', {});
        expect([again.status, again.body]).toEqual([409, { error: 'stack slow-a is already being updated' }]);
        for (const n of ['slow-b', 'slow-c', 'slow-d', 'slow-e']) await post(`/admin/stacks/${n}/up`, {}).expect(202);
        const sixth = await post('/admin/stacks/slow-f/up', {});
        expect([sixth.status, sixth.body]).toEqual([409, { error: 'too many operations are running (5 at most)' }]);
        await until(async () => (await get('/operations')).body.operations.every((o: any) => o.state !== 'running'), 10_000);
        await post('/admin/stacks/slow-a/up', {}).expect(202); // free again
    }, 30_000);

    it('a stack without a file is 400; `file` serves a stack without one by the rule (and must pass the checks); a stack with one ignores it', async () => {
        const { h, post, get } = await start();
        expect((await post('/admin/stacks/nofile/up', {})).body).toEqual({ error: 'stack nofile has no compose file under composeRoots' });
        const custom = join(h.composeRoot, 'custom', 'my.yml');
        mkdirSync(join(h.composeRoot, 'custom'));
        writeFileSync(custom, 'services: {}\n');
        await post('/admin/stacks/nofile/up', { file: custom }).expect(202);
        await waitOp(get, 'op-1');
        expect(own(h.composeCalls().find((c) => c.args.includes('up'))!)).toEqual(UP('nofile', custom));
        const outside = folder();
        writeFileSync(join(outside, 'x.yaml'), 'services: {}\n');
        for (const file of [join(outside, 'x.yaml'), 'relative.yaml', '/etc/passwd', join(h.composeRoot, '..', 'x.yaml'), `${h.composeRoot}/custom/missing.yml`]) {
            const res = await post('/admin/stacks/nofile/up', { file });
            expect([res.status, res.body], file).toEqual([400, { error: 'file must be a compose file under composeRoots' }]);
        }
        expect((await post('/admin/stacks/nofile/up', { file: 5 })).status).toBe(400);
        expect((await post('/admin/stacks/nofile/up', { pull: 'yes' })).body).toEqual({ error: 'pull must be true or false' });
        expect((await post('/admin/stacks/Bad/up', {})).body).toEqual({ error: 'invalid stack name' });
        await post('/admin/stacks/analytics/up', { file: custom }).expect(202);
        await waitOp(get, 'op-2');
        expect(own(h.composeCalls().filter((c) => c.args.includes('up')).at(-1)!)[2]).toBe(`--project-directory=${join(h.composeRoot, 'analytics')}`);
    });

    it('a stack with a protected container (running or not) or a hidden one is 409, nothing runs; audited', async () => {
        const protectedDb = await start({ settings: { protect: ['db'] } });
        const a = await protectedDb.post('/admin/stacks/shop/up', {});
        expect([a.status, a.body]).toEqual([409, { error: 'container db is protected' }]);
        expect(protectedDb.h.composeCalls().filter((c) => c.args.includes('up'))).toHaveLength(0);
        expect(protectedDb.h.audit[0]).toMatchObject({ event: 'docker.stack.up', properties: { error: 'container db is protected' } });
        const stopped = await start({ settings: { protect: ['worker'] } });
        stackFile(stopped.h.composeRoot, 'jobs');
        expect((await stopped.post('/admin/stacks/jobs/up', {})).body).toEqual({ error: 'container worker is protected' });
        const hidden = await start({ settings: { hide: ['cache'] } });
        const c = await hidden.post('/admin/stacks/shop/up', {});
        expect([c.status, c.body]).toEqual([409, { error: 'stack shop has containers this plugin may not change' }]);
    });

    it('is refused in read-only mode, without the CLI and without roots; the sign-in rule holds', async () => {
        const { h, post } = await start();
        h.settings.readOnly = true;
        expect((await post('/admin/stacks/analytics/up', {})).body).toEqual({ error: 'the Docker plugin is read-only' });
        h.settings.readOnly = false;
        h.settings.composeCommand = '/nonexistent/docker compose';
        expect((await post('/admin/stacks/analytics/up', {})).body).toEqual({ error: 'the docker compose CLI was not found on this server' });
        h.settings.allowUnprotected = false;
        expect((await post('/admin/stacks/analytics/up', {})).status).toBe(403);
    });

    it('is audited when it ends (docker.stack.up, with the file, not the log); a failure carries the error; the bus gets the operation with its log', async () => {
        const { h, post, get } = await start();
        stackFile(h.composeRoot, 'fail-audit');
        await post('/admin/stacks/analytics/up', {}).expect(202);
        await waitOp(get, 'op-1');
        await post('/admin/stacks/fail-audit/up', {}).expect(202);
        await waitOp(get, 'op-2');
        await until(() => h.audit.length === 2);
        expect(h.audit[0]).toMatchObject({ event: 'docker.stack.up', target: 'docker:local/stack/analytics', details: 'deploy stack analytics', properties: { host: 'local', stack: 'analytics', pull: false, file: join(h.composeRoot, 'analytics', 'compose.yaml') } });
        expect(h.audit[1]).toMatchObject({ event: 'docker.stack.up', properties: { error: 'compose exited with code 1' } });
        const published = h.events.filter((e) => e.type === 'docker:operation').map((e) => e.data as any);
        expect(published.some((o) => o.kind === 'stack-up' && o.state === 'done' && o.log.length === 3)).toBe(true);
    });
});

describe('compose down and deleting the file', () => {
    it('a stack with a file goes down through the CLI: down, --volumes with volumes; the answer lists what the engine no longer has', async () => {
        const { h, post } = await start();
        const res = await post('/admin/stacks/shop/down', { volumes: true }).expect(200);
        expect(res.body).toEqual({ ok: true, removedContainers: ['cache', 'db', 'web'], removedNetworks: ['shop_default'], errors: [] });
        const call = h.composeCalls().find((c) => c.args.includes('down'))!;
        expect(own(call)).toEqual(['--project-name=shop', `--file=${join(h.composeRoot, 'shop', 'docker-compose.yml')}`, 'down', '--volumes']);
        expect(call.cwd).toBe(realpathSync(join(h.composeRoot, 'shop')));
        expect(h.engine.calls('DELETE', '/containers/')).toHaveLength(0); // not the Engine API way
        expect(h.audit[0]).toMatchObject({ event: 'docker.stack.down', properties: { stack: 'shop', compose: true, volumes: true, removedContainers: 3, removedNetworks: 1 } });
        expect((await post('/admin/stacks/shop/down', { volumes: 'yes' })).status).toBe(400);
    });

    it('without --volumes the call has no --volumes; a stack without a file uses the Engine API way', async () => {
        const { h, post } = await start();
        await post('/admin/stacks/shop/down', {}).expect(200);
        expect(own(h.composeCalls().find((c) => c.args.includes('down'))!)).toEqual(['--project-name=shop', `--file=${join(h.composeRoot, 'shop', 'docker-compose.yml')}`, 'down']);
        const jobs = await start();
        await jobs.post('/admin/stacks/jobs/down', {}).expect(200);
        expect(jobs.h.composeCalls().filter((c) => c.args.includes('down'))).toHaveLength(0);
        expect(jobs.h.engine.calls('DELETE', '/containers/').length).toBeGreaterThan(0);
    });

    it('a CLI that fails leaves ok false and the exit code in errors; one over its limit is 504 (killed, with its children)', async () => {
        const failing = await start({ settings: { composeCommand: cli('exit 3') } });
        const res = await failing.post('/admin/stacks/shop/down', {}).expect(200);
        expect(res.body).toEqual({ ok: false, removedContainers: [], removedNetworks: [], errors: ['compose exited with code 3'] });
        const slow = await start({ settings: { composeCommand: cli('sleep 30; exit 0') }, testing: { composeDownTimeoutMs: 300 } });
        const started = Date.now();
        const t = await slow.post('/admin/stacks/shop/down', {});
        expect([t.status, t.body]).toEqual([504, { error: 'compose down did not finish in 0.3 s' }]);
        expect(Date.now() - started).toBeLessThan(5000);
    });

    it('a protected (running or not) or hidden container refuses the whole down with 409; a down stack is taken down too', async () => {
        const p = await start({ settings: { protect: ['db'] } });
        expect((await p.post('/admin/stacks/shop/down', {})).body).toEqual({ error: 'container db is protected' });
        expect(p.h.composeCalls().filter((c) => c.args.includes('down'))).toHaveLength(0);
        const hidden = await start({ settings: { hide: ['cache'] } });
        expect((await hidden.post('/admin/stacks/shop/down', {})).body).toEqual({ error: 'stack shop has containers this plugin may not change' });
        const { h, post } = await start();
        expect((await post('/admin/stacks/analytics/down', {})).body).toEqual({ ok: true, removedContainers: [], removedNetworks: [], errors: [] });
        expect(own(h.composeCalls().find((c) => c.args.includes('down'))!).slice(0, 1)).toEqual(['--project-name=analytics']);
    });

    it('DELETE /compose removes the file (not the folder) of a down stack; a stack with containers is 409; none is 404; read-only and unavailable are refused; audited', async () => {
        const { h, del } = await start();
        expect((await del('/admin/stacks/analytics/compose').expect(200)).body).toEqual({ ok: true });
        expect(existsSync(join(h.composeRoot, 'analytics', 'compose.yaml'))).toBe(false);
        expect(existsSync(join(h.composeRoot, 'analytics'))).toBe(true);
        expect(h.audit[0]).toMatchObject({ event: 'docker.stack.compose.remove', target: 'docker:local/stack/analytics', properties: { stack: 'analytics', file: join(h.composeRoot, 'analytics', 'compose.yaml') } });
        const again = await del('/admin/stacks/analytics/compose');
        expect([again.status, again.body]).toEqual([404, { error: 'stack analytics has no compose file under composeRoots' }]);
        const busy = await del('/admin/stacks/shop/compose');
        expect([busy.status, busy.body]).toEqual([409, { error: 'stack shop still has containers' }]);
        expect(existsSync(join(h.composeRoot, 'shop', 'docker-compose.yml'))).toBe(true);
        h.settings.readOnly = true;
        expect((await del('/admin/stacks/analytics/compose')).body).toEqual({ error: 'the Docker plugin is read-only' });
        h.settings.readOnly = false;
        h.settings.composeRoots = [];
        expect((await del('/admin/stacks/analytics/compose')).body).toEqual({ error: 'no composeRoots are set' });
    });

    it('a stack whose only containers are hidden still "has containers" for the delete', async () => {
        const { h, del } = await start({ settings: { hide: ['cache', 'db', 'web'] } });
        expect((await del('/admin/stacks/shop/compose')).status).toBe(409);
        expect(existsSync(join(h.composeRoot, 'shop', 'docker-compose.yml'))).toBe(true);
    });
});

describe('the CLI is started safely', () => {
    it('without a shell: a path with spaces and shell characters stays one argument and nothing is executed', async () => {
        const root = folder();
        const marker = join(root, 'pwned');
        const dir = join(root, 'sp ace;touch pwned');
        mkdirSync(dir);
        writeFileSync(join(dir, 'f $(touch pwned).yaml'), 'services: {}\n');
        const { h, post, get } = await start({ settings: { composeRoots: [root] } });
        await post('/admin/stacks/safe/up', { file: join(dir, 'f $(touch pwned).yaml') }).expect(202);
        await waitOp(get, 'op-1');
        const up = h.composeCalls().find((c) => c.args.includes('up'))!;
        expect(own(up)).toEqual(UP('safe', join(dir, 'f $(touch pwned).yaml')));
        expect(up.cwd).toBe(dir);
        expect(existsSync(marker)).toBe(false);
    });

    it('a TCP host is passed as --host before the compose words; docker-compose gets DOCKER_HOST, and refuses a TLS host', async () => {
        const root = folder();
        const script = join(root, 'docker-compose');
        // a wrapper named docker-compose: it records through the fake
        writeFileSync(script, `#!/bin/sh\nexec ${join(__dirname, '..', '..', 'plugins', 'docker', 'fixtures', 'compose', 'fake-compose.sh')} "$@"\n`);
        chmodSync(script, 0o755);
        const tcp = await start({ settings: { composeRoots: [root] } });
        stackFile(root, 'one');
        tcp.h.settings.composeCommand = `${join(__dirname, '..', '..', 'plugins', 'docker', 'fixtures', 'compose', 'fake-compose.sh')} compose`;
        await tcp.post('/admin/stacks/one/up', {}).expect(202);
        await until(() => tcp.h.composeCalls().some((c) => c.args.includes('up')));
        const call = tcp.h.composeCalls().find((c) => c.args.includes('up'))!;
        expect(call.args.slice(0, 3)).toEqual(['--host', tcp.h.engine.endpoint, 'compose']);
        // docker-compose: no flags, DOCKER_HOST
        tcp.h.settings.composeCommand = script;
        await until(async () => (await tcp.get('/operations')).body.operations.every((o: any) => o.state !== 'running'));
        await tcp.post('/admin/stacks/one/up', {}).expect(202);
        await until(() => tcp.h.composeCalls().filter((c) => c.args.includes('up')).length === 2);
        const legacy = tcp.h.composeCalls().filter((c) => c.args.includes('up')).at(-1)!;
        expect(legacy.args[0]).toBe('--project-name=one');
        expect(legacy.env.DOCKER_HOST).toBe(tcp.h.engine.endpoint);
        // a TLS host with docker-compose
        tcp.h.settings.hosts = { secure: { endpoint: 'tcp://127.0.0.1:2376' } };
        tcp.h.settings.composeHosts = ['local', 'secure'];
        const refused = await tcp.post('/admin/stacks/one/up?host=secure', {});
        expect([refused.status, refused.body]).toEqual([400, { error: 'compose on a TLS host needs "docker compose"' }]);
    });
});

describe('permissions', () => {
    it('the compose routes need docker:admin: docker:manage is refused, docker:admin is served', async () => {
        const { h } = await start({ settings: { allowUnprotected: false } });
        const { plugin, tokens } = await protect(h.cli, {
            manager: ['commands:execute', 'docker:read', 'docker:manage'],
            admin: ['commands:execute', 'docker:read', 'docker:manage', 'docker:admin'],
        });
        disposables.push(() => plugin.dispose());
        const as = (token: string) => ({ Authorization: `Bearer ${token}` });
        for (const [method, path, body] of [['put', '/admin/stacks/pp/compose', { content: 'services: {}\n' }], ['post', '/admin/stacks/analytics/up', {}], ['post', '/admin/stacks/analytics/down', {}], ['delete', '/admin/stacks/analytics/compose', undefined]] as const) {
            const denied = await (request(h.cli.app) as any)[method](`${DOCKER}${path}`).set(as(tokens.manager)).send(body);
            expect(denied.status, path).toBe(403);
        }
        expect((await request(h.cli.app).put(`${DOCKER}/admin/stacks/pp/compose`).set(as(tokens.admin)).send({ content: 'services: {}\n' })).status).toBe(200);
        expect(h.audit[0]).toMatchObject({ event: 'docker.stack.compose.write', username: 'admin' });
    });
});

describe('commands', () => {
    const text = (r: { body: any }) => JSON.stringify(r.body.outputs);

    it('docker stacks lists the down stacks; stacks show works for one and prints its file', async () => {
        const { h } = await start();
        const list = await runCommand(h.cli, 'docker stacks', undefined, { outputVersion: 2 });
        const rows = list.body.outputs[0].rows;
        expect(rows.map((r: any) => [r[0], r[1]])).toEqual([['analytics', 'down'], ['jobs', 'partial'], ['shop', 'partial']]);
        const show = await runCommand(h.cli, 'docker stacks show analytics', undefined, { outputVersion: 2 });
        expect(show.body.outputs[0]).toMatchObject({ type: 'heading', text: 'Stack analytics (down)' });
        expect(show.body.outputs.at(-1)).toMatchObject({ type: 'code', title: join(h.composeRoot, 'analytics', 'compose.yaml') });
    });

    it('docker stacks up <name> [--pull]: a progress block, done; on failure the error and the log as a code block; docker compose is an alias', async () => {
        const { h } = await start();
        stackFile(h.composeRoot, 'fail-cmd');
        const ok = await runCommand(h.cli, 'docker stacks up analytics --pull', undefined, { outputVersion: 2 });
        expect(ok.exitCode).toBe(0);
        expect(text(ok)).toContain('Deployed stack analytics');
        expect(h.composeCalls().find((c) => c.args.includes('up'))!.args.slice(-2)).toEqual(['--pull', 'always']);
        const alias = await runCommand(h.cli, 'docker compose up analytics', undefined, { outputVersion: 2 });
        expect(alias.exitCode).toBe(0);
        const failed = await runCommand(h.cli, 'docker stacks up fail-cmd', undefined, { outputVersion: 2 });
        expect(failed.exitCode).toBe(1);
        expect(failed.body.outputs.map((o: any) => o.type)).toEqual(['progress', 'text', 'code']);
        expect(failed.body.outputs[1]).toMatchObject({ value: 'Error: compose exited with code 1', style: 'error' });
        expect(failed.body.outputs[2]).toMatchObject({ type: 'code', title: 'Compose output', value: expect.stringContaining('Error: boom') });
        const nofile = await runCommand(h.cli, 'docker stacks up nofile', undefined, { outputVersion: 2 });
        expect([nofile.exitCode, nofile.body.outputs[0].value]).toEqual([1, 'Error: stack nofile has no compose file under composeRoots']);
        const file = await runCommand(h.cli, `docker stacks up nofile --file ${join(h.composeRoot, 'analytics', 'compose.yaml')}`, undefined, { outputVersion: 2 });
        expect(file.exitCode).toBe(0);
    });

    it('docker stacks down <name> [--volumes] [--yes] confirms; docker stacks rm <name> [--yes] deletes the file of a down stack; `up` is no longer an alias of start', async () => {
        const { h } = await start();
        const noAnswer = await runCommand(h.cli, 'docker stacks down shop --volumes', undefined, { outputVersion: 2 });
        expect(noAnswer.exitCode).toBe(1);
        expect(text(noAnswer)).toContain('Remove the containers, networks and volumes of stack shop?');
        const down = await runCommand(h.cli, 'docker stacks down shop --volumes --yes', undefined, { outputVersion: 2 });
        expect(down.body.outputs.map((o: any) => o.value)).toEqual(['Removed containers: cache, db, web', 'Removed networks: shop_default']);
        expect(h.composeCalls().find((c) => c.args.includes('down'))!.args.at(-1)).toBe('--volumes');
        const rm = await runCommand(h.cli, 'docker stacks rm analytics --yes', undefined, { outputVersion: 2 });
        expect(rm.body.outputs[0]).toMatchObject({ value: 'Deleted the compose file of stack analytics', style: 'success' });
        const busy = await runCommand(h.cli, 'docker stacks rm jobs --yes', undefined, { outputVersion: 2 });
        expect([busy.exitCode, busy.body.outputs[0].value]).toEqual([1, 'Error: stack jobs still has containers']);
        const startCmd = h.cli.registry.findProcessor('docker')!.processors!.find((p) => p.command === 'stacks')!.processors!.find((p) => p.command === 'start')!;
        expect(startCmd.aliases ?? []).not.toContain('up');
    });
});
