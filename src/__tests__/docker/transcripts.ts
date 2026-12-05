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
import { dirname, join } from 'path';
import { DOCKER, normalizeEndpoint, startDocker, until, type DockerHarness } from './docker-test-helpers';
import type { FakeEngineOptions } from './fake-engine';
import { REGISTRY_COMMAND_SCENARIOS, REGISTRY_REST_SCENARIOS } from './registry-scenarios';

type Settings = Partial<DockerSettings>;

export interface CommandScenario {
    line: string;
    settings?: Settings;
    /** Extra hosts, by name: the endpoint of a closed port. */
    deadHost?: boolean;
    /** The terminal can run interactive sessions: `sessions: true` in the request. */
    sessions?: boolean;
    /** Prepares the harness before the command runs (compose folders). */
    setup?: (h: DockerHarness) => void | Promise<void>;
    /** Options of the fake engine (a created container that fails to start). */
    engine?: FakeEngineOptions;
}

export interface RestScenario {
    name: string;
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    body?: unknown;
    settings?: Settings;
    /** Wait for operation `op-1` to end before answering (pulls), and also report it. */
    waitOperation?: boolean;
    /** Operations the `setup` ran (it creates containers): the operation of the request is `op-<priorOps + 1>`. */
    priorOps?: number;
    setup?: (h: DockerHarness) => void | Promise<void>;
    engine?: FakeEngineOptions;
    /** The body is `{ spec: change(<the spec of this container>), ...extra }`, the spec read from `GET /admin/containers/<container>/spec` first. */
    edit?: { container: string; change: (spec: any) => unknown; extra?: Record<string, unknown> };
}

/** A stack folder with a compose file under the harness's `/srv` (the fake compose CLI fails `up` of a `fail-*` project). */
const withStack = (name: string, content = 'services:\n  web:\n    image: busybox:musl\n') => (h: DockerHarness) => {
    mkdirSync(join(h.composeRoot, name), { recursive: true });
    writeFileSync(join(h.composeRoot, name, 'compose.yaml'), content);
};
const NEW_STACK = 'services:\n  web:\n    image: nginx:1.27\n';

