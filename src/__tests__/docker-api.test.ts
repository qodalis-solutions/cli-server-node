/**
 * The Docker plugin's REST API (`/api/v1/qcli/docker`) against the fake engine of the fixtures: every route, the
 * shapes, every error status, hide / protect / read-only, container references, unknown and unreachable hosts.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { createServer, request as httpRequest } from 'http';
import type { AddressInfo } from 'net';
import { basename, join } from 'path';
import type { DockerSettings } from '@qodalis/cli-server-plugin-docker';
import { DOCKER, startDocker, until, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';

const harnesses: DockerHarness[] = [];
afterEach(async () => {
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
        del: (path: string) => request(h.cli.app).delete(api(path)),
    };
}

const WEB = 'aa11bb2'; // an id prefix of `web`

describe('docker API: reads', () => {
    it('GET /hosts probes every host: version and counts of a reachable one, the 502 text of an unreachable one', async () => {
        const { h, get } = await start();
        h.settings.hosts = { remote: { endpoint: 'tcp://127.0.0.1:1' } };
        const res = await get('/hosts').expect(200);
        expect(res.body.readOnly).toBe(false);
        expect(res.body.hosts[0]).toEqual({ name: 'local', endpoint: h.engine.endpoint, default: true, reachable: true, version: '27.4.1', containers: 8, running: 6 });
        expect(res.body.hosts[1]).toMatchObject({ name: 'remote', endpoint: 'tcp://127.0.0.1:1', default: false, reachable: false });
        expect(res.body.hosts[1].error).toBe('cannot reach Docker at remote: connection refused');
    });

    it('GET /hosts leaves out invalid host entries and shows no credentials', async () => {
        const { h, get } = await start();
        h.settings.hosts = { 'Bad Name': { endpoint: 'tcp://a:2375' }, local: { endpoint: 'tcp://b:2375' }, ok: { endpoint: 'https://user:pw@127.0.0.1:1/', tlsKey: '/secret/key.pem' }, noend: {} as any };
        const res = await get('/hosts').expect(200);
        expect(res.body.hosts.map((x: any) => x.name)).toEqual(['local', 'ok']);
        expect(res.body.hosts[1].endpoint).toBe('https://127.0.0.1:1');
        expect(JSON.stringify(res.body)).not.toContain('key.pem');
        expect(JSON.stringify(res.body)).not.toContain('pw');
    });

    it('GET /info and /df', async () => {
        const { get } = await start();
        expect((await get('/info').expect(200)).body).toEqual({
            host: 'local', version: '27.4.1', apiVersion: '1.47', os: 'Ubuntu 24.04.1 LTS', kernel: '6.8.0-49-generic', arch: 'x86_64', cpus: 4, memoryBytes: 8348286976, name: 'docker-host',
            storageDriver: 'overlay2', rootDir: '/var/lib/docker', containers: { total: 8, running: 6, paused: 1, stopped: 1 }, images: 8,
        });
        const df = (await get('/df').expect(200)).body;
        expect(df.host).toBe('local');
        expect(df.images).toEqual({ count: 8, sizeBytes: 1203500000, reclaimableBytes: 311500000 });
        expect(df.containers.count).toBe(8);
        expect(df.volumes).toEqual({ count: 5, sizeBytes: 289406976, reclaimableBytes: 5242880 });
        expect(df.buildCache).toEqual({ count: 3, sizeBytes: 36700160, reclaimableBytes: 26214400 });
    });

    it('GET /events: newest first, the last hour by default, since and limit, the hidden container\'s events left out', async () => {
        const { h, get } = await start({ settings: { hide: ['internal-*'] } });
        const res = await get('/events').expect(200);
        expect(res.body.events.map((e: any) => `${e.type}:${e.action}:${e.name}`)).toEqual([
            'container:health_status: unhealthy:scheduler',
            'container:die:worker',
            'container:start:worker',
            'network:create:jobs_default',
            'image:pull:nginx',
        ]);
        expect(res.body.events[0]).toEqual({ time: '2026-12-04T10:14:00Z', type: 'container', action: 'health_status: unhealthy', id: expect.any(String), name: 'scheduler', attributes: expect.objectContaining({ image: 'shop/jobs:2.3' }) });
        expect(h.engine.calls('GET', '/events')[0].query).toEqual({ since: '1735898100'.replace('1735898100', String(Math.floor(Date.parse('2026-12-04T09:15:00Z') / 1000))), until: String(Math.floor(Date.parse('2026-12-04T10:15:00Z') / 1000)) });
        expect((await get('/events?since=86400').expect(200)).body.events).toHaveLength(6);
        expect((await get('/events?limit=2').expect(200)).body.events).toHaveLength(2);
        for (const bad of ['since=0', 'since=86401', 'since=x', 'limit=0', 'limit=1001']) expect((await get(`/events?${bad}`)).status).toBe(400);
    });

    it('GET /containers: sorted by name, running only with all=false, a stack, the shape, hidden and protected', async () => {
        const { get } = await start({ settings: { hide: ['internal-*'], protect: ['postgres*'] } });
        const all = (await get('/containers').expect(200)).body;
        expect(all.host).toBe('local');
        expect(all.containers.map((c: any) => c.name)).toEqual(['cache', 'db', 'postgres-prod', 'scheduler', 'toolbox', 'web', 'worker']);
        const web = all.containers.find((c: any) => c.name === 'web');
        expect(web).toMatchObject({
            shortId: 'aa11bb223eda', image: 'nginx:1.27', state: 'running', status: 'Up 2 hours (healthy)', health: 'healthy', createdAt: '2026-12-04T08:00:00Z', stack: 'shop', service: 'web', protected: false,
            ports: [{ ip: '0.0.0.0', private: 80, public: 8080, type: 'tcp' }, { ip: '::', private: 80, public: 8080, type: 'tcp' }],
        });
        expect(web.id).toHaveLength(64);
        expect(web.imageId).toMatch(/^sha256:/);
        expect(all.containers.find((c: any) => c.name === 'postgres-prod').protected).toBe(true);
        expect(all.containers.find((c: any) => c.name === 'scheduler').health).toBe('unhealthy');
        expect(all.containers.find((c: any) => c.name === 'db').ports).toEqual([{ private: 5432, type: 'tcp' }]);
        expect(all.containers.find((c: any) => c.name === 'toolbox').stack).toBeNull();
        const running = (await get('/containers?all=false').expect(200)).body.containers.map((c: any) => c.name);
        expect(running).toEqual(['cache', 'db', 'postgres-prod', 'scheduler', 'toolbox', 'web']);
        expect((await get('/containers?stack=jobs').expect(200)).body.containers.map((c: any) => c.name)).toEqual(['scheduler', 'worker']);
        expect((await get('/containers?all=maybe')).status).toBe(400);
    });

    it('GET /containers/:id by name, full id, id prefix; a prefix of two is 400, a short prefix and an unknown name are 404', async () => {
        const { get } = await start();
        const byName = (await get('/containers/web').expect(200)).body;
        const byId = (await get(`/containers/${byName.container.id}`).expect(200)).body;
        const byPrefix = (await get(`/containers/${WEB}`).expect(200)).body;
        expect(byId.container.name).toBe('web');
        expect(byPrefix.container.name).toBe('web');
        expect((await get('/containers/aa11bb')).body).toEqual({ error: 'more than one container matches aa11bb' });
        expect((await get('/containers/aa11bb')).status).toBe(400);
        expect((await get('/containers/aa')).body).toEqual({ error: 'no such container: aa' });
        expect((await get('/containers/nope')).status).toBe(404);
        // not every hex word is a prefix: a name wins, a 2-character prefix is not enough
        expect((await get('/containers/a1')).status).toBe(404);
    });

    it('GET /containers/:id detail: command, masked environment, mounts, networks, restart policy, times', async () => {
        const { get } = await start();
        const db = (await get('/containers/db').expect(200)).body.container;
        expect(db).toMatchObject({
            name: 'db', command: ['docker-entrypoint.sh', 'postgres'], restartPolicy: 'always', startedAt: '2026-12-04T08:00:03Z', finishedAt: null, exitCode: 0, restartCount: 0, platform: 'linux',
            mounts: [{ type: 'volume', source: 'shop_pgdata', destination: '/var/lib/postgresql/data', rw: true }],
            networks: [{ name: 'shop_default', ip: '172.20.0.3', gateway: '172.20.0.1', mac: '02:42:ac:11:00:02' }],
        });
        expect(db.env).toEqual(['POSTGRES_USER=shop', 'POSTGRES_PASSWORD=••••••', 'PGDATA=/var/lib/postgresql/data']);
        const web = (await get('/containers/web').expect(200)).body.container;
        expect(web.env).toContain('API_TOKEN=••••••');
        expect(web.mounts[0]).toEqual({ type: 'bind', source: '/srv/shop/nginx.conf', destination: '/etc/nginx/nginx.conf', rw: false });
        const scheduler = (await get('/containers/scheduler').expect(200)).body.container;
        expect(scheduler.restartPolicy).toBe('on-failure:3');
        expect(scheduler.restartCount).toBe(2);
        expect(scheduler.env).toEqual(['JOBS_QUEUE=default', 'DB_PASSWORD=••••••', 'SECRET_KEY_BASE=••••••']);
        const worker = (await get('/containers/worker').expect(200)).body.container;
        expect(worker).toMatchObject({ state: 'exited', exitCode: 1, finishedAt: '2026-12-04T10:12:00Z', restartPolicy: 'no' });
        expect(JSON.stringify((await get('/containers/postgres-prod')).body)).not.toContain('prodpass');
    });

    it('GET /containers/:id/logs: oldest first with the engine\'s time fraction, tail, since, timestamps; a TTY container is all stdout', async () => {
        const { get } = await start();
        const res = (await get('/containers/web/logs').expect(200)).body;
        expect(res.host).toBe('local');
        expect(res.lines).toEqual([
            { stream: 'stdout', time: '2026-12-04T10:00:01.123456789Z', text: '/docker-entrypoint.sh: Configuration complete; ready for start up' },
            { stream: 'stdout', time: '2026-12-04T10:05:12.000000001Z', text: '172.20.0.1 - - "GET / HTTP/1.1" 200 615' },
            { stream: 'stderr', time: '2026-12-04T10:07:30.500000000Z', text: '2026/12/04 10:07:30 [warn] 29#29: upstream server temporarily disabled' },
            { stream: 'stdout', time: '2026-12-04T10:10:45.250000000Z', text: '172.20.0.1 - - "GET /health HTTP/1.1" 200 2' },
        ]);
        expect((await get('/containers/web/logs?tail=2').expect(200)).body.lines).toHaveLength(2);
        expect((await get('/containers/web/logs?since=2026-12-04T10:06:00Z').expect(200)).body.lines).toHaveLength(2);
        const plain = (await get('/containers/web/logs?timestamps=false&tail=1').expect(200)).body.lines;
        expect(plain).toEqual([{ stream: 'stdout', text: '172.20.0.1 - - "GET /health HTTP/1.1" 200 2' }]);
        expect((await get('/containers/toolbox/logs').expect(200)).body.lines.map((l: any) => l.stream)).toEqual(['stdout', 'stdout']);
        for (const bad of ['tail=0', 'tail=2001', 'tail=x', 'since=yesterday', 'timestamps=maybe']) expect((await get(`/containers/web/logs?${bad}`)).status).toBe(400);
        expect((await get('/containers/nope/logs')).status).toBe(404);
    });

    it('GET /stats: the running containers by default, ids, CPU over the two samples, memory without the cache', async () => {
        const { get } = await start({ settings: { hide: ['internal-*'] } });
        const res = (await get('/stats').expect(200)).body;
        expect(res.at).toBe('2026-12-04T10:15:00Z');
        expect(res.stats.map((s: any) => s.name)).toEqual(['db', 'postgres-prod', 'scheduler', 'toolbox', 'web']);
        const web = res.stats.find((s: any) => s.name === 'web');
        expect(web).toEqual({
            id: expect.any(String), name: 'web', cpuPercent: 50, memoryBytes: 50331648, memoryLimitBytes: 536870912, memoryPercent: 9.38, netRxBytes: 1500, netTxBytes: 2600,
            blockReadBytes: 4096, blockWriteBytes: 8192, pids: 5,
        });
        expect(res.stats.find((s: any) => s.name === 'scheduler').cpuPercent).toBe(0);
        const some = (await get('/stats?ids=web,db').expect(200)).body.stats.map((s: any) => s.name);
        expect(some).toEqual(['db', 'web']);
        expect((await get('/stats?ids=internal-agent')).status).toBe(404);
        expect((await get('/stats?ids=cache')).status).toBe(409);
    });

    it('GET /images: newest first, tags, containers using them, dangling', async () => {
        const { get } = await start();
        const images = (await get('/images').expect(200)).body.images;
        expect(images.map((i: any) => i.tags[0] ?? '<dangling>')).toEqual(['shop/jobs:2.3', 'postgres:17', 'nginx:1.27', 'qodalis/agent:1', 'redis:7', '<dangling>', 'alpine:3.20', 'busybox:musl']);
        expect(images[0]).toMatchObject({ tags: ['shop/jobs:2.3'], sizeBytes: 88000000, createdAt: '2026-12-03T16:45:00Z', containers: 2, dangling: false });
        expect(images.find((i: any) => i.dangling)).toMatchObject({ tags: [], containers: 0, sizeBytes: 310000000 });
        expect(images.find((i: any) => i.tags[0] === 'postgres:17').containers).toBe(2);
        expect(images[0].shortId).toHaveLength(12);
    });

    it('GET /stacks and /stacks/:name', async () => {
        const { h, get } = await start();
        const stacks = (await get('/stacks').expect(200)).body.stacks;
        const root = h.composeRoot; // the fixtures' /srv, a real folder
        expect(stacks).toEqual([
            { name: 'analytics', state: 'down', containers: 0, running: 0, services: [], workingDir: `${root}/analytics`, configFiles: [`${root}/analytics/compose.yaml`], composeFile: `${root}/analytics/compose.yaml`, editable: true },
            { name: 'jobs', state: 'partial', containers: 2, running: 1, services: ['scheduler', 'worker'], workingDir: '/srv/jobs', configFiles: [`${root}/jobs/compose.yaml`, `${root}/jobs/compose.override.yaml`], composeFile: null, editable: false, reason: `the compose file of stack jobs is outside the compose folders (composeRoots): ${root}/jobs/compose.yaml` },
            { name: 'shop', state: 'partial', containers: 3, running: 2, services: ['cache', 'db', 'web'], workingDir: '/srv/shop', configFiles: [`${root}/shop/docker-compose.yml`], composeFile: `${root}/shop/docker-compose.yml`, editable: true },
        ]);
        const shop = (await get('/stacks/shop').expect(200)).body;
        expect(shop.stack.name).toBe('shop');
        expect(shop.containers.map((c: any) => c.name)).toEqual(['cache', 'db', 'web']);
        // a TCP host: the label is not read, but the file of the root's sub-folder is found by the rule
        expect(shop.composeFile).toEqual({ path: `${h.composeRoot}/shop/docker-compose.yml`, content: expect.stringContaining('image: nginx:1.27') });
        expect((await get('/stacks/none')).body).toEqual({ error: 'no such stack: none' });
        expect((await get('/stacks/none')).status).toBe(404);
    });

    it('GET /stacks/:name on a unix socket reads the compose file (the first of the labels) when it is under a composeRoot; an unreadable one is null', async () => {
        const { h, get } = await start({ unix: true });
        const shop = (await get('/stacks/shop').expect(200)).body;
        expect(shop.composeFile.path).toBe(`${h.composeRoot}/shop/docker-compose.yml`);
        expect(shop.composeFile.content).toContain('image: nginx:1.27');
        expect((await get('/stacks/jobs').expect(200)).body.composeFile).toBeNull();
        // no composeRoots, no file; a root that does not exist is no root
        h.settings.composeRoots = [];
        expect((await get('/stacks/shop').expect(200)).body.composeFile).toBeNull();
        h.settings.composeRoots = [join(h.composeRoot, 'nope')];
        expect((await get('/stacks/shop').expect(200)).body.composeFile).toBeNull();
    });

    describe('the compose label is never trusted (it names the file to read)', () => {
        const outside: string[] = [];
        afterEach(() => {
            for (const d of outside.splice(0)) rmSync(d, { recursive: true, force: true });
        });
        const folder = () => {
            const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qd-out-')));
            outside.push(dir);
            return dir;
        };
        const composeOf = async (label: string, settings: Partial<DockerSettings> = {}) => {
            const { h, get } = await start({ unix: true, engine: { configFilesLabel: label }, settings });
            return { h, file: (await get('/stacks/shop').expect(200)).body.composeFile };
        };

        it('/proc files, relative paths, other extensions and a missing file are null', async () => {
            const root = folder();
            for (const label of ['/proc/self/environ', '../.env', 'docker-compose.yml', `${root}/.env`, `${root}/missing.yml`, '/etc/passwd']) {
                expect((await composeOf(label, { composeRoots: [root, '/proc', '/etc'] })).file, label).toBeNull();
            }
        });

        it('a path that leaves the root through .. or a symlink is null, whatever its name', async () => {
            const root = folder();
            const other = folder();
            writeFileSync(join(other, 'secret.yml'), 'password: hunter2\n');
            symlinkSync(join(other, 'secret.yml'), join(root, 'link.yml'));
            symlinkSync(other, join(root, 'dir'));
            for (const label of [join(other, 'secret.yml'), `${root}/../${basename(other)}/secret.yml`, join(root, 'link.yml'), join(root, 'dir', 'secret.yml')]) {
                expect((await composeOf(label, { composeRoots: [root] })).file, label).toBeNull();
            }
        });

        it('a regular file in a folder directly under a root is read; a file over 256 KB or a folder is not; a file directly in the root or one level deeper is not', async () => {
            const root = folder();
            mkdirSync(join(root, 'app'));
            writeFileSync(join(root, 'app', 'ok.yml'), 'services: {}\n');
            writeFileSync(join(root, 'app', 'big.yaml'), 'x'.repeat(256 * 1024 + 1));
            mkdirSync(join(root, 'app', 'dir.yml'));
            writeFileSync(join(root, 'top.yml'), 'services: {}\n'); // the folder of the file is the root itself
            mkdirSync(join(root, 'app', 'deeper'));
            writeFileSync(join(root, 'app', 'deeper', 'deep.yml'), 'services: {}\n');
            expect((await composeOf(join(root, 'app', 'ok.yml'), { composeRoots: [root] })).file).toEqual({ path: join(root, 'app', 'ok.yml'), content: 'services: {}\n' });
            expect((await composeOf(join(root, 'app', 'big.yaml'), { composeRoots: [root] })).file).toBeNull();
            expect((await composeOf(join(root, 'app', 'dir.yml'), { composeRoots: [root] })).file).toBeNull();
            expect((await composeOf(join(root, 'top.yml'), { composeRoots: [root] })).file).toBeNull();
            expect((await composeOf(join(root, 'app', 'deeper', 'deep.yml'), { composeRoots: [root] })).file).toBeNull();
            // a root given through a symlink is compared by its real path; the sibling folder with the same prefix is not inside
            const sibling = `${root}-x`;
            mkdirSync(sibling);
            outside.push(sibling);
            writeFileSync(join(sibling, 'a.yml'), 'a: 1\n');
            expect((await composeOf(join(sibling, 'a.yml'), { composeRoots: [root] })).file).toBeNull();
        });
    });

    it('GET /volumes and /volumes/:name: in use, stack, 404', async () => {
        const { get } = await start();
        const volumes = (await get('/volumes').expect(200)).body.volumes;
        expect(volumes.map((v: any) => [v.name, v.inUse])).toEqual([['jobs_state', false], ['old_data', false], ['prod_pgdata', true], ['shop_cache', true], ['shop_pgdata', true]]);
        expect(volumes[4]).toEqual({
            name: 'shop_pgdata', driver: 'local', mountpoint: '/var/lib/docker/volumes/shop_pgdata/_data', createdAt: '2026-12-04T08:00:00Z',
            labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.volume': 'pgdata' }, stack: 'shop', inUse: true,
        });
        expect((await get('/volumes/old_data').expect(200)).body.volume).toMatchObject({ name: 'old_data', stack: null, inUse: false });
        expect((await get('/volumes/none')).status).toBe(404);
        expect((await get('/volumes/none')).body).toEqual({ error: 'get none: no such volume' });
    });

    it('GET /networks and /networks/:id: builtin, subnets, containers, stack; the detail lists attached containers without hidden ones', async () => {
        const { get } = await start({ settings: { hide: ['internal-*'] } });
        const networks = (await get('/networks').expect(200)).body.networks;
        expect(networks.map((n: any) => [n.name, n.builtin, n.containers, n.internal])).toEqual([
            ['backnet', false, 0, true], ['bridge', true, 2, false], ['host', true, 0, false], ['jobs_default', false, 2, false], ['lan', false, 1, false], ['none', true, 0, false], ['shop_default', false, 3, false],
        ]);
        expect(networks.find((n: any) => n.name === 'shop_default')).toMatchObject({ driver: 'bridge', scope: 'local', subnets: ['172.20.0.0/16'], stack: 'shop', createdAt: '2026-12-04T08:00:00Z' });
        const bridge = (await get('/networks/bridge').expect(200)).body;
        expect(bridge.containers.map((c: any) => c.name)).toEqual(['postgres-prod', 'toolbox']);
        expect(bridge.containers[0]).toEqual({ id: expect.any(String), name: 'postgres-prod', ip: '172.17.0.4' });
        expect((await get('/networks/none-such')).status).toBe(404);
    });

    it('GET /operations and /operations/:id', async () => {
        const { get } = await start();
        expect((await get('/operations').expect(200)).body).toEqual({ operations: [] });
        expect((await get('/operations/op-9')).body).toEqual({ error: 'no such operation: op-9' });
        expect((await get('/operations/op-9')).status).toBe(404);
    });
});

describe('docker API: hosts and errors', () => {
    it('an unknown host is 404 on every route family', async () => {
        const { get, post, del } = await start();
        for (const path of ['/info', '/containers', '/images', '/volumes', '/networks', '/stacks', '/stats', '/df']) expect((await get(`${path}?host=nope`)).body).toEqual({ error: 'unknown Docker host: nope' });
        expect((await post('/containers/web/stop?host=nope')).status).toBe(404);
        expect((await del('/admin/volumes/x?host=nope')).status).toBe(404);
    });

    it('a second host is reached with ?host=', async () => {
        const { h, get } = await start();
        const other = await (await import('./docker/fake-engine')).FakeEngine.prototype.listen.call(new (await import('./docker/fake-engine')).FakeEngine());
        try {
            h.settings.hosts = { other: { endpoint: other.endpoint } };
            expect((await get('/containers?host=other').expect(200)).body.host).toBe('other');
            expect(other.calls('GET', '/containers/json')).toHaveLength(1);
        } finally {
            await other.close();
        }
    });

    it('an unreachable host is 502 with the host\'s name; a hanging engine times out after timeoutSeconds', async () => {
        const { h, get } = await start();
        h.settings.hosts = { dead: { endpoint: 'tcp://127.0.0.1:1' } };
        const res = await get('/containers?host=dead');
        expect(res.status).toBe(502);
        expect(res.body).toEqual({ error: 'cannot reach Docker at dead: connection refused' });
        const slow = await start({ engine: { hang: /^\/images\/json$/ }, settings: { timeoutSeconds: 1 } });
        const timed = await slow.get('/images');
        expect(timed.status).toBe(502);
        expect(timed.body).toEqual({ error: 'cannot reach Docker at local: timed out' });
    });

    it('a missing socket is 502 too; the engine\'s own errors pass through with their status', async () => {
        const { h, get, post } = await start();
        h.settings.hosts = { gone: { endpoint: 'unix:///nonexistent/docker.sock' } };
        expect((await get('/containers?host=gone')).body).toEqual({ error: 'cannot reach Docker at gone: the socket does not exist' });
        // unpause of a running container: the engine says 409
        const res = await post('/containers/web/unpause');
        expect(res.status).toBe(409);
        expect(res.body.error).toContain('is not paused');
    });

    it('invalid JSON bodies are 400', async () => {
        const { h } = await start();
        const res = await request(h.cli.app).post(`${DOCKER}/images/pull`).set('Content-Type', 'application/json').send('{nope');
        expect(res.status).toBe(400);
        expect(typeof res.body.error).toBe('string');
    });
});

describe('docker API: hide, protect and read only', () => {
    it('a hidden container does not exist: 404 on every route, absent from lists, counts, stacks and networks', async () => {
        const { get, post, del } = await start({ settings: { hide: ['label:qodalis.hidden=true'] } });
        for (const path of ['/containers/internal-agent', '/containers/internal-agent/logs']) expect((await get(path)).status).toBe(404);
        expect((await post('/containers/internal-agent/stop')).status).toBe(404);
        expect((await post('/exec/internal-agent', { command: ['ls'] })).status).toBe(404);
        expect((await del('/admin/containers/internal-agent')).status).toBe(404);
        expect((await get('/containers')).body.containers.map((c: any) => c.name)).not.toContain('internal-agent');
        expect((await get('/info')).body.containers.total).toBe(7);
        expect((await get('/hosts')).body.hosts[0]).toMatchObject({ containers: 7, running: 5 });
        expect((await get('/networks')).body.networks.find((n: any) => n.name === 'bridge').containers).toBe(2);
        expect((await get('/images')).body.images.find((i: any) => i.tags[0] === 'qodalis/agent:1').containers).toBe(0);
    });

    it('hide and protect patterns: wildcards are case-sensitive, anchored; label:key and label:key=value', async () => {
        const { get } = await start({ settings: { hide: ['Web', 'db*'], protect: ['label:com.docker.compose.project=jobs', 'label:qodalis.hidden', 'work'] } });
        const names = (await get('/containers')).body.containers.map((c: any) => [c.name, c.protected]);
        expect(names).toEqual([['cache', false], ['internal-agent', true], ['postgres-prod', false], ['scheduler', true], ['toolbox', false], ['web', false], ['worker', true]]);
    });

    it('a protected container can be read but any change is 409 container <name> is protected', async () => {
        const { h, get, post, del } = await start({ settings: { protect: ['postgres*'] } });
        expect((await get('/containers/postgres-prod').expect(200)).body.container.protected).toBe(true);
        expect((await get('/containers/postgres-prod/logs').expect(200)).body.lines).toHaveLength(1);
        for (const action of ['start', 'stop', 'restart', 'kill', 'pause', 'unpause']) {
            const res = await post(`/containers/postgres-prod/${action}`);
            expect([res.status, res.body]).toEqual([409, { error: 'container postgres-prod is protected' }]);
        }
        expect((await post('/exec/postgres-prod', { command: ['ls'] })).status).toBe(409);
        expect((await del('/admin/containers/postgres-prod?force=true')).status).toBe(409);
        expect(h.engine.calls('POST', '/containers/')).toHaveLength(0);
        expect(h.engine.calls('DELETE', '/containers/')).toHaveLength(0);
    });

    it('read only: every change is 403 the Docker plugin is read-only, reads work', async () => {
        const { h, get, post, del } = await start({ settings: { readOnly: true } });
        expect((await get('/containers').expect(200)).body.containers).toHaveLength(8);
        expect((await get('/hosts').expect(200)).body.readOnly).toBe(true);
        const changes: Array<() => request.Test> = [
            () => post('/containers/web/stop'), () => post('/images/pull', { image: 'busybox:musl' }), () => post('/stacks/shop/stop'), () => post('/stacks/shop/pull'), () => post('/exec/web', { command: ['ls'] }),
            () => del('/admin/containers/worker'), () => post('/admin/containers/prune'), () => del('/admin/images/busybox:musl'), () => post('/admin/images/prune', {}), () => post('/admin/volumes', { name: 'v' }),
            () => del('/admin/volumes/old_data'), () => post('/admin/volumes/prune'), () => post('/admin/networks', { name: 'n' }), () => del('/admin/networks/backnet'), () => post('/admin/networks/prune'), () => post('/admin/stacks/jobs/down'),
        ];
        for (const change of changes) {
            const res = await change();
            expect([res.status, res.body]).toEqual([403, { error: 'the Docker plugin is read-only' }]);
        }
        expect(h.engine.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
    });
});

describe('docker API: manage', () => {
    it.each([
        ['start', 'worker'], ['start', 'web'], ['stop', 'web'], ['stop', 'worker'], ['restart', 'db'], ['kill', 'web'], ['pause', 'web'], ['unpause', 'cache'],
    ])('POST /containers/:id/%s on %s answers ok with the container (an action that is already true is ok too)', async (action, name) => {
        const { h, post } = await start();
        const res = await post(`/containers/${name}/${action}`).expect(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.container.name).toBe(name);
        expect(h.engine.calls('POST', `/containers/`).map((r) => r.path.split('/').pop())).toEqual([action]);
    });

    it('an unknown action is 404; engine refusals keep their status', async () => {
        const { post } = await start();
        expect((await post('/containers/web/explode')).status).toBe(404);
        expect((await post('/containers/web/pause').expect(200)).body.ok).toBe(true);
        expect((await post('/containers/worker/pause')).status).toBe(409);
        expect((await post('/containers/worker/kill')).body.error).toContain('is not running');
    });

    it('POST /images/pull: 202 with a running operation, done once the pull ends, progress in bytes, events on the bus', async () => {
        const { h, get, post } = await start();
        h.engine.holdPulls();
        const res = await post('/images/pull', { image: 'busybox:musl' }).expect(202);
        expect(res.body.operation).toEqual({ id: 'op-1', kind: 'pull', title: 'Pull busybox:musl', state: 'running', startedAt: '2026-12-04T10:15:00Z', progress: null, log: [], host: 'local' });
        await until(async () => ((await get('/operations/op-1')).body.operation.progress?.total ?? 0) > 0);
        expect((await get('/operations/op-1')).body.operation.progress).toEqual({ current: 500000, total: 1000000 });
        h.engine.releasePulls();
        await until(async () => (await get('/operations/op-1')).body.operation.state === 'done');
        const done = (await get('/operations/op-1')).body.operation;
        expect(done).toMatchObject({ state: 'done', finishedAt: '2026-12-04T10:15:00Z', progress: { current: 1500000, total: 1500000 }, message: 'Status: Downloaded newer image for busybox:musl' });
        expect((await get('/operations')).body.operations.map((o: any) => o.id)).toEqual(['op-1']);
        const states = h.events.filter((e) => e.type === 'docker:operation').map((e) => (e.data as any).state);
        expect(states[0]).toBe('running');
        expect(states[states.length - 1]).toBe('done');
        expect(h.events.find((e) => e.type === 'docker:operation')!.audience).toEqual({ permission: 'docker:read' });
        expect(h.engine.calls('POST', '/images/create')[0].query).toEqual({ fromImage: 'busybox', tag: 'musl' });
    });

    it('a pull without a tag gets :latest; a failing pull is a failed operation with the error; bad input is 400', async () => {
        const { h, get, post } = await start();
        const bare = await post('/images/pull', { image: 'broken/image' }).expect(202);
        expect(bare.body.operation.title).toBe('Pull broken/image:latest');
        await until(async () => (await get('/operations/op-1')).body.operation.state !== 'running');
        expect((await get('/operations/op-1')).body.operation).toMatchObject({ state: 'failed', error: 'unexpected EOF' });
        await post('/images/pull', { image: 'nothing/here:1' }).expect(202);
        await until(async () => (await get('/operations/op-2')).body.operation.state !== 'running');
        expect((await get('/operations/op-2')).body.operation.error).toContain('pull access denied');
        for (const body of [{}, { image: '' }, { image: 5 }, { image: 'a b' }]) expect((await post('/images/pull', body)).status).toBe(400);
        expect(h.engine.calls('POST', '/images/create')).toHaveLength(2);
    });

    it('stack start/stop/restart: one result per container; a protected one is reported and the others still run', async () => {
        const { h, post } = await start({ settings: { protect: ['label:com.docker.compose.service=db'] } });
        const res = await post('/stacks/shop/restart').expect(200);
        expect(res.body).toEqual({
            ok: false,
            results: [{ container: 'cache', ok: true }, { container: 'db', ok: false, error: 'container db is protected' }, { container: 'web', ok: true }],
        });
        expect(h.engine.calls('POST', '/containers/').map((r) => r.path.split('/')[2]).length).toBe(2);
        const jobs = (await post('/stacks/jobs/start').expect(200)).body;
        expect(jobs).toEqual({ ok: true, results: [{ container: 'scheduler', ok: true }, { container: 'worker', ok: true }] });
        const paused = (await post('/stacks/shop/start').expect(200)).body;
        expect(paused.results.find((r: any) => r.container === 'cache')).toMatchObject({ ok: false });
        expect(paused.results.find((r: any) => r.container === 'cache').error).toContain('is paused');
        expect((await post('/stacks/none/start')).status).toBe(404);
        expect((await post('/stacks/shop/explode')).status).toBe(404);
    });

    it('POST /stacks/:name/pull: 202, pulls each distinct image once and reports images done / total', async () => {
        const { h, get, post } = await start();
        const res = await post('/stacks/shop/pull').expect(202);
        expect(res.body.operation).toMatchObject({ kind: 'stack-pull', title: 'Pull stack shop', state: 'running' });
        await until(async () => (await get('/operations/op-1')).body.operation.state !== 'running');
        expect((await get('/operations/op-1')).body.operation).toMatchObject({ state: 'done', progress: { current: 3, total: 3 }, message: 'pulled 3 image(s)' });
        expect(h.engine.calls('POST', '/images/create').map((r) => `${r.query.fromImage}:${r.query.tag}`)).toEqual(['nginx:1.27', 'postgres:17', 'redis:7']);
        expect((await post('/stacks/none/pull')).status).toBe(404);
    });
});

describe('docker API: exec', () => {
    it('runs a command: stdout, stderr, exit code; the command and options reach the engine', async () => {
        const { h, post } = await start();
        const res = await post('/exec/web', { command: ['echo', 'hi'], user: 'root', workdir: '/tmp' }).expect(200);
        expect(res.body).toEqual({ exitCode: 0, stdout: 'hello from the container\n', stderr: 'warning: demo\n', truncated: false });
        expect(h.engine.calls('POST', '/containers/')[0].body).toMatchObject({ Cmd: ['echo', 'hi'], User: 'root', WorkingDir: '/tmp', AttachStdout: true, AttachStderr: true, Tty: false });
        expect((await post('/exec/web', { command: ['sh', '-c', 'exit 3'] }).expect(200)).body).toEqual({ exitCode: 3, stdout: '', stderr: 'failing on purpose\n', truncated: false });
    });

    it('caps each stream at 1 MB and says so', async () => {
        const { post } = await start();
        const res = (await post('/exec/web', { command: ['yes'] }).expect(200)).body;
        expect(res.truncated).toBe(true);
        expect(res.stdout.length).toBe(1024 * 1024);
        expect(res.stderr).toBe('z\n');
    });

    it('times out with 504 the command did not finish in <n> s', async () => {
        const { post } = await start();
        const res = await post('/exec/web', { command: ['sleep', '60'], timeoutSeconds: 1 });
        expect([res.status, res.body]).toEqual([504, { error: 'the command did not finish in 1 s' }]);
    });

    it('validates the body (400) and refuses a stopped or paused container with the engine\'s 409', async () => {
        const { post } = await start();
        for (const body of [{}, { command: [] }, { command: 'ls' }, { command: [1] }, { command: ['ls'], timeoutSeconds: 0 }, { command: ['ls'], timeoutSeconds: 301 }, { command: ['ls'], user: 5 }]) {
            expect((await post('/exec/web', body)).status).toBe(400);
        }
        expect((await post('/exec/worker', { command: ['ls'] })).status).toBe(409);
        expect((await post('/exec/cache', { command: ['ls'] })).body.error).toContain('paused');
        expect((await post('/exec/nope', { command: ['ls'] })).status).toBe(404);
    });
});

describe('docker API: admin', () => {
    it('DELETE /admin/containers/:id: ok for a stopped one, the engine\'s 409 for a running one without force, force and volumes in the query', async () => {
        const { h, del } = await start();
        expect((await del('/admin/containers/worker').expect(200)).body).toEqual({ ok: true });
        expect((await del('/admin/containers/web')).status).toBe(409);
        expect((await del('/admin/containers/web?force=true&volumes=true').expect(200)).body).toEqual({ ok: true });
        expect(h.engine.calls('DELETE', '/containers/').map((r) => r.query)).toEqual([{ force: '0', v: '0' }, { force: '0', v: '0' }, { force: '1', v: '1' }]);
        expect((await del('/admin/containers/nope')).status).toBe(404);
        expect((await del('/admin/containers/worker?force=2')).status).toBe(400);
    });

    it('POST /admin/containers/prune removes the stopped ones one by one; hidden and protected are never pruned', async () => {
        const { h, post } = await start();
        expect((await post('/admin/containers/prune').expect(200)).body).toEqual({ removed: ['worker'], reclaimedBytes: 3145728 });
        expect(h.engine.calls('DELETE', '/containers/')).toHaveLength(1);
        const hidden = await start({ settings: { hide: ['worker'] } });
        expect((await hidden.post('/admin/containers/prune').expect(200)).body).toEqual({ removed: [], reclaimedBytes: 0 });
        const prot = await start({ settings: { protect: ['wor*'] } });
        expect((await prot.post('/admin/containers/prune').expect(200)).body).toEqual({ removed: [], reclaimedBytes: 0 });
        expect(hidden.h.engine.calls('DELETE', '/containers/')).toHaveLength(0);
        expect(prot.h.engine.calls('DELETE', '/containers/')).toHaveLength(0);
    });

    it('a volume, network or image named `.` or `..` is 404 with the normal not-found text and never reaches the engine', async () => {
        const { h } = await start();
        const server = createServer(h.cli.app);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        // A raw request: supertest would normalise a literal `..` away from the path before sending it.
        const call = (method: string, path: string) =>
            new Promise<{ status: number; body: unknown }>((resolve, reject) => {
                const req = httpRequest({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method, path: `${DOCKER}${path}` }, (res) => {
                    let data = '';
                    res.on('data', (c) => (data += c));
                    res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.end();
            });
        try {
            for (const name of ['.', '..']) {
                for (const [kind, method, path] of [
                    ['volume', 'GET', `/volumes/${name}`],
                    ['volume', 'DELETE', `/admin/volumes/${name}`],
                    ['network', 'GET', `/networks/${name}`],
                    ['network', 'DELETE', `/admin/networks/${name}`],
                    ['image', 'DELETE', `/admin/images/${name}`],
                ]) {
                    const res = await call(method, path);
                    expect([method, path, res.status]).toEqual([method, path, 404]);
                    expect(res.body).toEqual({ error: `no such ${kind}: ${name}` });
                }
            }
        } finally {
            server.close();
        }
        expect(h.engine.requests).toHaveLength(0);
    });

    it('images: remove (untagged and deleted), 404, 409 while in use; prune dangling or all', async () => {
        const { h, del, post } = await start();
        const removed = (await del('/admin/images/busybox:musl').expect(200)).body;
        expect(removed).toEqual({ ok: true, untagged: ['busybox:musl'], deleted: [expect.stringMatching(/^sha256:/)] });
        expect((await del('/admin/images/nothing:1')).status).toBe(404);
        expect((await del('/admin/images/nginx:1.27')).status).toBe(409);
        expect((await del('/admin/images/nginx:1.27?force=true')).status).toBe(200);
        expect((await post('/admin/images/prune', {}).expect(200)).body).toEqual({ removed: [expect.stringMatching(/^sha256:/)], reclaimedBytes: 310000000 });
        await post('/admin/images/prune', { all: true }).expect(200);
        expect(h.engine.calls('POST', '/images/prune').map((r) => r.query.filters)).toEqual(['{"dangling":["true"]}', '{"dangling":["false"]}']);
        expect((await post('/admin/images/prune', { all: 'yes' })).status).toBe(400);
    });

    it('volumes: create (201), invalid name or driver or labels (400), remove (409 in use, 404, ok), prune', async () => {
        const { h, get, post, del } = await start();
        const created = await post('/admin/volumes', { name: 'qd-test', driver: 'local', labels: { a: 'b' } }).expect(201);
        expect(created.body.volume).toMatchObject({ name: 'qd-test', driver: 'local', labels: { a: 'b' }, stack: null, inUse: false });
        expect((await get('/volumes/qd-test').expect(200)).body.volume.name).toBe('qd-test');
        for (const body of [{}, { name: '' }, { name: '-x' }, { name: 'a b' }, { name: 'ok', driver: '' }, { name: 'ok', labels: { a: 1 } }, { name: 'ok', labels: [] }]) expect((await post('/admin/volumes', body)).status).toBe(400);
        expect((await del('/admin/volumes/shop_pgdata')).status).toBe(409);
        expect((await del('/admin/volumes/none')).status).toBe(404);
        expect((await del('/admin/volumes/qd-test').expect(200)).body).toEqual({ ok: true });
        expect((await get('/volumes/qd-test')).status).toBe(404);
        expect((await post('/admin/volumes/prune').expect(200)).body).toEqual({ removed: ['jobs_state', 'old_data'], reclaimedBytes: 5242880 });
        expect(h.engine.calls('POST', '/volumes/prune')[0].query.filters).toBe('{"all":["true"]}');
    });

    it('volume prune on an engine that does not know the all filter retries without it', async () => {
        const { h, post } = await start({ engine: { oldVolumePrune: true } });
        expect((await post('/admin/volumes/prune').expect(200)).body.removed).toEqual(['jobs_state', 'old_data']);
        expect(h.engine.calls('POST', '/volumes/prune').map((r) => r.query.filters)).toEqual(['{"all":["true"]}', undefined]);
    });

    it('networks: create with a subnet (201), validation (400), remove (builtin 409, in use is the engine\'s 403, ok), prune', async () => {
        const { get, post, del } = await start();
        const created = await post('/admin/networks', { name: 'qd-net', driver: 'bridge', internal: true, subnet: '10.60.0.0/24' }).expect(201);
        expect(created.body.network).toMatchObject({ name: 'qd-net', driver: 'bridge', internal: true, subnets: ['10.60.0.0/24'], builtin: false, containers: 0 });
        for (const body of [{}, { name: 'x y' }, { name: 'ok', driver: '' }, { name: 'ok', internal: 'yes' }, { name: 'ok', subnet: '10.0.0.0' }]) expect((await post('/admin/networks', body)).status).toBe(400);
        expect((await post('/admin/networks', { name: 'qd-net' })).status).toBe(409);
        expect((await del('/admin/networks/bridge')).body).toEqual({ error: 'bridge is a built-in network' });
        expect((await del('/admin/networks/bridge')).status).toBe(409);
        expect((await del('/admin/networks/shop_default')).status).toBe(403);
        expect((await del('/admin/networks/nope')).status).toBe(404);
        expect((await del('/admin/networks/qd-net').expect(200)).body).toEqual({ ok: true });
        expect((await get('/networks/qd-net')).status).toBe(404);
        expect((await post('/admin/networks/prune').expect(200)).body).toEqual({ removed: ['backnet'] });
    });

    it('POST /admin/stacks/:name/down removes the containers (stopping the running ones), then the labelled networks; a stack with a protected container is refused whole', async () => {
        const { h, post } = await start();
        const res = await post('/admin/stacks/jobs/down').expect(200);
        expect(res.body).toEqual({ ok: true, removedContainers: ['scheduler', 'worker'], removedNetworks: ['jobs_default'], errors: [] });
        const calls = h.engine.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path.replace(/[0-9a-f]{64}/, '<id>')}`);
        expect(calls).toEqual(['POST /containers/<id>/stop', 'DELETE /containers/<id>', 'DELETE /containers/<id>', 'DELETE /networks/<id>']);
        const prot = await start({ settings: { protect: ['label:com.docker.compose.service=db'] } });
        const refused = await prot.post('/admin/stacks/shop/down');
        expect([refused.status, refused.body]).toEqual([409, { error: 'container db is protected' }]);
        expect(prot.h.engine.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
        expect((await post('/admin/stacks/none/down')).status).toBe(404);
    });
});
