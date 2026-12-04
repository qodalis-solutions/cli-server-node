/**
 * The expected answers of the Docker plugin for the fixtures: the `/execute` answers of the commands (output version 2
 * and 1) and the REST answers. `scripts/generate-docker-expected.ts` writes them to `plugins/docker/fixtures/expected`;
 * `docker-expected.test.ts` compares the committed files with what the code produces now. The Python and .NET ports
 * produce the same files from the same fixtures.
 */
import http from 'http';
import request from 'supertest';
import { splitShellWords, commandMatches, type ICliCommandProcessor } from '@qodalis/cli-server-abstractions';
import type { DockerSettings } from '@qodalis/cli-server-plugin-docker';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { DOCKER, normalizeEndpoint, startDocker, until, type DockerHarness } from './docker-test-helpers';

type Settings = Partial<DockerSettings>;

export interface CommandScenario {
    line: string;
    settings?: Settings;
    /** Extra hosts, by name: the endpoint of a closed port. */
    deadHost?: boolean;
    /** The terminal can run interactive sessions: `sessions: true` in the request. */
    sessions?: boolean;
    /** Prepares the harness before the command runs (compose folders). */
    setup?: (h: DockerHarness) => void;
}

export interface RestScenario {
    name: string;
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    body?: unknown;
    settings?: Settings;
    /** Wait for operation `op-1` to end before answering (pulls), and also report it. */
    waitOperation?: boolean;
    setup?: (h: DockerHarness) => void;
}

/** A stack folder with a compose file under the harness's `/srv` (the fake compose CLI fails `up` of a `fail-*` project). */
const withStack = (name: string, content = 'services:\n  web:\n    image: busybox:musl\n') => (h: DockerHarness) => {
    mkdirSync(join(h.composeRoot, name), { recursive: true });
    writeFileSync(join(h.composeRoot, name, 'compose.yaml'), content);
};
const NEW_STACK = 'services:\n  web:\n    image: nginx:1.27\n';

const HIDE = { hide: ['internal-*'] };
const PROTECT = { protect: ['postgres*'] };

