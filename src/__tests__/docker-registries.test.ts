/**
 * Registries (section 14.1 of the contract): the normalized servers and the limits, the store file (0600, atomic), the
 * login checks through the engine's `POST /auth`, `X-Registry-Auth` on every Engine API pull, `DOCKER_CONFIG` for compose
 * runs, the audit entries, the commands (`docker registries`, `login`, `logout`), and above all that the password is
 * nowhere an answer, a log, an audit entry, an event, a transcript or an error text can show it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DOCKER, startDocker, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { runInteractive } from './command-test-helpers';
import { runCompose } from '../../plugins/docker/compose';
import { ALL_PASSWORDS, FIXTURE_LOGINS, pluginDataDir, writeStore } from './docker/registry-scenarios';
import { buildCommandTranscripts, buildRestAnswers } from './docker/transcripts';
import { MAX_REGISTRIES, RegistryStore, dockerConfigJson, normalizeRegistryServer, registryAuthHeader, registryOfImage, scrub } from '@qodalis/cli-server-plugin-docker';

const harnesses: DockerHarness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const CI = { server: 'registry.example.com', ...FIXTURE_LOGINS['registry.example.com'] };
const GH = { server: 'ghcr.io', ...FIXTURE_LOGINS['ghcr.io'] };
const HUB = { server: 'docker.io', ...FIXTURE_LOGINS['docker.io'] };
const STORE = (h: DockerHarness) => join(pluginDataDir(h), 'registries.json');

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
        add: (login: { server: string; username: string; password: string }) => request(h.cli.app).post(api('/admin/registries')).send(login),
        /** Pulls and waits for the operation to end. */
        async pull(image: string) {
            const res = await request(h.cli.app).post(api('/images/pull')).send({ image });
            expect(res.status, JSON.stringify(res.body)).toBe(202);
            return h.plugin.service.waitOperation(res.body.operation.id);
        },
    };
}

/** The pulls the fake engine received (`POST /images/create`), with the login of each. */
const pulls = (h: DockerHarness) => h.engine.calls('POST', '/images/create').map((r) => ({ image: `${r.query.fromImage}:${r.query.tag}`, auth: r.registryAuth }));

describe('server names and images', () => {
    it('normalizes: lower case, no scheme, no path, no trailing slash; Docker Hub is docker.io', () => {
        const same = (input: string, expected: string) => expect(normalizeRegistryServer(input), input).toBe(expected);
        same('registry.example.com', 'registry.example.com');
        same('Registry.Example.COM', 'registry.example.com');
        same('https://registry.example.com', 'registry.example.com');
        same('HTTP://registry.example.com/', 'registry.example.com');
        same('https://registry.example.com/v2/team/', 'registry.example.com');
        same('registry.example.com:5000', 'registry.example.com:5000');
        same('http://localhost:5000/', 'localhost:5000');
        same('docker.io', 'docker.io');
        same('index.docker.io', 'docker.io');
        same('registry-1.docker.io', 'docker.io');
        same('https://index.docker.io/v1/', 'docker.io');
        same('ghcr.io', 'ghcr.io');
    });

    it('refuses what is not a host name (400 with the field)', () => {
        const bad = (input: unknown, text: string) => expect(() => normalizeRegistryServer(input), String(input)).toThrow(text);
        bad(undefined, 'server must be 1 to 253 characters');
        bad('', 'server must be 1 to 253 characters');
        bad(5, 'server must be 1 to 253 characters');
        bad('a'.repeat(254), 'server must be 1 to 253 characters');
        bad('bad\u0007host', 'server must not contain control characters');
        bad('bad host', 'server must be a registry host name, for example ghcr.io');
        bad('-bad.example.com', 'server must be a registry host name, for example ghcr.io');
        bad('user@host.example.com', 'server must be a registry host name, for example ghcr.io');
        bad('https://', 'server must be a registry host name, for example ghcr.io');
        expect(normalizeRegistryServer('a'.repeat(253))).toBe('a'.repeat(253));
    });

    it('the registry of an image: the part before the first slash when it has a dot or a colon or is localhost, else Docker Hub', () => {
        const of = (image: string, server: string) => expect(registryOfImage(image), image).toBe(server);
        of('nginx', 'docker.io');
        of('library/nginx', 'docker.io');
        of('acme/private', 'docker.io');
        of('docker.io/library/nginx', 'docker.io');
        of('registry-1.docker.io/acme/x', 'docker.io');
        of('ghcr.io/octo/app', 'ghcr.io');
        of('registry.example.com/team/app', 'registry.example.com');
        of('registry.example.com:5000/app', 'registry.example.com:5000');
        of('localhost/app', 'localhost');
        of('localhost:5000/app', 'localhost:5000');
        of('GHCR.io/octo/app', 'ghcr.io');
        // Docker's splitDockerDomain: an upper-case first part is a registry host too (matched lower-cased)
        of('Foo/bar', 'foo');
        of('MyRegistry/team/app', 'myregistry');
        of('host:443/x', 'host:443');
        of('library/nginx', 'docker.io');
        of('foo/Bar', 'docker.io');
        of('INDEX.DOCKER.IO/acme/x', 'docker.io');
    });

    it('the header is base64url of { username, password, serveraddress }; the config.json has base64 user:password per server, Docker Hub under its CLI name', () => {
        const header = registryAuthHeader({ server: 'ghcr.io', username: 'octo', password: 'pa/ss+word?' });
        expect(header).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ username: 'octo', password: 'pa/ss+word?', serveraddress: 'ghcr.io' });
        const at = '2026-12-04T10:15:00Z';
        const entry = (server: string, username: string, password: string) => ({ server, username, password, addedBy: 'x', addedAt: at, updatedAt: at });
        const json = dockerConfigJson([entry('registry.example.com', 'ci', 'p1'), entry('docker.io', 'hub', 'p2')]);
        expect(JSON.parse(json)).toEqual({
            auths: { 'https://index.docker.io/v1/': { auth: Buffer.from('hub:p2').toString('base64') }, 'registry.example.com': { auth: Buffer.from('ci:p1').toString('base64') } },
        });
        expect(json).not.toContain('credsStore');
        expect(json).not.toContain('credHelpers');
    });

    it('scrub replaces every occurrence of a secret', () => {
        expect(scrub('a secret and secret again', 'secret')).toBe('a *** and *** again');
        expect(scrub('nothing', undefined, '')).toBe('nothing');
    });
});