/** Creates a container through the plugin before the scenario (one operation: `priorOps: 1`); `privileged` lets it have powers. */
const made = (spec: object, privileged = false) => async (h: DockerHarness) => {
    const before = h.settings.allowPrivileged;
    if (privileged) h.settings.allowPrivileged = true;
    const op = await h.plugin.service.createContainer(undefined, { spec });
    await h.plugin.service.waitOperation(op.id);
    h.settings.allowPrivileged = before;
};
/** A compose file whose `config --format json` the fake CLI answers with this object (`@CWD@` is the stack's folder). */
const composeWith = (config: object) => `services: {}\n# fake-config: ${JSON.stringify(config)}\n`;
/** Files and folders in the folder of the stack `newapp` (it exists before the write, as a stack folder with no compose file). */
const ownFolder = (...paths: string[]) => (h: DockerHarness) => {
    mkdirSync(join(h.composeRoot, 'newapp'), { recursive: true });
    for (const path of paths) {
        if (path.endsWith('/')) mkdirSync(join(h.composeRoot, 'newapp', path), { recursive: true });
        else {
            mkdirSync(dirname(join(h.composeRoot, 'newapp', path)), { recursive: true });
            writeFileSync(join(h.composeRoot, 'newapp', path), 'x');
        }
    }
};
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
    { line: 'docker run --name demo -p 8081:80 -e MODE=test --restart unless-stopped nginx:1.27' },
    { line: 'docker run --name demo2 nginx:1.27 nginx -g "daemon off;"' },
    { line: 'docker run -d --rm --name tmp alpine:3.20 echo hi' },
    { line: 'docker run --name nets --network shop_default --network-alias app --network backnet nginx:1.27' },
    { line: 'docker run --name vols -v data:/data -v /srv/data:/host:ro --tmpfs /scratch:size=64m nginx:1.27', settings: { bindMounts: ['/srv'] } },
    { line: 'docker run --name big -m 512m --memory-swap 1g --cpus 1.5 --cpu-shares 512 --pids-limit 200 --ulimit nofile=1024:2048 --shm-size 128m nginx:1.27' },
    { line: 'docker run --name checked --health-cmd "curl -f http://localhost/" --health-interval 30s --health-retries 3 --stop-signal SIGQUIT --stop-timeout 20 nginx:1.27' },
    { line: 'docker run --name quoted -e "GREETING=hello world" -l team=web --entrypoint sh alpine:3.20 -c "echo $GREETING"' },
    { line: 'docker run --pull never nginx:1.26' },
    { line: 'docker run --pull always --name fresh alpine:3.20' },
    { line: 'docker run --privileged nginx:1.27' },
    { line: 'docker run --name priv --privileged --cap-add NET_ADMIN --network host nginx:1.27', settings: { allowPrivileged: true } },
    { line: 'docker run -v /etc:/host nginx:1.27' },
    { line: 'docker run -v /etc:/host nginx:1.27', settings: { bindMounts: ['/srv'] } },
    { line: 'docker run --name web nginx:1.27' },
    { line: 'docker run --name internal-x nginx:1.27', settings: HIDE },
    { line: 'docker run --name boom nginx:1.27', engine: { failCreatedStart: true } },
    { line: 'docker create --name later -p 8082:80 nginx:1.27' },
    { line: 'docker create --name later --restart on-failure:3 -m 256m nginx:1.27', settings: { readOnly: true } },
    { line: 'docker run nothing/here:1' },
    { line: 'docker run' },
    { line: 'docker run --bogus nginx:1.27' },
    { line: 'docker run -z nginx:1.27' },
    { line: 'docker run --env-file app.env nginx:1.27' },
    { line: 'docker run -m 1000 nginx:1.27' },
    { line: 'docker run -m lots nginx:1.27' },
    { line: 'docker run -p 99999:80 nginx:1.27' },
    { line: 'docker run --restart sometimes nginx:1.27' },
    { line: 'docker run --network-alias app nginx:1.27' },
    { line: 'docker run --network host --network backnet nginx:1.27', settings: { allowPrivileged: true } },
    { line: 'docker run --name Bad_Name! nginx:1.27' },
    { line: 'docker run nginx:1.27', settings: { allowUnprotected: false } },
    { line: 'docker --host nope run nginx:1.27' },
    { line: 'docker update --memory 512m --restart always toolbox' },
    { line: 'docker update toolbox --cpus 2 --pids-limit 50 --restart on-failure:5' },
    { line: 'docker update toolbox' },
    { line: 'docker update --memory 0 toolbox' },
    { line: 'docker update --name other toolbox' },
    { line: 'docker update --memory 512m postgres-prod', settings: PROTECT },
    { line: 'docker update --memory 512m web' },
    { line: 'docker update --memory 512m nope' },
    { line: 'docker update --memory 512m internal-agent', settings: HIDE },
    { line: 'docker update --memory 1000 toolbox' },
    { line: 'docker update --memory 512m toolbox', settings: { readOnly: true } },
    { line: 'docker update --memory 512m' },
    { line: 'docker update --memory 512m toolbox web' },
    { line: 'docker run -e "API_KEY=••••••" nginx:1.27' },
    { line: 'docker run --network container:internal-agent nginx:1.27', settings: HIDE },
    { line: 'docker run -v prod_pgdata:/d nginx:1.27', settings: PROTECT },
    { line: 'docker run --name reader -v prod_pgdata:/d:ro nginx:1.27', settings: PROTECT },
    { line: 'docker update --memory 64m tmp', setup: made({ name: 'tmp', image: 'alpine:3.20', command: ['sleep', '60'], autoRemove: true }) },
    { line: 'docker stacks up priv-demo', setup: withStack('priv-demo', composeWith({ name: 'priv-demo', services: { web: { privileged: true } } })) },
    { line: 'docker stacks up ok-demo', setup: withStack('ok-demo', composeWith({ name: 'ok-demo', services: { web: {} } })) },
    ...REGISTRY_COMMAND_SCENARIOS,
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
    // ---- creating and editing containers (section 13) ----
    { name: 'container-spec-toolbox', method: 'GET', path: '/admin/containers/toolbox/spec' },
    { name: 'container-spec-stack', method: 'GET', path: '/admin/containers/web/spec' },
    { name: 'container-spec-protected', method: 'GET', path: '/admin/containers/postgres-prod/spec', settings: PROTECT },
    { name: 'container-spec-hidden', method: 'GET', path: '/admin/containers/internal-agent/spec', settings: HIDE },
    { name: 'container-create', method: 'POST', path: '/admin/containers', body: { spec: { name: 'demo', image: 'nginx:1.27', ports: [{ private: 80, public: 8081 }], env: ['MODE=test'], restartPolicy: 'unless-stopped' } }, waitOperation: true },
    { name: 'container-create-unnamed', method: 'POST', path: '/admin/containers', body: { spec: { image: 'alpine:3.20', command: ['sleep', '30'] } }, waitOperation: true },
    { name: 'container-create-no-start', method: 'POST', path: '/admin/containers', body: { spec: { name: 'later', image: 'nginx:1.27' }, start: false }, waitOperation: true },
    { name: 'container-create-pull', method: 'POST', path: '/admin/containers', body: { spec: { name: 'older', image: 'nginx:1.26' } }, waitOperation: true },
    { name: 'container-create-pull-never', method: 'POST', path: '/admin/containers', body: { spec: { name: 'older', image: 'nginx:1.26' }, pull: 'never' }, waitOperation: true },
    { name: 'container-create-pull-denied', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nothing/here:1' } }, waitOperation: true },
    { name: 'container-create-start-failed', method: 'POST', path: '/admin/containers', body: { spec: { name: 'boom', image: 'nginx:1.27', ports: [{ private: 80, public: 8080 }] } }, waitOperation: true, engine: { failCreatedStart: true } },
    { name: 'container-create-networks', method: 'POST', path: '/admin/containers', body: { spec: { name: 'nets', image: 'nginx:1.27', networks: [{ name: 'shop_default', aliases: ['app'] }, { name: 'backnet' }] } }, waitOperation: true },
    { name: 'container-create-bind', method: 'POST', path: '/admin/containers', body: { spec: { name: 'bound', image: 'nginx:1.27', mounts: [{ type: 'bind', source: '/srv/data/../data', destination: '/data', readOnly: true }, { type: 'volume', source: 'bound_data', destination: '/var/lib/data' }, { type: 'tmpfs', destination: '/scratch', tmpfsSizeBytes: 1048576 }] } }, settings: { bindMounts: ['/srv/'] }, waitOperation: true },
    { name: 'container-create-bind-refused', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', mounts: [{ type: 'bind', source: '/srv/data', destination: '/data' }] } } },
    { name: 'container-create-bind-outside', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', mounts: [{ type: 'bind', source: '/srv/../etc', destination: '/data' }] } }, settings: { bindMounts: ['/srv'] } },
    { name: 'container-create-privileged-refused', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', privileged: true } } },
    { name: 'container-create-host-network-refused', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', networkMode: 'host' } } },
    { name: 'container-create-privileged', method: 'POST', path: '/admin/containers', body: { spec: { name: 'priv', image: 'nginx:1.27', privileged: true, capAdd: ['NET_ADMIN'], networkMode: 'host' } }, settings: { allowPrivileged: true }, waitOperation: true },
    { name: 'container-create-unknown-field', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', colour: 'red' } } },
    { name: 'container-create-no-image', method: 'POST', path: '/admin/containers', body: { spec: { name: 'x' } } },
    { name: 'container-create-memory', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', memoryBytes: 1000 } } },
    { name: 'container-create-labels-reserved', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', labels: { 'com.docker.compose.project': 'x' } } } },
    { name: 'container-create-networks-host', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', networkMode: 'host', networks: [{ name: 'backnet' }] } }, settings: { allowPrivileged: true } },
    { name: 'container-create-unknown-network', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', networks: [{ name: 'nope' }] } } },
    { name: 'container-create-name-conflict', method: 'POST', path: '/admin/containers', body: { spec: { name: 'web', image: 'nginx:1.27' } } },
    { name: 'container-create-hidden-name', method: 'POST', path: '/admin/containers', body: { spec: { name: 'internal-x', image: 'nginx:1.27' } }, settings: HIDE },
    { name: 'container-create-protected-name', method: 'POST', path: '/admin/containers', body: { spec: { name: 'postgres-test', image: 'postgres:17' } }, settings: PROTECT },
    { name: 'container-create-hidden-label', method: 'POST', path: '/admin/containers', body: { spec: { name: 'sneaky', image: 'nginx:1.27', labels: { 'qodalis.hidden': 'true' } } }, settings: { hide: ['label:qodalis.hidden=true'] } },
    { name: 'container-create-read-only', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27' } }, settings: { readOnly: true } },
    { name: 'container-create-unprotected-refused', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27' } }, settings: { allowUnprotected: false } },
    { name: 'container-update-in-place', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, restartPolicy: 'always', maxRetries: undefined, memoryBytes: 536870912, cpus: 1, pidsLimit: 200 }) }, waitOperation: true },
    { name: 'container-update-unchanged', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => s }, waitOperation: true },
    { name: 'container-update-recreate', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, workdir: '/srv', env: [...s.env, 'EXTRA=1'], ports: [{ private: 22, public: 2223, ip: '127.0.0.1' }] }) }, settings: { allowPrivileged: true }, waitOperation: true },
    { name: 'container-update-rename', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, name: 'toolbox2' }) }, settings: { allowPrivileged: true }, waitOperation: true },
    { name: 'container-update-limit-removed', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, memoryBytes: undefined, memorySwapBytes: undefined }) }, settings: { allowPrivileged: true }, waitOperation: true },
    { name: 'container-update-pull-always', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => s, extra: { pull: 'always' } }, settings: { allowPrivileged: true }, waitOperation: true },
    { name: 'container-update-restore', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, workdir: '/srv' }) }, settings: { allowPrivileged: true }, waitOperation: true, engine: { failCreatedStart: true } },
    { name: 'container-update-privileged-kept', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, memoryBytes: 67108864 }) }, waitOperation: true },
    { name: 'container-update-privileged-recreate', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, env: [...s.env, 'EXTRA=1'] }) } },
    { name: 'container-update-privileged-added', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, capAdd: [...s.capAdd, 'SYS_ADMIN'] }) } },
    { name: 'container-update-bind-added', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, mounts: [...s.mounts, { type: 'bind', source: '/etc', destination: '/host-etc' }] }) } },
    { name: 'container-update-masked-missing', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, env: [...s.env, 'NOPE_TOKEN=••••••'] }) } },
    { name: 'container-update-name-conflict', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, name: 'web' }) } },
    { name: 'container-update-protected', method: 'PUT', path: '/admin/containers/postgres-prod', body: { spec: { image: 'postgres:17' } }, settings: PROTECT },
    { name: 'container-update-stack', method: 'PUT', path: '/admin/containers/web', body: { spec: { image: 'nginx:1.27' } } },
    { name: 'container-update-hidden', method: 'PUT', path: '/admin/containers/internal-agent', body: { spec: { image: 'qodalis/agent:1' } }, settings: HIDE },
    { name: 'container-update-unknown', method: 'PUT', path: '/admin/containers/nope', body: { spec: { image: 'nginx:1.27' } } },
    { name: 'container-update-invalid', method: 'PUT', path: '/admin/containers/toolbox', body: { spec: { image: 'alpine:3.20', cpus: 5000 } } },
    { name: 'container-update-read-only', method: 'PUT', path: '/admin/containers/toolbox', body: { spec: { image: 'alpine:3.20' } }, settings: { readOnly: true } },
    // ---- rules found in review ----
    { name: 'container-create-masked', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', env: ['API_KEY=••••••'] } } },
    { name: 'container-create-container-mode', method: 'POST', path: '/admin/containers', body: { spec: { name: 'sidecar', image: 'nginx:1.27', networkMode: 'container:web', pidMode: 'container:web' } }, waitOperation: true },
    { name: 'container-create-container-mode-hidden', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', networkMode: 'container:internal-agent' } }, settings: HIDE },
    { name: 'container-create-container-mode-unknown', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', ipcMode: 'container:nope' } } },
    { name: 'container-create-container-mode-protected', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', networkMode: 'container:postgres-prod' } }, settings: PROTECT },
    { name: 'container-create-container-mode-privileged', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', pidMode: 'container:priv' } }, setup: made({ name: 'priv', image: 'nginx:1.27', privileged: true }, true) },
    { name: 'container-create-container-mode-host-network', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', networkMode: 'container:hostnet' } }, setup: made({ name: 'hostnet', image: 'nginx:1.27', networkMode: 'host' }, true) },
    { name: 'container-create-volume-hidden', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', mounts: [{ type: 'volume', source: 'agent_data', destination: '/d' }] } }, settings: HIDE },
    { name: 'container-create-volume-protected', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', mounts: [{ type: 'volume', source: 'prod_pgdata', destination: '/d' }] } }, settings: PROTECT },
    { name: 'container-create-volume-protected-read-only', method: 'POST', path: '/admin/containers', body: { spec: { name: 'reader', image: 'nginx:1.27', mounts: [{ type: 'volume', source: 'prod_pgdata', destination: '/d', readOnly: true }] } }, settings: PROTECT, waitOperation: true },
    { name: 'container-update-auto-remove', method: 'PUT', path: '/admin/containers/tmp', edit: { container: 'tmp', change: (s) => ({ ...s, workdir: '/srv' }) }, setup: made({ name: 'tmp', image: 'alpine:3.20', command: ['sleep', '60'], autoRemove: true }) },
    { name: 'container-update-auto-remove-in-place', method: 'PUT', path: '/admin/containers/tmp', edit: { container: 'tmp', change: (s) => ({ ...s, memoryBytes: 67108864 }) }, setup: made({ name: 'tmp', image: 'alpine:3.20', command: ['sleep', '60'], autoRemove: true }), waitOperation: true, priorOps: 1 },
    { name: 'container-update-privileged-image', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, image: 'alpine:3.19' }) } },
    { name: 'container-update-privileged-user', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, user: 'root' }) } },
    { name: 'container-update-privileged-image-allowed', method: 'PUT', path: '/admin/containers/toolbox', edit: { container: 'toolbox', change: (s) => ({ ...s, image: 'alpine:3.20', command: ['infinity', '1'] }) }, settings: { allowPrivileged: true }, waitOperation: true },
    { name: 'stack-compose-write-privileged', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { privileged: true } } }) } },
    { name: 'stack-compose-write-cap-add', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: {}, db: { cap_add: ['NET_ADMIN'] } } }) } },
    { name: 'stack-compose-write-host-network', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { network_mode: 'host' } } }) } },
    { name: 'stack-compose-write-privileged-allowed', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { privileged: true, network_mode: 'host' } } }) }, settings: { allowPrivileged: true } },
    { name: 'stack-compose-write-bind-outside', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'bind', source: '/etc', target: '/host' }] } } }) } },
    { name: 'stack-compose-write-bind-own-folder', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'bind', source: '@CWD@/data', target: '/d' }] } } }) }, setup: ownFolder('data') },
    { name: 'stack-compose-write-bind-own-folder-missing', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'bind', source: '@CWD@/data', target: '/d' }] } } }) } },
    { name: 'stack-compose-write-bind-allowed-folder', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'bind', source: '/data/shared/x', target: '/d' }] } } }) }, settings: { bindMounts: ['/data/shared'] } },
    { name: 'stack-compose-write-volume-protected', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'volume', source: 'data', target: '/d' }] } }, volumes: { data: { name: 'prod_pgdata', external: true } } }) }, settings: PROTECT },
    { name: 'stack-compose-write-volume-hidden', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'volume', source: 'data', target: '/d', read_only: true }] } }, volumes: { data: { name: 'agent_data', external: true } } }) }, settings: HIDE },
    { name: 'stack-compose-write-volume-protected-read-only', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'volume', source: 'data', target: '/d', read_only: true }] } }, volumes: { data: { name: 'prod_pgdata', external: true } } }) }, settings: PROTECT },
    { name: 'stack-compose-write-name-protected', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { container_name: 'postgres-new' } } }) }, settings: PROTECT },
    { name: 'stack-compose-write-label-hidden', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { labels: { 'qodalis.hidden': 'true' } } } }) }, settings: { hide: ['label:qodalis.hidden'] } },
    { name: 'stack-compose-write-mode-hidden', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { network_mode: 'container:internal-agent' } } }) }, settings: HIDE },
    { name: 'stack-compose-write-mode-service', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: {}, side: { network_mode: 'service:web' } } }) } },
    { name: 'stack-compose-write-volumes-from-protected', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes_from: ['container:postgres-prod:ro'] } } }) }, settings: PROTECT },
    { name: 'container-create-network-host-named', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', networks: [{ name: 'host' }] } } },
    { name: 'container-create-mode-chain', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', networkMode: 'container:hop' } }, setup: async (h) => { await made({ name: 'hostbox', image: 'nginx:1.27', networkMode: 'host' }, true)(h); await made({ name: 'hop', image: 'nginx:1.27', networkMode: 'container:hostbox' }, true)(h); } },
    { name: 'stack-compose-write-secret-outside', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: {} }, secrets: { token: { file: '/etc/shadow' } } }) } },
    { name: 'stack-compose-write-secret-own-folder', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: {} }, secrets: { token: { file: '@CWD@/token.txt' } } }) }, setup: ownFolder('token.txt') },
    { name: 'stack-compose-write-config-outside', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: {} }, configs: { app: { file: '/etc/passwd' } } }) } },
    { name: 'stack-compose-write-volume-driver-opts', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: {} }, volumes: { data: { driver_opts: { type: 'nfs', device: ':/export' } } } }) } },
    { name: 'stack-compose-write-network-host-named', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { networks: ['front'] } }, networks: { front: { name: 'host', external: true } } }) } },
    { name: 'stack-compose-write-runtime', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { runtime: 'nvidia' } } }) } },
    { name: 'stack-compose-write-gpus', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { gpus: [{ driver: 'nvidia', count: 1 }] } } }) } },
    { name: 'stack-compose-write-build-outside', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { build: { context: '/srv/other' } } } }) } },
    { name: 'stack-compose-write-build-ssh', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { build: { context: '@CWD@', ssh: ['default'] } } } }) }, setup: ownFolder('Dockerfile') },
    { name: 'stack-compose-write-build-ok', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { build: { context: '@CWD@', additional_contexts: { base: 'docker-image://alpine' } } } } }) }, setup: ownFolder('Dockerfile') },
    { name: 'stack-compose-write-volumes-from-privileged', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes_from: ['container:toolbox'] } } }) } },
    { name: 'stack-compose-write-replica-protected', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { scale: 3 } } }) }, settings: { protect: ['newapp-web-3'] } },
    { name: 'stack-compose-write-top-level-key', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: {} }, include: [{ path: 'other.yml' }] }) } },
    { name: 'stack-compose-write-service-key', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { use_api_socket: true } } }) } },
    { name: 'stack-compose-write-hook-privileged', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { post_start: [{ command: 'chown 1:1 /d', privileged: true }] } } }) } },
    { name: 'stack-compose-write-build-cache-local', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { build: { context: '@CWD@', cache_to: ['type=local,dest=/cache'] } } } }) }, setup: ownFolder('Dockerfile') },
    { name: 'stack-compose-write-network-driver-opts', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: {} }, networks: { front: { driver: 'macvlan', driver_opts: { parent: 'eth0' } } } }) } },
    { name: 'stack-compose-write-env-file-outside', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { env_file: [{ path: '/etc/shadow' }] } } }) } },
    { name: 'stack-compose-write-env-file-own-folder', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { env_file: [{ path: '@CWD@/app.env' }] } } }) }, setup: ownFolder('app.env') },
    { name: 'stack-compose-write-dockerfile-outside', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { build: { context: '@CWD@', dockerfile: '/etc/passwd' } } } }) } },
    { name: 'stack-compose-write-bind-stack-folder', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'bind', source: '@CWD@', target: '/d' }] } } }) } },
    { name: 'stack-compose-write-bind-nested', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'bind', source: '@CWD@/data', target: '/d' }] }, db: { volumes: [{ type: 'bind', source: '@CWD@/data/sub', target: '/s' }] } } }) }, setup: ownFolder('data/sub/') },
    { name: 'container-create-bind-nested', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', mounts: [{ type: 'bind', source: '/data/shared/a', destination: '/a' }, { type: 'bind', source: '/data/shared/a/b', destination: '/b' }] } }, settings: { bindMounts: ['/data/shared'] } },
    { name: 'stack-compose-write-logging-driver', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { logging: { driver: 'gelf', options: { 'gelf-address': 'udp://logs:12201' } } } } }) } },
    { name: 'stack-compose-write-logging-driver-allowed', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { logging: { driver: 'json-file', options: { 'max-size': '10m' } } } } }) } },
    { name: 'stack-compose-write-annotation', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { annotations: { 'run.oci.keep_original_groups': '1' } } } }) } },
    { name: 'stack-compose-write-external-network-macvlan', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { networks: ['front'] } }, networks: { front: { name: 'lan', external: true } } }) } },
    { name: 'stack-compose-write-build-context-nested', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'bind', source: '@CWD@/data', target: '/d' }], build: { context: '@CWD@/data/sub' } } } }) }, setup: ownFolder('data/sub/', 'data/sub/Dockerfile') },
    { name: 'stack-compose-write-secret-nested', method: 'PUT', path: '/admin/stacks/newapp/compose', body: { content: composeWith({ name: 'newapp', services: { web: { volumes: [{ type: 'bind', source: '@CWD@/data', target: '/d' }] } }, secrets: { token: { file: '@CWD@/data/token.txt' } } }) }, setup: ownFolder('data/token.txt') },
    { name: 'container-create-log-driver', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', logDriver: 'gelf', logOptions: { 'gelf-address': 'udp://logs:12201' } } } },
    { name: 'container-create-network-macvlan', method: 'POST', path: '/admin/containers', body: { spec: { image: 'nginx:1.27', networks: [{ name: 'lan' }] } } },
    { name: 'stack-up-privileged', method: 'POST', path: '/admin/stacks/priv-demo/up', body: {}, setup: withStack('priv-demo', composeWith({ name: 'priv-demo', services: { web: { privileged: true } } })) },
    { name: 'stack-up-bind-outside', method: 'POST', path: '/admin/stacks/bind-demo/up', body: {}, setup: withStack('bind-demo', composeWith({ name: 'bind-demo', services: { web: { volumes: [{ type: 'bind', source: '/etc', target: '/host' }] } } })) },
    { name: 'stack-up-rules-ok', method: 'POST', path: '/admin/stacks/ok-demo/up', body: {}, setup: (h) => { withStack('ok-demo', composeWith({ name: 'ok-demo', services: { web: { volumes: [{ type: 'bind', source: '@CWD@/html', target: '/h' }] } } }))(h); mkdirSync(join(h.composeRoot, 'ok-demo', 'html')); }, waitOperation: true },
    ...REGISTRY_REST_SCENARIOS,
];

