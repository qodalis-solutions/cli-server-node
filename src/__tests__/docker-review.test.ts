/**
 * The Docker plugin's rules added by the review: the sign-in rule (routes, commands, MCP tools), bounds on stats,
 * pulls that fail or are limited, hidden containers in events, TLS files, long log lines, container names, the
 * networks prune, `stacks down` with hidden containers, exit codes and the audit of refusals.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { containerName, UNPROTECTED_TEXT } from '@qodalis/cli-server-plugin-docker';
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
        del: (path: string) => request(h.cli.app).delete(api(path)),
    };
}

describe('the sign-in rule', () => {
    it('is in the contract text', () => {
        expect(UNPROTECTED_TEXT).toBe('the Docker plugin needs a protected server (sign-in); see its allowUnprotected setting');
    });

    it('an unprotected server refuses every route with 403 unless allowUnprotected is on (read per call)', async () => {
        const { h, get, post, del } = await start({ settings: { allowUnprotected: false } });
        for (const res of [await get('/containers'), await get('/hosts'), await post('/containers/web/restart'), await post('/exec/web', { command: ['ls'] }), await del('/admin/volumes/old_data')]) {
            expect([res.status, res.body]).toEqual([403, { error: UNPROTECTED_TEXT }]);
        }
        expect(h.engine.requests).toHaveLength(0); // nothing reached the engine
        expect(h.audit).toHaveLength(0);
        h.settings.allowUnprotected = true;
        expect((await get('/containers')).status).toBe(200);
    });

    it('a signed-in caller is served without the setting (a protected server)', async () => {
        const { h } = await start({ settings: { allowUnprotected: false } });
        const { plugin, tokens } = await protect(h.cli, { ops: ['commands:execute', 'docker:read', 'docker:manage'] });
        disposables.push(() => plugin.dispose());
        const auth = { Authorization: `Bearer ${tokens.ops}` };
        expect((await request(h.cli.app).get(`${DOCKER}/containers`).set(auth)).status).toBe(200);
        expect((await request(h.cli.app).post(`${DOCKER}/containers/web/restart`).set(auth)).status).toBe(200);
        expect(h.audit[0]).toMatchObject({ username: 'ops' });
    });

    it('commands end with Error: and the same text, for a read and for a change, and for every container of docker stop', async () => {
        const { h } = await start({ settings: { allowUnprotected: false } });
        for (const line of ['docker ps', 'docker hosts', 'docker stop web db', 'docker exec web ls', 'docker volumes']) {
            const r = await runCommand(h.cli, line, undefined, { outputVersion: 2 });
            expect([r.exitCode, r.body.outputs]).toEqual([1, [{ type: 'text', value: `Error: ${UNPROTECTED_TEXT}`, style: 'error' }]]);
        }
        expect(h.engine.requests).toHaveLength(0);
    });

    it('MCP tools answer the same error', async () => {
        const h = await startDocker({ mcp: true, settings: { allowUnprotected: false } });
        harnesses.push(h);
        const rpc = (name: string, args: object) =>
            request(h.cli.app)
                .post('/api/qcli/mcp')
                .set('Content-Type', 'application/json')
                .set('Accept', 'application/json, text/event-stream')
                .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        for (const [name, args] of [['docker_list_containers', {}], ['docker_stop', { container: 'web' }], ['docker_exec', { container: 'web', command: ['ls'] }]] as const) {
            const body = (await rpc(name, args)).body;
            expect(JSON.stringify(body)).toContain(UNPROTECTED_TEXT);
            expect(body.result?.isError ?? true).toBe(true);
        }
        expect(h.engine.requests).toHaveLength(0);
    });
});

describe('stats bounds', () => {
    it('more than 100 ids is 400; the same container named twice is sampled once', async () => {
        const { h, get } = await start();
        const many = Array.from({ length: 101 }, (_, i) => `c${i}`).join(',');
        expect((await get(`/stats?ids=${many}`)).body).toEqual({ error: 'too many ids (100 at most)' });
        const res = await get('/stats?ids=web,aa11bb2,web').expect(200);
        expect(res.body.stats.map((s: any) => s.name)).toEqual(['web']);
        // one container list for the three references, two samples of the one container
        expect(h.engine.calls('GET', '/containers/json')).toHaveLength(1);
        expect(h.engine.calls('GET', '/containers/').filter((r) => r.path.endsWith('/stats'))).toHaveLength(2);
    });

    it('at most 10 containers are sampled at a time (with ids and without)', async () => {
        const { h, get } = await start({ engine: { cloneRunning: 24, statsDelayMs: 15 } });
        const all = (await get('/stats').expect(200)).body.stats;
        expect(all).toHaveLength(6 + 24 - 0); // the running containers of the fixtures (6 incl. the hidden one) and the clones
        expect(h.engine.statsPeak).toBeGreaterThan(1);
        expect(h.engine.statsPeak).toBeLessThanOrEqual(10);
        h.engine.statsPeak = 0;
        const ids = Array.from({ length: 24 }, (_, i) => `clone-${i + 1}`).join(',');
        expect((await get(`/stats?ids=${ids}`).expect(200)).body.stats).toHaveLength(24);
        expect(h.engine.statsPeak).toBeLessThanOrEqual(10);
    });
});

describe('pulls', () => {
    it('a connection that drops before the end of the stream fails the pull', async () => {
        const { h, post, get } = await start({ engine: { pullDrops: true } });
        const op = (await post('/images/pull', { image: 'busybox:musl' }).expect(202)).body.operation;
        await until(async () => (await get(`/operations/${op.id}`)).body.operation.state === 'failed');
        expect((await get(`/operations/${op.id}`)).body.operation.error).toBe('the engine closed the connection before the pull ended');
        expect(h.audit.at(-1)).toMatchObject({ event: 'docker.image.pull', properties: { error: 'the engine closed the connection before the pull ended' } });
    });

    it('an engine that goes silent fails the pull (after pullSilenceMs, 120 s by default)', async () => {
        const h = await startDocker({ engine: { pullSilent: true }, testing: { pullSilenceMs: 150 } });
        harnesses.push(h);
        const op = (await request(h.cli.app).post(`${DOCKER}/images/pull`).send({ image: 'busybox:musl' }).expect(202)).body.operation;
        await until(async () => (await request(h.cli.app).get(`${DOCKER}/operations/${op.id}`)).body.operation.state === 'failed');
        expect((await request(h.cli.app).get(`${DOCKER}/operations/${op.id}`)).body.operation.error).toMatch(/^the engine sent nothing for /);
    });

    it('at most 5 operations run at once: the sixth is 409', async () => {
        const { h, post, get } = await start();
        h.engine.holdPulls();
        for (let i = 0; i < 5; i++) await post('/images/pull', { image: 'busybox:musl' }).expect(202);
        const sixth = await post('/images/pull', { image: 'busybox:musl' });
        expect([sixth.status, sixth.body]).toEqual([409, { error: 'too many operations are running (5 at most)' }]);
        expect((await post('/stacks/jobs/pull')).status).toBe(409);
        h.engine.releasePulls();
        await until(async () => (await get('/operations')).body.operations.every((o: any) => o.state !== 'running'));
        await post('/images/pull', { image: 'busybox:musl' }).expect(202);
    });
});

describe('events', () => {
    it('drop the events of other types that name a hidden container in their attributes (list and follow)', async () => {
        const { get, h } = await start({ settings: { hide: ['internal-*'] } });
        const day = (await get('/events?since=86400').expect(200)).body.events;
        expect(day.map((e: any) => `${e.type}:${e.action}`)).not.toContain('network:connect');
        h.settings.hide = [];
        expect((await get('/events?since=86400').expect(200)).body.events.map((e: any) => `${e.type}:${e.action}`)).toContain('network:connect');
    });
});

describe('TLS files', () => {
    it('an unreadable file is "cannot read the TLS files of <host>", with no path, in /hosts and in errors', async () => {
        const { h, get } = await start();
        h.settings.hosts = { remote: { endpoint: 'tcp://127.0.0.1:2376', tlsCa: '/nope/ca.pem', tlsCert: '/nope/cert.pem', tlsKey: '/nope/key.pem' } };
        const hosts = (await get('/hosts').expect(200)).body.hosts;
        expect(hosts[1]).toMatchObject({ name: 'remote', reachable: false, error: 'cannot read the TLS files of remote' });
        const res = await get('/containers?host=remote');
        expect([res.status, res.body]).toEqual([502, { error: 'cannot read the TLS files of remote' }]);
        expect(JSON.stringify([hosts, res.body])).not.toContain('/nope');
        expect((await get('/containers').expect(200)).body.containers).toHaveLength(8);
    });
});

describe('logs', () => {
    it('a line longer than 16 KB is cut and ends with …', async () => {
        const { get } = await start({ engine: { longLogLine: 20_000 } });
        const lines = (await get('/containers/web/logs?tail=2000').expect(200)).body.lines;
        const long = lines.find((l: any) => l.text.startsWith('xxxx'));
        expect(long.text).toBe(`${'x'.repeat(16 * 1024)}…`);
        expect(lines.every((l: any) => l.text.length <= 16 * 1024 + 1)).toBe(true);
    });
});

describe('container names', () => {
    it('the name is the entry of Names with a single slash (legacy links add /other/alias)', () => {
        expect(containerName({ Names: ['/other/alias', '/web'] })).toBe('web');
        expect(containerName({ Names: ['/web', '/db/web'] })).toBe('web');
        expect(containerName({ Names: ['/only'] })).toBe('only');
        expect(containerName({ Names: ['/a/b'] })).toBe('a/b'); // nothing better to show
        expect(containerName({ Name: '/inspected' })).toBe('inspected');
    });
});

describe('networks prune', () => {
    it('removes the unused custom networks itself (never the engine prune), leaving those a hidden or protected container is on', async () => {
        const { h, post } = await start({ engine: { containerOverrides: { scheduler: { State: 'exited' } } } });
        // jobs_default: scheduler stopped, worker stopped: no running container; backnet: nobody; lan (macvlan): only the stopped scheduler
        let res = await post('/admin/networks/prune').expect(200);
        expect(res.body).toEqual({ removed: ['backnet', 'jobs_default', 'lan'] });
        expect(h.engine.calls('POST', '/networks/prune')).toHaveLength(0);
        expect(h.engine.calls('DELETE', '/networks/').map((r) => r.path.length > 0)).toHaveLength(3);

        // a protected stopped container keeps its network; so does a hidden one
        for (const settings of [{ protect: ['worker'] }, { hide: ['worker'] }]) {
            const t = await start({ engine: { containerOverrides: { scheduler: { State: 'exited' } } }, settings });
            res = await t.post('/admin/networks/prune').expect(200);
            expect(res.body, JSON.stringify(settings)).toEqual({ removed: ['backnet', 'lan'] });
        }
    });

    it('a network with a running container stays', async () => {
        const { post } = await start();
        expect((await post('/admin/networks/prune').expect(200)).body).toEqual({ removed: ['backnet'] });
    });
});

describe('stacks down', () => {
    it('a protected container, running or not, refuses the whole down (409, nothing removed, audited)', async () => {
        const { h, post } = await start({ settings: { protect: ['worker'] } });
        expect((await post('/admin/stacks/jobs/down')).status).toBe(409);
        expect(h.engine.calls('DELETE', '/containers/')).toHaveLength(0);
        expect(h.audit[0]).toMatchObject({ event: 'docker.stack.down', properties: { error: 'container worker is protected' } });
    });

    it('with hidden containers in the stack they and the stack\'s networks are left alone', async () => {
        // jobs has no compose file: the Engine API way
        const { h, post } = await start({ settings: { hide: ['worker'] } });
        const res = await post('/admin/stacks/jobs/down').expect(200);
        expect(res.body).toEqual({ ok: true, removedContainers: ['scheduler'], removedNetworks: [], errors: [] });
        expect(h.engine.calls('DELETE', '/networks/')).toHaveLength(0);
        // without hidden containers the networks go
        const t = await start();
        expect((await t.post('/admin/stacks/jobs/down').expect(200)).body.removedNetworks).toEqual(['jobs_default']);
    });
});

describe('exit codes', () => {
    it('the one-off exec reads the exit code once the engine says the exec stopped (polled)', async () => {
        const { h, post } = await start({ engine: { execRunningPolls: 3 } });
        const res = await post('/exec/web', { command: ['sh', '-c', 'exit 3'] }).expect(200);
        expect(res.body.exitCode).toBe(3);
        expect(h.engine.calls('GET', '/exec/')).toHaveLength(4);
    });
});

describe('session blocks', () => {
    it('a command that cannot open a session ends with the text and no Error: prefix', async () => {
        const { h } = await start();
        const r = await runCommand(h.cli, 'docker exec web', undefined, { outputVersion: 2 });
        expect(r.body.outputs).toEqual([{ type: 'text', value: 'This command opens an interactive session (web). Run it in a web CLI terminal, version 2.12 or newer', style: 'error' }]);
    });
});

describe('refusals are audited', () => {
    it('protected and read-only refusals of every kind of change write an entry with the error', async () => {
        const { h, post, del } = await start({ settings: { protect: ['postgres*'] } });
        await post('/containers/postgres-prod/restart');
        await del('/admin/containers/postgres-prod');
        await post('/exec/postgres-prod', { command: ['ls'] });
        expect(h.audit.map((a) => [a.event, a.target, a.properties.error])).toEqual([
            ['docker.container.restart', 'docker:local/container/postgres-prod', 'container postgres-prod is protected'],
            ['docker.container.remove', 'docker:local/container/postgres-prod', 'container postgres-prod is protected'],
            ['docker.exec.run', 'docker:local/container/postgres-prod', 'container postgres-prod is protected'],
        ]);
        h.audit.length = 0;
        h.settings.readOnly = true;
        await post('/images/pull', { image: 'busybox:musl' });
        await post('/admin/volumes', { name: 'qd-v' });
        await post('/admin/networks/prune');
        await post('/admin/stacks/jobs/down');
        await post('/stacks/jobs/pull');
        expect(h.audit.map((a) => [a.event, a.properties.error])).toEqual([
            ['docker.image.pull', 'the Docker plugin is read-only'],
            ['docker.volume.create', 'the Docker plugin is read-only'],
            ['docker.networks.prune', 'the Docker plugin is read-only'],
            ['docker.stack.down', 'the Docker plugin is read-only'],
            ['docker.stack.pull', 'the Docker plugin is read-only'],
        ]);
    });
});