/** The commands, in the order of the files. */
export const COMMAND_SCENARIOS: CommandScenario[] = [
    { line: 'docker' },
    { line: 'docker hosts' },
    { line: 'docker hosts --json' },
    { line: 'docker hosts', deadHost: true },
    { line: 'docker ps' },
    { line: 'docker ps --all' },
    { line: 'docker ps --all --stack shop' },
    { line: 'docker ps --all --stack nothing' },
    { line: 'docker ps --all --json' },
    { line: 'docker ps --all', settings: { ...HIDE, ...PROTECT } },
    { line: 'docker ps', settings: { allowUnprotected: false } },
    { line: 'docker stop web', settings: { allowUnprotected: false } },
    { line: 'docker ps --host nope' },
    { line: 'docker inspect web' },
    { line: 'docker inspect worker' },
    { line: 'docker inspect scheduler --json' },
    { line: 'docker inspect aa11bb' },
    { line: 'docker inspect nope' },
    { line: 'docker inspect' },
    { line: 'docker inspect internal-agent', settings: HIDE },
    { line: 'docker logs web' },
    { line: 'docker logs web --tail 2 --timestamps' },
    { line: 'docker logs web --since 10m --timestamps' },
    { line: 'docker logs toolbox --json' },
    { line: 'docker logs web --tail 0' },
    { line: 'docker logs web --since yesterday' },
    { line: 'docker logs web --follow' },
    { line: 'docker stats' },
    { line: 'docker stats web --json' },
    { line: 'docker stats cache' },
    { line: 'docker start worker' },
    { line: 'docker stop web db' },
    { line: 'docker restart db' },
    { line: 'docker kill web' },
    { line: 'docker pause web' },
    { line: 'docker unpause cache' },
    { line: 'docker start cache' },
    { line: 'docker stop nope worker' },
    { line: 'docker stop postgres-prod web', settings: PROTECT },
    { line: 'docker stop web', settings: { readOnly: true } },
    { line: 'docker rm worker' },
    { line: 'docker rm worker --yes' },
    { line: 'docker rm web worker --yes' },
    { line: 'docker rm web --yes --force --volumes' },
    { line: 'docker rm postgres-prod --yes', settings: PROTECT },
    { line: 'docker exec web echo hi' },
    { line: 'docker exec web "id -un"' },
    { line: 'docker exec web "sh -c \'exit 3\'"' },
    { line: 'docker exec worker ls' },
    { line: 'docker exec postgres-prod ls', settings: PROTECT },
    { line: 'docker exec web ls', settings: { readOnly: true } },
    { line: 'docker exec --timeout 1 web "sleep 60"' },
    { line: 'docker exec web' },
    { line: 'docker exec web', sessions: true },
    { line: 'docker exec web uname -a' },
    { line: 'docker exec web sh -c "echo a; exit 3"' },
    { line: 'docker exec web ls -la /' },
    { line: 'docker exec web echo --host remote' },
    { line: 'docker exec -u root web id -un' },
    { line: 'docker exec -it web sh -c "echo hi"', sessions: true },
    { line: 'docker exec -it -u root web uname -a', sessions: true },
    { line: 'docker exec -it web sh', sessions: true },
    { line: 'docker exec -it --user root web "bash -l"', sessions: true },
    { line: 'docker exec -it web sh' },
    { line: 'docker exec worker', sessions: true },
    { line: 'docker exec web', sessions: true, settings: { readOnly: true } },
    { line: 'docker images' },
    { line: 'docker images --json' },
    { line: 'docker pull busybox:musl' },
    { line: 'docker pull broken/image' },
    { line: 'docker pull nothing/here:1' },
    { line: 'docker pull' },
    { line: 'docker rmi busybox:musl' },
    { line: 'docker rmi busybox:musl --yes' },
    { line: 'docker rmi nginx:1.27 nothing:1 --yes' },
    { line: 'docker images prune --yes' },
    { line: 'docker images prune --all --yes' },
    { line: 'docker images prune' },
    { line: 'docker stacks' },
    { line: 'docker stacks --json' },
    { line: 'docker stacks show shop' },
    { line: 'docker stacks show jobs' },
    { line: 'docker stacks show nope' },
    { line: 'docker stacks start jobs' },
    { line: 'docker stacks up jobs' },
    { line: 'docker stacks stop shop', settings: { protect: ['db'] } },
    { line: 'docker stacks restart shop' },
    { line: 'docker stacks pull jobs' },
    { line: 'docker stacks down jobs --yes' },
    { line: 'docker stacks down jobs' },
    { line: 'docker stacks down shop --yes', settings: { protect: ['db'] } },
    { line: 'docker stacks down jobs --yes', settings: { protect: ['worker'] } },
    { line: 'docker stacks down jobs --yes', settings: { hide: ['worker'] } },
    { line: 'docker stacks --json' },
    { line: 'docker stacks show analytics' },
    { line: 'docker stacks up analytics' },
    { line: 'docker stacks up analytics --pull' },
    { line: 'docker compose up analytics' },
    { line: 'docker stacks up nofile' },
    { line: 'docker stacks up fail-demo', setup: withStack('fail-demo') },
    { line: 'docker stacks up shop', settings: { protect: ['db'] } },
    { line: 'docker stacks up analytics', settings: { readOnly: true } },
    { line: 'docker stacks up analytics', settings: { composeCommand: '/nonexistent/docker compose' } },
    { line: 'docker stacks down analytics --yes' },
    { line: 'docker stacks down shop --yes' },
    { line: 'docker stacks down shop --volumes --yes' },
    { line: 'docker stacks down shop --volumes' },
    { line: 'docker stacks down shop --yes', settings: { hide: ['cache'] } },
    { line: 'docker stacks rm analytics --yes' },
    { line: 'docker stacks rm analytics' },
    { line: 'docker stacks rm shop --yes' },
    { line: 'docker stacks rm nofile --yes' },
    { line: 'docker volumes' },
    { line: 'docker volumes inspect shop_pgdata' },
    { line: 'docker volumes inspect nope' },
    { line: 'docker volumes create qd-vol --driver local' },
    { line: 'docker volumes rm old_data --yes' },
    { line: 'docker volumes rm shop_pgdata old_data --yes' },
    { line: 'docker volumes prune --yes' },
    { line: 'docker networks' },
    { line: 'docker networks inspect shop_default' },
    { line: 'docker networks create qd-net --internal --subnet 10.60.0.0/24' },
    { line: 'docker networks rm backnet --yes' },
    { line: 'docker networks rm bridge shop_default --yes' },
    { line: 'docker networks prune --yes' },
    { line: 'docker system' },
    { line: 'docker system info' },
    { line: 'docker system info --json' },
    { line: 'docker system df' },
    { line: 'docker system events' },
    { line: 'docker system events --since 1d', settings: HIDE },
    { line: 'docker system events --since 5m' },
    { line: 'docker system events --since 5m', settings: HIDE },
    { line: 'docker system events --since soon' },
    { line: 'docker system events --follow' },
];