describe('the store', () => {
    it('keeps the login in <plugin data dir>/registries.json: 0600, through a temporary file (none is left), sorted by server', async () => {
        const { h, add } = await start();
        expect(existsSync(STORE(h))).toBe(false);
        await add(GH).expect(201);
        await add(CI).expect(201);
        expect(statSync(STORE(h)).mode & 0o777).toBe(0o600);
        const saved = JSON.parse(readFileSync(STORE(h), 'utf8'));
        expect(saved.registries.map((r: any) => r.server)).toEqual(['ghcr.io', 'registry.example.com']);
        expect(saved.registries[1]).toEqual({ server: 'registry.example.com', username: CI.username, password: CI.password, addedBy: 'anonymous', addedAt: '2026-12-04T10:15:00Z', updatedAt: '2026-12-04T10:15:00Z' });
        expect(readdirSync(pluginDataDir(h)).filter((f) => f.includes('.tmp'))).toEqual([]);
        // the folder is the plugin's own: never a compose root or a bind mount
        expect(pluginDataDir(h).startsWith(h.composeRoot)).toBe(false);
    });

    it('a refused login writes nothing', async () => {
        const { h, add } = await start();
        await add({ ...CI, password: 'not-the-password-1' }).expect(400);
        expect(existsSync(STORE(h))).toBe(false);
    });

    it('update and remove rewrite the file; a file somebody made readable is tightened', async () => {
        const { h, add, put, del, get } = await start();
        await add(CI).expect(201);
        await add(GH).expect(201);
        await put('/admin/registries/ghcr.io', { password: GH.password }).expect(200);
        chmodSync(STORE(h), 0o644);
        expect((await get('/admin/registries').expect(200)).body.registries).toHaveLength(2);
        expect(statSync(STORE(h)).mode & 0o777).toBe(0o600);
        await del('/admin/registries/registry.example.com').expect(200);
        expect(JSON.parse(readFileSync(STORE(h), 'utf8')).registries.map((r: any) => r.server)).toEqual(['ghcr.io']);
        expect(statSync(STORE(h)).mode & 0o777).toBe(0o600);
    });

    it('an update changes the stored username and password and updatedAt, not addedBy or addedAt', async () => {
        const { h, add, put } = await start();
        await add(CI).expect(201);
        const before = JSON.parse(readFileSync(STORE(h), 'utf8')).registries[0];
        const res = await put('/admin/registries/registry.example.com', { username: 'ci', password: CI.password }).expect(200);
        expect(res.body.registry).toEqual({ server: CI.server, username: 'ci', addedBy: before.addedBy, addedAt: before.addedAt, updatedAt: '2026-12-04T10:15:00Z' });
        expect(Object.keys(res.body.registry)).not.toContain('password');
    });

    it('without a data folder the logins are kept in memory', async () => {
        const { h, add, get } = await start({ noDataDir: true });
        await add(CI).expect(201);
        expect((await get('/admin/registries').expect(200)).body.registries.map((r: any) => r.server)).toEqual(['registry.example.com']);
        expect(existsSync(join(h.dataDir, 'registries.json'))).toBe(false);
    });

    it('at most 50 entries (409), and a duplicate (also under another spelling of Docker Hub) is 409', async () => {
        const { h, add } = await start();
        writeStore(h, Array.from({ length: MAX_REGISTRIES }, (_, i) => ({ server: `r${i}.example.com`, username: 'u', password: `pw-${i}` })));
        const res = await add(CI);
        expect([res.status, res.body.error]).toEqual([409, 'too many registries (50 at most)']);
        writeStore(h, [{ server: 'docker.io', username: 'u', password: 'p' }]);
        const dup = await add({ ...HUB, server: 'index.docker.io' });
        expect([dup.status, dup.body.error]).toEqual([409, 'registry docker.io already exists']);
    });

    it('a file that cannot be read is a 500 on the admin routes (the logins are not dropped), and pulls go on without it', async () => {
        const logs: string[] = [];
        const { h, get, add, pull } = await start({ logs });
        mkdirSync(pluginDataDir(h), { recursive: true });
        writeFileSync(STORE(h), '{ not json', { mode: 0o600 });
        for (const res of [await get('/admin/registries'), await add(CI)]) expect([res.status, res.body.error]).toEqual([500, 'cannot read the registries file']);
        expect(readFileSync(STORE(h), 'utf8')).toBe('{ not json');
        const op = await pull('busybox:musl');
        expect(op.state).toBe('done');
        expect(pulls(h)[0].auth).toBeUndefined();
        expect(logs.filter((l) => l.includes('registries'))).toHaveLength(1);
    });

    it('simultaneous adds are written one after the other: none is lost, a duplicate is 409', async () => {
        const { h, add } = await start();
        const results = await Promise.all([add(CI), add(GH), add(HUB), add(CI)]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 201, 201, 409]);
        expect(JSON.parse(readFileSync(STORE(h), 'utf8')).registries.map((r: any) => r.server)).toEqual(['docker.io', 'ghcr.io', 'registry.example.com']);
    });
});