async function withHarness<T>(label: string, settings: Settings | undefined, deadHost: boolean | undefined, run: (h: DockerHarness, app: http.Server) => Promise<T>, setup?: (h: DockerHarness) => void | Promise<void>, engine?: FakeEngineOptions): Promise<T> {
    const h = await startDocker({ unix: true, settings, ...(engine ? { engine } : {}) });
    // The server is bound to 127.0.0.1 explicitly and handed to supertest listening. `request(app)` would let supertest
    // bind the wildcard address on a random port for every request, and on macOS another process that holds the same port
    // on 127.0.0.1 (any other test run's fake engine) then takes the connection: "socket hang up", a stray 404, a hang.
    const app = http.createServer(h.cli.app);
    await new Promise<void>((resolve, reject) => app.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
        await setup?.(h);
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
            if (next !== undefined && !/^--?[A-Za-z]/.test(next) && !['--json', '--all', '--yes', '--force', '--volumes', '--internal', '--timestamps', '--follow', '--rm', '--privileged', '--init', '--no-healthcheck', '-d', '-P', '-t', '-i', '-it', '--read-only'].includes(w)) {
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
                return normalizeEndpoint(JSON.stringify({ command: scenario.line + (scenario.settings ? ` ${JSON.stringify(scenario.settings)}` : '') + (scenario.deadHost ? ' [+ host remote: tcp://127.0.0.1:1]' : '') + (scenario.sessions ? ' [sessions]' : '') + (scenario.engine ? ` [engine ${JSON.stringify(scenario.engine)}]` : ''), exitCode: result.exitCode, outputs: result.outputs }), h.engine.endpoint, h.composeRoot);
            }, scenario.setup, scenario.engine);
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
                let body = s.body;
                if (s.edit) {
                    const read = await request(app).get(`${DOCKER}/admin/containers/${s.edit.container}/spec`);
                    body = { spec: s.edit.change(read.body.spec), ...(s.edit.extra ?? {}) };
                }
                let req = request(app)[s.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete'](`${DOCKER}${s.path}`);
                if (body !== undefined) req = req.send(body as object);
                const res = await req;
                // a password in a request body is never written down, not even in the expected files
                const shown = body === undefined ? '' : ` ${JSON.stringify(body, (key, value) => (key === 'password' ? '***' : value))}`;
                const entry: Record<string, unknown> = { request: `${s.method} ${s.path}${shown}`, status: res.status, body: res.body };
                if (s.waitOperation) {
                    const opId = `op-${(s.priorOps ?? 0) + 1}`;
                    await until(async () => (await request(app).get(`${DOCKER}/operations/${opId}`)).body.operation.state !== 'running');
                    entry.operation = (await request(app).get(`${DOCKER}/operations/${opId}`)).body.operation;
                }
                return normalizeEndpoint(JSON.stringify(entry, null, 2), h.engine.endpoint, h.composeRoot) + '\n';
            }, s.setup, s.engine));
    }
    return files;
}