/** The REST answers, one file each (`rest/<name>.json`). */
export const REST_SCENARIOS: RestScenario[] = [
    { name: 'hosts', method: 'GET', path: '/hosts' },
    { name: 'info', method: 'GET', path: '/info' },
    { name: 'df', method: 'GET', path: '/df' },
    { name: 'events', method: 'GET', path: '/events', settings: HIDE },
    { name: 'events-day', method: 'GET', path: '/events?since=86400&limit=3' },
    { name: 'containers', method: 'GET', path: '/containers', settings: { ...HIDE, ...PROTECT } },
    { name: 'containers-running', method: 'GET', path: '/containers?all=false&stack=jobs' },
    { name: 'container-web', method: 'GET', path: '/containers/web' },
    { name: 'container-worker', method: 'GET', path: '/containers/worker' },
    { name: 'container-ambiguous', method: 'GET', path: '/containers/aa11bb' },
    { name: 'container-hidden', method: 'GET', path: '/containers/internal-agent', settings: HIDE },
    { name: 'logs-web', method: 'GET', path: '/containers/web/logs' },
    { name: 'logs-web-tail', method: 'GET', path: '/containers/web/logs?tail=1&timestamps=false' },
    { name: 'logs-toolbox', method: 'GET', path: '/containers/toolbox/logs' },
    { name: 'stats', method: 'GET', path: '/stats' },
    { name: 'images', method: 'GET', path: '/images' },
    { name: 'stacks', method: 'GET', path: '/stacks' },
    { name: 'stack-shop', method: 'GET', path: '/stacks/shop' },
    { name: 'stack-none', method: 'GET', path: '/stacks/none' },
    { name: 'volumes', method: 'GET', path: '/volumes' },
    { name: 'volume-old', method: 'GET', path: '/volumes/old_data' },
    { name: 'networks', method: 'GET', path: '/networks', settings: HIDE },
    { name: 'network-bridge', method: 'GET', path: '/networks/bridge', settings: HIDE },
    { name: 'operations-empty', method: 'GET', path: '/operations' },
    { name: 'container-stop', method: 'POST', path: '/containers/web/stop' },
    { name: 'container-start-running', method: 'POST', path: '/containers/web/start' },
    { name: 'container-protected', method: 'POST', path: '/containers/postgres-prod/restart', settings: PROTECT },
    { name: 'container-read-only', method: 'POST', path: '/containers/web/restart', settings: { readOnly: true } },
    { name: 'container-unpause-running', method: 'POST', path: '/containers/web/unpause' },
    { name: 'pull', method: 'POST', path: '/images/pull', body: { image: 'busybox:musl' }, waitOperation: true },
    { name: 'pull-broken', method: 'POST', path: '/images/pull', body: { image: 'broken/image' }, waitOperation: true },
    { name: 'pull-invalid', method: 'POST', path: '/images/pull', body: {} },
    { name: 'stack-restart', method: 'POST', path: '/stacks/shop/restart', settings: { protect: ['db'] } },
    { name: 'stack-pull', method: 'POST', path: '/stacks/jobs/pull', waitOperation: true },
    { name: 'exec', method: 'POST', path: '/exec/web', body: { command: ['echo', 'hi'] } },
    { name: 'exec-exit-code', method: 'POST', path: '/exec/web', body: { command: ['sh', '-c', 'exit 3'] } },
    { name: 'exec-timeout', method: 'POST', path: '/exec/web', body: { command: ['sleep', '60'], timeoutSeconds: 1 } },
    { name: 'exec-invalid', method: 'POST', path: '/exec/web', body: { command: [] } },
    { name: 'container-rm', method: 'DELETE', path: '/admin/containers/worker' },
    { name: 'container-rm-running', method: 'DELETE', path: '/admin/containers/web' },
    { name: 'containers-prune', method: 'POST', path: '/admin/containers/prune' },
    { name: 'image-rm', method: 'DELETE', path: '/admin/images/busybox:musl' },
    { name: 'images-prune', method: 'POST', path: '/admin/images/prune', body: { all: true } },
    { name: 'volume-create', method: 'POST', path: '/admin/volumes', body: { name: 'qd-vol', labels: { a: 'b' } } },
    { name: 'volume-rm-in-use', method: 'DELETE', path: '/admin/volumes/shop_pgdata' },
    { name: 'volumes-prune', method: 'POST', path: '/admin/volumes/prune' },
    { name: 'network-create', method: 'POST', path: '/admin/networks', body: { name: 'qd-net', internal: true, subnet: '10.60.0.0/24' } },
    { name: 'network-rm-builtin', method: 'DELETE', path: '/admin/networks/bridge' },
    { name: 'networks-prune', method: 'POST', path: '/admin/networks/prune' },
    { name: 'stack-down', method: 'POST', path: '/admin/stacks/jobs/down' },
    { name: 'compose', method: 'GET', path: '/compose' },
    { name: 'compose-unavailable', method: 'GET', path: '/compose', settings: { composeCommand: '/nonexistent/docker compose' } },
    { name: 'compose-no-roots', method: 'GET', path: '/compose', settings: { composeRoots: [] } },
    { name: 'stack-analytics', method: 'GET', path: '/stacks/analytics' },
    { name: 'stack-compose-write-new', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: NEW_STACK } },
    { name: 'stack-compose-write-existing', method: 'PUT', path: '/admin/stacks/analytics/compose', body: { content: NEW_STACK } },
    { name: 'stack-compose-write-invalid', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: 'services:\n  web:\n    image: INVALID\n' } },
    { name: 'stack-compose-write-name', method: 'PUT', path: '/admin/stacks/Bad/compose', body: { content: NEW_STACK } },
    { name: 'stack-compose-write-empty', method: 'PUT', path: '/admin/stacks/newapp/compose', body: {} },
    { name: 'stack-compose-write-read-only', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: NEW_STACK }, settings: { readOnly: true } },
    { name: 'stack-up', method: 'POST', path: '/admin/stacks/analytics/up', body: {}, waitOperation: true },
    { name: 'stack-up-pull', method: 'POST', path: '/admin/stacks/analytics/up', body: { pull: true }, waitOperation: true },
    { name: 'stack-up-failed', method: 'POST', path: '/admin/stacks/fail-demo/up', body: {}, waitOperation: true, setup: withStack('fail-demo') },
    { name: 'stack-up-no-file', method: 'POST', path: '/admin/stacks/nofile/up', body: {} },
    { name: 'stack-up-protected', method: 'POST', path: '/admin/stacks/shop/up', body: {}, settings: { protect: ['db'] } },
    { name: 'stack-up-hidden', method: 'POST', path: '/admin/stacks/shop/up', body: {}, settings: { hide: ['cache'] } },
    { name: 'stack-down-compose', method: 'POST', path: '/admin/stacks/shop/down', body: { volumes: true } },
    { name: 'stack-down-compose-hidden', method: 'POST', path: '/admin/stacks/shop/down', body: {}, settings: { hide: ['cache'] } },
    { name: 'stack-compose-delete', method: 'DELETE', path: '/admin/stacks/analytics/compose' },
    { name: 'stack-compose-delete-containers', method: 'DELETE', path: '/admin/stacks/shop/compose' },
    { name: 'stack-compose-delete-none', method: 'DELETE', path: '/admin/stacks/nofile/compose' },
    { name: 'stack-down-protected-stopped', method: 'POST', path: '/admin/stacks/jobs/down', settings: { protect: ['worker'] } },
    { name: 'stack-down-hidden', method: 'POST', path: '/admin/stacks/jobs/down', settings: { hide: ['worker'] } },
    { name: 'unprotected-refused', method: 'GET', path: '/containers', settings: { allowUnprotected: false } },
    { name: 'unprotected-refused-write', method: 'POST', path: '/containers/web/restart', settings: { allowUnprotected: false } },
    { name: 'stats-too-many', method: 'GET', path: `/stats?ids=${Array.from({ length: 101 }, (_, i) => `c${i}`).join(',')}` },
    { name: 'stats-duplicates', method: 'GET', path: '/stats?ids=web,aa11bb2,web' },
    { name: 'stack-down-protected', method: 'POST', path: '/admin/stacks/shop/down', settings: { protect: ['db'] } },
    { name: 'unknown-host', method: 'GET', path: '/containers?host=nope' },
];