describe('stale temporary files', () => {
    it('registries.json.<hex>.tmp files older than an hour are removed when the store starts; newer ones and other files stay', () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qd-store-')));
        try {
            const old = join(dir, 'registries.json.abc123.tmp');
            const fresh = join(dir, 'registries.json.def456.tmp');
            const other = join(dir, 'registries.json.not-hex.tmp');
            for (const f of [old, fresh, other, join(dir, 'registries.json')]) writeFileSync(f, '{}');
            const twoHours = new Date(Date.now() - 2 * 3_600_000);
            utimesSync(old, twoHours, twoHours);
            utimesSync(other, twoHours, twoHours);
            new RegistryStore(dir);
            expect(readdirSync(dir).sort()).toEqual(['registries.json', 'registries.json.def456.tmp', 'registries.json.not-hex.tmp']);
            new RegistryStore(join(dir, 'missing'));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('review hardening', () => {
    it('a write that fails leaves no temporary file behind', () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qd-store-')));
        try {
            const store = new RegistryStore(dir);
            const broken = { server: 'ghcr.io', toJSON: () => { throw new Error('disk full'); } };
            expect(() => (store as unknown as { write(e: unknown[]): void }).write([broken])).toThrow('disk full');
            expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('a line cut at the limit never keeps a secret, whole or the start of one', async () => {
        const secret = 'Sup3r-secret-pass';
        for (const before of [1990, 1995, 1999, 2000]) {
            const script = `printf '%s' "$(head -c ${before} /dev/zero | tr '\\0' x)${secret}"; head -c 5000 /dev/zero | tr '\\0' y; echo; echo done`;
            const res = await runCompose({ argv: ['sh', '-c', script], cwd: tmpdir(), env: { PATH: process.env.PATH }, timeoutMs: 20000, secrets: [secret] });
            expect(res.lines[1]).toBe('done');
            for (let k = 3; k <= secret.length; k++) expect(res.lines[0].includes(secret.slice(0, k)), `${before}: ${secret.slice(0, k)}`).toBe(false);
            expect(res.lines[0].length).toBeLessThanOrEqual(2004);
        }
    });
});

describe('the engine check', () => {
    it('POST /auth gets { username, password, serveraddress } of the normalized server, on the host of the request', async () => {
        const { h, post } = await start();
        h.settings.hosts = { second: { endpoint: h.engine.endpoint } };
        await post('/admin/registries?host=second', { server: 'https://index.docker.io/v1/', username: HUB.username, password: HUB.password }).expect(201);
        expect(h.engine.calls('POST', '/auth').map((r) => r.body)).toEqual([{ username: HUB.username, password: HUB.password, serveraddress: 'docker.io' }]);
    });

    it('a refusal is 400 `login to <server> failed: <engine message>`; a host that cannot be reached keeps its 502', async () => {
        const { h, add, post } = await start();
        const refused = await add({ ...CI, password: 'not-the-password-1' });
        expect([refused.status, refused.body.error]).toEqual([400, 'login to registry.example.com failed: Get "https://registry.example.com/v2/": unauthorized: incorrect username or password']);
        h.settings.hosts = { dead: { endpoint: 'tcp://127.0.0.1:1' } };
        const dead = await post('/admin/registries?host=dead', CI);
        expect([dead.status, dead.body.error]).toEqual([502, 'cannot reach Docker at dead: connection refused']);
    });

    it('an engine message that echoes the password is scrubbed', async () => {
        const { add } = await start({ engine: { failRequests: [{ method: 'POST', path: /^\/auth$/, status: 500, message: `bad credentials for ci:${CI.password} (password ${CI.password})` }] } });
        const res = await add(CI);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('login to registry.example.com failed: bad credentials for ci:*** (password ***)');
    });

    it('test: ok with the engine status, ok false with its message for a refused login (200), 404 for an unknown registry', async () => {
        const { h, add, post } = await start();
        await add(CI).expect(201);
        expect((await post('/admin/registries/registry.example.com/test').expect(200)).body).toEqual({ ok: true, message: 'Login Succeeded' });
        writeStore(h, [{ server: CI.server, username: CI.username, password: 'stored-wrong-3' }]);
        const refused = await post('/admin/registries/registry.example.com/test').expect(200);
        expect(refused.body).toEqual({ ok: false, message: 'Get "https://registry.example.com/v2/": unauthorized: incorrect username or password' });
        expect((await post('/admin/registries/nope.example.com/test')).status).toBe(404);
    });

    it('update checks the new login with the engine and keeps the old one when it is refused', async () => {
        const { h, add, put } = await start();
        await add(CI).expect(201);
        const res = await put('/admin/registries/registry.example.com', { password: 'not-the-password-1' });
        expect(res.status).toBe(400);
        expect(JSON.parse(readFileSync(STORE(h), 'utf8')).registries[0].password).toBe(CI.password);
        // only the password changes: the engine is asked with the stored username
        await put('/admin/registries/registry.example.com', { password: CI.password }).expect(200);
        expect(h.engine.calls('POST', '/auth').at(-1)?.body).toMatchObject({ username: CI.username });
    });

    it('a change is refused in read-only mode, a test is not; the server of a path is normalized', async () => {
        const { h, add, put, del, post, get } = await start();
        await add(CI).expect(201);
        h.settings.readOnly = true;
        expect((await add(GH)).status).toBe(403);
        expect((await put('/admin/registries/registry.example.com', { password: CI.password })).status).toBe(403);
        expect((await del('/admin/registries/registry.example.com')).status).toBe(403);
        expect((await post('/admin/registries/https%3A%2F%2FRegistry.Example.com%2Fv2%2F/test')).body.ok).toBe(true);
        expect((await get('/admin/registries')).status).toBe(200);
    });
});

describe('pulls send the login of the image\'s registry', () => {
    it('X-Registry-Auth of a private registry, of Docker Hub for its images, none for a registry without a login', async () => {
        const { h, add, pull } = await start();
        await add(CI).expect(201);
        await add(HUB).expect(201);
        expect((await pull('registry.example.com/team/app:1.0')).state).toBe('done');
        expect((await pull('acme/private:2')).state).toBe('done');
        expect((await pull('busybox:musl')).state).toBe('done');
        expect((await pull('ghcr.io/octo/none:1')).state).toBe('failed');
        expect(pulls(h)).toEqual([
            { image: 'registry.example.com/team/app:1.0', auth: { username: CI.username, password: CI.password, serveraddress: 'registry.example.com' } },
            { image: 'acme/private:2', auth: { username: HUB.username, password: HUB.password, serveraddress: 'docker.io' } },
            { image: 'busybox:musl', auth: { username: HUB.username, password: HUB.password, serveraddress: 'docker.io' } },
            { image: 'ghcr.io/octo/none:1', auth: undefined },
        ]);
    });

    it('a pull without a login for its registry says what the registry said (and nothing about logins)', async () => {
        const { add, pull } = await start();
        await add(HUB).expect(201);
        const op = await pull('registry.example.com/team/app:1.0');
        expect(op.state).toBe('failed');
        expect(op.error).toBe('Head "https://registry.example.com/v2/team/app/manifests/1.0": unauthorized: authentication required');
    });

    it('stack pulls and the pulls of a container create or edit use the logins too', async () => {
        const { h, add, post, put, get } = await start({ settings: { allowPrivileged: true } });
        await add(HUB).expect(201);
        await add(CI).expect(201);
        const stackPull = await post('/stacks/jobs/pull').expect(202);
        await h.plugin.service.waitOperation(stackPull.body.operation.id);
        expect(pulls(h).map((p) => p.auth?.serveraddress)).toEqual(['docker.io']);
        const created = await post('/admin/containers', { spec: { name: 'private-app', image: 'registry.example.com/team/app:1.0' }, pull: 'always' }).expect(202);
        expect((await h.plugin.service.waitOperation(created.body.operation.id)).state).toBe('done');
        expect(pulls(h).at(-1)).toEqual({ image: 'registry.example.com/team/app:1.0', auth: { username: CI.username, password: CI.password, serveraddress: 'registry.example.com' } });
        const spec = (await get('/admin/containers/toolbox/spec').expect(200)).body.spec;
        const edited = await put('/admin/containers/toolbox', { spec, pull: 'always' }).expect(202);
        await h.plugin.service.waitOperation(edited.body.operation.id);
        expect(pulls(h).at(-1)?.auth?.serveraddress).toBe('docker.io');
    });

    it('a removed login is no longer sent', async () => {
        const { h, add, del, pull } = await start();
        await add(HUB).expect(201);
        await del('/admin/registries/docker.io').expect(200);
        await pull('busybox:musl');
        expect(pulls(h)[0].auth).toBeUndefined();
    });
});

describe('compose gets the logins as DOCKER_CONFIG', () => {
    const upCall = (h: DockerHarness) => h.composeCalls().find((c) => c.args.includes('up'))!;

    it('up runs with DOCKER_CONFIG=<private folder>/docker holding config.json (0600, in a 0700 folder), removed with the private folder; no other compose call gets it', async () => {
        const { h, add, post } = await start();
        await add(CI).expect(201);
        await add(HUB).expect(201);
        const res = await post('/admin/stacks/analytics/up', {}).expect(202);
        expect((await h.plugin.service.waitOperation(res.body.operation.id)).state).toBe('done');
        const calls = h.composeCalls();
        const up = calls.find((c) => c.args.includes('up'))!;
        const folder = up.records['docker-config'];
        expect(folder).toMatch(/\/tmp\/c-[A-Za-z0-9]+\/docker$/);
        expect(folder.startsWith(join(h.dataDir, 'plugin-data', 'docker', 'tmp'))).toBe(true);
        expect(up.records['docker-config-mode']).toBe('-rw-------');
        expect(up.records['docker-config-folder-mode']).toBe('drwx------');
        // the fake decodes each auth and shows user:***; the real content has the base64 of user:password
        expect(up.records['docker-config-content']).toBe('{"auths":{"https://index.docker.io/v1/":{"auth":"hubuser:***"},"registry.example.com":{"auth":"ci:***"}}}');
        expect(existsSync(folder)).toBe(false);
        expect(existsSync(join(folder, '..'))).toBe(false);
        expect(calls.length).toBeGreaterThan(2);
        for (const call of calls.filter((c) => c !== up)) expect(call.records['docker-config']).toBeUndefined();
    });

    it('the server\'s own DOCKER_CONFIG never reaches compose, and without a login there is none either', async () => {
        const { h, post } = await start();
        const previous = process.env.DOCKER_CONFIG;
        process.env.DOCKER_CONFIG = '/server/own/docker';
        try {
            h.settings.composeEnv = ['FAKE_COMPOSE_LOG', 'DOCKER_CONFIG'];
            const res = await post('/admin/stacks/analytics/up', {}).expect(202);
            await h.plugin.service.waitOperation(res.body.operation.id);
        } finally {
            if (previous === undefined) delete process.env.DOCKER_CONFIG;
            else process.env.DOCKER_CONFIG = previous;
        }
        expect(upCall(h).records['docker-config']).toBeUndefined();
    });

    it('the config.json is made for every up from the logins of that moment', async () => {
        const { h, add, post, del } = await start();
        await add(GH).expect(201);
        const first = await post('/admin/stacks/analytics/up', {}).expect(202);
        await h.plugin.service.waitOperation(first.body.operation.id);
        await del('/admin/registries/ghcr.io').expect(200);
        await add(CI).expect(201);
        const second = await post('/admin/stacks/analytics/up', {}).expect(202);
        await h.plugin.service.waitOperation(second.body.operation.id);
        const contents = h.composeCalls().filter((c) => c.args.includes('up')).map((c) => c.records['docker-config-content']);
        expect(contents).toEqual(['{"auths":{"ghcr.io":{"auth":"octo:***"}}}', '{"auths":{"registry.example.com":{"auth":"ci:***"}}}']);
    });

    it('the server user\'s docker plugins stay findable: cli-plugins in the private folder links to $HOME/.docker/cli-plugins when it exists', async () => {
        const home = realpathSync(mkdtempSync(join(tmpdir(), 'qd-home-')));
        const previous = process.env.HOME;
        process.env.HOME = home;
        try {
            const { h, add, post } = await start();
            await add(CI).expect(201);
            const run = async () => {
                const res = await post('/admin/stacks/analytics/up', {}).expect(202);
                await h.plugin.service.waitOperation(res.body.operation.id);
                return h.composeCalls().filter((c) => c.args.includes('up')).at(-1)!;
            };
            expect((await run()).records['docker-config-plugins']).toBeUndefined();
            mkdirSync(join(home, '.docker', 'cli-plugins'), { recursive: true });
            const linked = await run();
            expect(linked.records['docker-config-plugins']).toBe(join(home, '.docker', 'cli-plugins'));
            // the link lived in the private folder, which is gone, and the user's folder is untouched
            expect(existsSync(linked.records['docker-config'])).toBe(false);
            expect(existsSync(join(home, '.docker', 'cli-plugins'))).toBe(true);
        } finally {
            if (previous === undefined) delete process.env.HOME;
            else process.env.HOME = previous;
            rmSync(home, { recursive: true, force: true });
        }
    });

    it('the compose output of a run with logins is blanked of every stored password: clear, base64 of the password and of user:password', async () => {
        const { h, add, post } = await start();
        await add(CI).expect(201);
        await add(HUB).expect(201);
        mkdirSync(join(h.composeRoot, 'leak-demo'));
        writeFileSync(join(h.composeRoot, 'leak-demo', 'compose.yaml'), 'services:\n  web:\n    image: busybox:musl\n');
        const res = await post('/admin/stacks/leak-demo/up', {}).expect(202);
        const op = await h.plugin.service.waitOperation(res.body.operation.id);
        expect(op.state).toBe('done');
        const shown = JSON.stringify({ log: op.log, message: op.message });
        expect(shown).toContain('***');
        for (const l of [CI, HUB]) for (const secret of [l.password, Buffer.from(l.password).toString('base64'), Buffer.from(`${l.username}:${l.password}`).toString('base64')]) expect(shown.includes(secret), secret).toBe(false);
        // the fake echoed them: without the plugin's redaction they would be there
        expect(readFileSync(join(h.composeRoot, '.compose-calls.log'), 'utf8')).not.toContain(CI.password);
    });

    it('a failed up leaves no private folder (and so no config.json) behind', async () => {
        const { h, add, post } = await start();
        await add(CI).expect(201);
        mkdirSync(join(h.composeRoot, 'fail-demo'));
        writeFileSync(join(h.composeRoot, 'fail-demo', 'compose.yaml'), 'services:\n  web:\n    image: busybox:musl\n');
        const res = await post('/admin/stacks/fail-demo/up', {}).expect(202);
        const op = await h.plugin.service.waitOperation(res.body.operation.id);
        expect([op.state, op.error]).toEqual(['failed', 'compose exited with code 1']);
        expect(upCall(h).records['docker-config-content']).toBe('{"auths":{"registry.example.com":{"auth":"ci:***"}}}');
        const tmp = join(pluginDataDir(h), 'tmp');
        expect(existsSync(tmp) ? readdirSync(tmp) : []).toEqual([]);
    });
});

describe('audit', () => {
    const entries = (h: DockerHarness) => h.audit.filter((e) => e.event.startsWith('docker.registry.')).map((e) => ({ event: e.event, target: e.target, user: e.username, properties: e.properties, details: e.details }));

    it('add, update, test and remove record server and username (and ok of a test), with the host', async () => {
        const { h, add, put, post, del } = await start();
        await add(CI).expect(201);
        await put('/admin/registries/registry.example.com', { password: CI.password }).expect(200);
        await post('/admin/registries/registry.example.com/test').expect(200);
        await del('/admin/registries/registry.example.com').expect(200);
        expect(entries(h)).toEqual([
            { event: 'docker.registry.add', target: 'docker:local/registry/registry.example.com', user: 'anonymous', properties: { host: 'local', server: CI.server, username: 'ci' }, details: 'add the login to registry registry.example.com' },
            { event: 'docker.registry.update', target: 'docker:local/registry/registry.example.com', user: 'anonymous', properties: { host: 'local', server: CI.server, username: 'ci' }, details: 'update the login to registry registry.example.com' },
            { event: 'docker.registry.test', target: 'docker:local/registry/registry.example.com', user: 'anonymous', properties: { host: 'local', server: CI.server, username: 'ci', ok: true }, details: 'test the login to registry registry.example.com' },
            { event: 'docker.registry.remove', target: 'docker:local/registry/registry.example.com', user: 'anonymous', properties: { host: 'local', server: CI.server, username: 'ci' }, details: 'remove the login to registry registry.example.com' },
        ]);
    });

    it('a refused login, a duplicate, a limit and read-only mode are recorded with the error; a refused test is ok false', async () => {
        const { h, add, put, post } = await start();
        await add({ ...CI, password: 'not-the-password-1' }).expect(400);
        await add(CI).expect(201);
        await add(CI).expect(409);
        await put('/admin/registries/registry.example.com', { username: 'someone-else' }).expect(400);
        writeStore(h, [{ server: CI.server, username: CI.username, password: 'stored-wrong-3' }]);
        await post('/admin/registries/registry.example.com/test').expect(200);
        h.settings.readOnly = true;
        await add(GH).expect(403);
        const loginFailed = 'login to registry.example.com failed: Get "https://registry.example.com/v2/": unauthorized: incorrect username or password';
        expect(entries(h).map((e) => [e.event, e.properties.error ?? e.properties.ok])).toEqual([
            ['docker.registry.add', loginFailed],
            ['docker.registry.add', undefined],
            ['docker.registry.add', 'registry registry.example.com already exists'],
            ['docker.registry.update', loginFailed],
            ['docker.registry.test', false],
            ['docker.registry.add', 'the Docker plugin is read-only'],
        ]);
    });
});

describe('the commands', () => {
    const run = async (h: DockerHarness, line: string, answers: Record<string, string | { cancelled: true }> = {}) => {
        const result = await runInteractive(h.cli, line, (p) => {
            const a = answers[p.message];
            return a === undefined ? { cancelled: true } : typeof a === 'string' ? { value: a } : a;
        });
        return result;
    };

    it('docker login asks the user name and the password (a password prompt), checks the login and adds it', async () => {
        const { h, get } = await start();
        const r = await run(h, 'docker login https://Registry.Example.com/v2/', { Username: 'ci', Password: CI.password });
        expect(r.prompts.map((p) => [p.kind, p.message])).toEqual([['input', 'Username'], ['password', 'Password']]);
        expect(r.plain).toBe('Logged in to registry.example.com as ci');
        expect(r.exitCode).toBe(0);
        expect((await get('/admin/registries')).body.registries.map((x: any) => [x.server, x.username])).toEqual([['registry.example.com', 'ci']]);
    });

    it('--username skips the first prompt; a second login updates the entry', async () => {
        const { h, get } = await start();
        await run(h, 'docker login registry.example.com --username ci', { Password: CI.password });
        const again = await run(h, 'docker login registry.example.com --username ci', { Password: CI.password });
        expect(again.prompts.map((p) => p.kind)).toEqual(['password']);
        expect(again.plain).toBe('Logged in to registry.example.com as ci');
        expect((await get('/admin/registries')).body.registries).toHaveLength(1);
        expect(h.audit.filter((e) => e.event.startsWith('docker.registry.')).map((e) => e.event)).toEqual(['docker.registry.add', 'docker.registry.update']);
    });

    it('a refused login is `Error: login to <server> failed: ...` (exit 1) and nothing is saved; a cancelled prompt is a required value', async () => {
        const { h, get } = await start();
        const refused = await run(h, 'docker login registry.example.com', { Username: 'ci', Password: 'not-the-password-1' });
        expect([refused.exitCode, refused.plain]).toEqual([1, 'Error: login to registry.example.com failed: Get "https://registry.example.com/v2/": unauthorized: incorrect username or password']);
        const noUser = await run(h, 'docker login registry.example.com');
        expect([noUser.exitCode, noUser.plain]).toEqual([1, 'Error: a username is required']);
        const noPassword = await run(h, 'docker login registry.example.com', { Username: 'ci' });
        expect([noPassword.exitCode, noPassword.plain]).toEqual([1, 'Error: a password is required']);
        expect((await get('/admin/registries')).body.registries).toEqual([]);
    });

    it('docker logout confirms; declined is `Not removed.`', async () => {
        const { h, add, get } = await start();
        await add(CI).expect(201);
        const declined = await run(h, 'docker logout registry.example.com', { 'Remove the login to registry.example.com?': { cancelled: true } });
        expect([declined.exitCode, declined.plain]).toEqual([0, 'Not removed.']);
        expect((await get('/admin/registries')).body.registries).toHaveLength(1);
        const yes = await runInteractive(h.cli, 'docker logout registry.example.com', () => ({ value: true }));
        expect([yes.exitCode, yes.plain]).toEqual([0, 'Removed the login to registry.example.com']);
        expect((await get('/admin/registries')).body.registries).toEqual([]);
    });
});

describe('the password is nowhere', () => {
    /** Every text a password could be found in: the encodings compose and the engine receive it in count as the password. */
    const needles = (): string[] => {
        const out: string[] = [];
        for (const [server, login] of Object.entries(FIXTURE_LOGINS)) {
            out.push(login.password, Buffer.from(`${login.username}:${login.password}`).toString('base64'), Buffer.from(JSON.stringify({ username: login.username, password: login.password, serveraddress: server })).toString('base64url'));
        }
        for (const pw of ALL_PASSWORDS) out.push(pw, Buffer.from(pw).toString('base64'), encodeURIComponent(pw));
        return Array.from(new Set(out.filter(Boolean)));
    };

    it('not in an answer, an error text, an operation, an event, a log, an audit entry or a command output of any registry scenario; the store is the only place', async () => {
        const logs: string[] = [];
        const { h } = await (async () => {
            const s = await start({ logs, settings: { composeEnv: ['FAKE_COMPOSE_LOG', 'FAKE_COMPOSE_DOWN_MARKER'] } });
            return s;
        })();
        const seen: string[] = [];
        const record = (label: string, res: request.Response) => void seen.push(`${label} ${res.status} ${JSON.stringify(res.body)} ${res.text}`);
        const api = (path: string) => `${DOCKER}${path}`;
        const call = async (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: unknown) => {
            const req = request(h.cli.app)[method](api(path));
            const res = await (body === undefined ? req : req.send(body as object));
            record(`${method} ${path}`, res);
            return res;
        };
        const wrong = ['not-the-password-1', 'p-unknown-2', 'stored-wrong-3', 'long-password-4'];
        // adds: good, refused (wrong, unknown registry), duplicates, invalid
        await call('post', '/admin/registries', CI);
        await call('post', '/admin/registries', CI);
        await call('post', '/admin/registries', { ...GH, password: wrong[0] });
        await call('post', '/admin/registries', { server: 'other.example.org', username: 'u', password: wrong[1] });
        await call('post', '/admin/registries', { ...GH, password: `${wrong[3]}${'x'.repeat(4082)}` });
        await call('post', '/admin/registries', { ...GH, password: `${wrong[0]}\u0007` });
        await call('post', '/admin/registries', GH);
        await call('post', '/admin/registries', HUB);
        // updates, tests, lists
        await call('put', '/admin/registries/ghcr.io', { password: wrong[0] });
        await call('put', '/admin/registries/ghcr.io', { password: GH.password });
        await call('post', '/admin/registries/ghcr.io/test');
        writeStore(h, [{ server: CI.server, username: CI.username, password: wrong[2] }, { server: GH.server, username: GH.username, password: GH.password }, { server: HUB.server, username: HUB.username, password: HUB.password }]);
        await call('post', '/admin/registries/registry.example.com/test');
        await call('get', '/admin/registries');
        // pulls with and without the right login, a stack pull, a compose up, the lists that show operations
        for (const image of ['registry.example.com/team/app:1.0', 'acme/private:2', 'busybox:musl']) {
            const res = await call('post', '/images/pull', { image });
            await h.plugin.service.waitOperation(res.body.operation.id);
        }
        const up = await call('post', '/admin/stacks/analytics/up', {});
        await h.plugin.service.waitOperation(up.body.operation.id);
        await call('get', '/operations');
        for (const id of ['op-1', 'op-2', 'op-3', 'op-4']) await call('get', `/operations/${id}`);
        // the commands (prompts answered, wrong and right)
        for (const [line, answers] of [
            ['docker login registry.example.com', { Username: 'ci', Password: wrong[0] }],
            ['docker login registry.example.com', { Username: 'ci', Password: CI.password }],
            ['docker registries', {}],
        ] as Array<[string, Record<string, string>]>) {
            const r = await runInteractive(h.cli, line, (p) => ({ value: answers[p.message] ?? '' }));
            seen.push(`${line} ${r.exitCode} ${JSON.stringify(r.blocks)} ${r.plain}`);
        }
        const cmd = await request(h.cli.app).post('/api/v1/qcli/execute').send({ command: 'docker', chainCommands: ['registries'], rawCommand: 'docker registries --json', positionals: [], args: { json: true }, outputVersion: 2 });
        seen.push(JSON.stringify(cmd.body));
        await call('delete', '/admin/registries/ghcr.io');
        await call('delete', '/admin/registries/ghcr.io');

        const everything = [...seen, JSON.stringify(h.audit), JSON.stringify(h.events), logs.join('\n'), JSON.stringify(h.composeCalls())].join('\n');
        // the engine saw the passwords (it is the one that checks them): that is the control of this test
        expect(JSON.stringify(h.engine.requests)).toContain(CI.password);
        expect(readFileSync(STORE(h), 'utf8')).toContain(HUB.password);
        for (const needle of needles()) expect(everything.includes(needle), `found ${needle.slice(0, 8)}… in the output`).toBe(false);
    }, 60_000);

    it('not in the expected files of the scenarios (a password of a request body is written ***)', async () => {
        const rest = await buildRestAnswers();
        const commands = await buildCommandTranscripts();
        const texts = [...Object.values(rest), commands.v1, commands.v2];
        expect(Object.keys(rest).filter((k) => k.startsWith('registry-')).length).toBeGreaterThan(30);
        for (const needle of needles()) for (const text of texts) expect(text.includes(needle), `found ${needle.slice(0, 8)}… in an expected file`).toBe(false);
        expect(rest['registry-add.json']).toContain('\\"password\\":\\"***\\"');
    }, 300_000);
});