async function withHarness<T>(label: string, settings: Settings | undefined, deadHost: boolean | undefined, run: (h: DockerHarness, app: http.Server) => Promise<T>, setup?: (h: DockerHarness) => void): Promise<T> {
    const h = await startDocker({ unix: true, settings });
    // The server is bound to 127.0.0.1 explicitly and handed to supertest listening. `request(app)` would let supertest
    // bind the wildcard address on a random port for every request, and on macOS another process that holds the same port
    // on 127.0.0.1 (any other test run's fake engine) then takes the connection: "socket hang up", a stray 404, a hang.
    const app = http.createServer(h.cli.app);
    await new Promise<void>((resolve, reject) => app.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
        setup?.(h);
        if (deadHost) h.settings.hosts = { remote: { endpoint: 'tcp://127.0.0.1:1' } };
        return await run(h, app);
    } catch (err) {
        // name the scenario, so a failure of the generator says which one it was
        throw new Error(`scenario "${label}" failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    } finally {
        app.closeAllConnections();
        await new Promise<void>((resolve) => app.close(() => resolve()));
        await h.dispose();
    }
}

/** `/execute` as the web terminal sends it: the sub-commands the registry knows become `chainCommands`. */
async function execute(h: DockerHarness, app: http.Server, line: string, outputVersion: 1 | 2, sessions = false): Promise<{ exitCode: number; outputs: unknown[] }> {
    const [command, ...words] = splitShellWords(line);
    const chainCommands: string[] = [];
    const positionals: string[] = [];
    const args: Record<string, unknown> = {};
    let processor: ICliCommandProcessor | undefined = h.cli.registry.findProcessor(command);
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const flag = /^--?([A-Za-z][\w-]*)$/.exec(w);
        if (flag) {
            const next = words[i + 1];
            if (next !== undefined && !/^--?[A-Za-z]/.test(next) && !['--json', '--all', '--yes', '--force', '--volumes', '--internal', '--timestamps', '--follow'].includes(w)) {
                args[flag[1]] = next;
                i++;
            } else {
                args[flag[1]] = true;
            }
            continue;
        }
        const sub = positionals.length === 0 ? processor?.processors?.find((p) => commandMatches(p, w)) : undefined;
        if (sub) {
            chainCommands.push(w);
            processor = sub;
        } else {
            positionals.push(w);
        }
    }
    const res = await request(app).post('/api/v1/qcli/execute').send({ command, chainCommands, rawCommand: line, value: positionals.join(' ') || undefined, positionals, args, outputVersion, ...(sessions ? { sessions: true } : {}) });
    // a command that fails still answers with outputs; anything else is a failure of the request itself (never written as an expected answer)
    if (res.status !== 200 || !Array.isArray(res.body?.outputs)) throw new Error(`/execute answered ${res.status} without outputs: ${JSON.stringify(res.body)}`);
    return { exitCode: res.body.exitCode ?? 0, outputs: res.body.outputs };
}

/** `commands.v2.jsonl` and `commands.v1.jsonl`: one line per scenario `{ command, exitCode, outputs }`. */
export async function buildCommandTranscripts(): Promise<{ v2: string; v1: string }> {
    const lines: Record<'v1' | 'v2', string[]> = { v1: [], v2: [] };
    for (const scenario of COMMAND_SCENARIOS) {
        for (const version of [2, 1] as const) {
            const text = await withHarness(`command v${version}: ${scenario.line}`, scenario.settings, scenario.deadHost, async (h, app) => {
                const result = await execute(h, app, scenario.line, version, scenario.sessions);
                return normalizeEndpoint(JSON.stringify({ command: scenario.line + (scenario.settings ? ` ${JSON.stringify(scenario.settings)}` : '') + (scenario.deadHost ? ' [+ host remote: tcp://127.0.0.1:1]' : '') + (scenario.sessions ? ' [sessions]' : ''), exitCode: result.exitCode, outputs: result.outputs }), h.engine.endpoint, h.composeRoot);
            }, scenario.setup);
            lines[version === 2 ? 'v2' : 'v1'].push(text);
        }
    }
    return { v2: lines.v2.join('\n') + '\n', v1: lines.v1.join('\n') + '\n' };
}

/** `rest/<name>.json`: `{ request, status, body }`. */
export async function buildRestAnswers(): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const s of REST_SCENARIOS) {
        files[`${s.name}.json`] =
            (await withHarness(`rest: ${s.name}`, s.settings, false, async (h, app) => {
                let req = request(app)[s.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete'](`${DOCKER}${s.path}`);
                if (s.body !== undefined) req = req.send(s.body as object);
                const res = await req;
                const entry: Record<string, unknown> = { request: `${s.method} ${s.path}${s.body !== undefined ? ` ${JSON.stringify(s.body)}` : ''}`, status: res.status, body: res.body };
                if (s.waitOperation) {
                    await until(async () => (await request(app).get(`${DOCKER}/operations/op-1`)).body.operation.state !== 'running');
                    entry.operation = (await request(app).get(`${DOCKER}/operations/op-1`)).body.operation;
                }
                return normalizeEndpoint(JSON.stringify(entry, null, 2), h.engine.endpoint, h.composeRoot) + '\n';
            }, s.setup));
    }
    return files;
}
