/**
 * The scenarios of section 14 (registries, stack containers, the Console's lists) for the expected files: they are added to
 * `COMMAND_SCENARIOS` and `REST_SCENARIOS` of `transcripts.ts`. The fixture logins are the ones of
 * `plugins/docker/fixtures/engine/registries.json`; a request body's `password` is written as `***` in the expected files
 * (see `buildRestAnswers`), and nothing the plugin answers may contain a password: `docker-registries.test.ts` greps for them.
 */
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DockerHarness } from './docker-test-helpers';
import { ENGINE_FIXTURES } from './fake-engine';
import type { CommandScenario, RestScenario } from './transcripts';

type Login = { username: string; password: string };
/** The fixture logins by server (`registries.json` of the engine fixtures). */
export const FIXTURE_LOGINS: Record<string, Login> = JSON.parse(readFileSync(join(ENGINE_FIXTURES, 'registries.json'), 'utf8'));
export const FIXTURE_SERVERS = Object.keys(FIXTURE_LOGINS);
/** Passwords used by scenarios that must be refused (they are secrets too: nothing may answer them). */
export const WRONG_PASSWORDS = ['not-the-password-1', 'p-unknown-2', 'stored-wrong-3', 'long-password-4'];
/** Every password of the registry scenarios: none may appear in any answer, transcript, log or audit entry. */
export const ALL_PASSWORDS = [...Object.values(FIXTURE_LOGINS).map((l) => l.password), ...WRONG_PASSWORDS];

const HIDE = { hide: ['internal-*'] };
const PROTECT = { protect: ['postgres*'] };
const login = (server: string) => ({ server, ...(({ username, password }) => ({ username, password }))(FIXTURE_LOGINS[server]) });

/** The plugin's own data folder of a harness. */
export const pluginDataDir = (h: DockerHarness): string => join(h.dataDir, 'plugin-data', 'docker');

/** Writes the registries file as it is kept (0600): for entries a login through the engine could not make (a wrong password, 50 of them). */
export function writeStore(h: DockerHarness, entries: Array<{ server: string; username: string; password: string }>): void {
    const at = '2026-12-04T10:15:00Z';
    mkdirSync(pluginDataDir(h), { recursive: true });
    writeFileSync(join(pluginDataDir(h), 'registries.json'), JSON.stringify({ registries: entries.map((e) => ({ ...e, addedBy: 'anonymous', addedAt: at, updatedAt: at })) }), { mode: 0o600 });
}

/** Adds the fixture logins through the service (the engine of the fixtures accepts them). */
const withLogins = (...servers: string[]) => async (h: DockerHarness) => {
    // the scenario may be read-only: the logins were there before
    const readOnly = h.settings.readOnly;
    h.settings.readOnly = false;
    try {
        for (const s of servers) await h.plugin.service.addRegistry(undefined, login(s));
    } finally {
        h.settings.readOnly = readOnly;
    }
};
const storedWrong = (server: string) => (h: DockerHarness) => writeStore(h, [{ server, username: FIXTURE_LOGINS[server].username, password: 'stored-wrong-3' }]);
const fifty = (h: DockerHarness) => writeStore(h, Array.from({ length: 50 }, (_, i) => ({ server: `r${String(i + 1).padStart(2, '0')}.example.com`, username: 'u', password: `pw-${i}` })));
/** A request body for POST /admin/registries. */
const add = (server: string, username: string, password: string) => ({ server, username, password });
const CI = login('registry.example.com');
/** A stack folder with a compose file (the fake compose answers `up` of `leak-*` by echoing the logins it was given). */
const stackFolder = (name: string) => (h: DockerHarness) => {
    mkdirSync(join(h.composeRoot, name), { recursive: true });
    writeFileSync(join(h.composeRoot, name, 'compose.yaml'), 'services:\n  web:\n    image: busybox:musl\n');
};
/** A stack folder that holds a link to the server's data folder: it is ignored. */
const holder = (h: DockerHarness) => {
    stackFolder('holder')(h);
    symlinkSync(h.dataDir, join(h.composeRoot, 'holder', 'data'));
};
const NEW_FILE = 'services:\n  web:\n    image: nginx:1.27\n';
const PRIVATE_LABEL = join(tmpdir(), 'qcli-docker-fixture', 'compose.json');

export const REGISTRY_COMMAND_SCENARIOS: CommandScenario[] = [
    { line: 'docker registries' },
    { line: 'docker registries', setup: withLogins('registry.example.com', 'ghcr.io') },
    { line: 'docker registries --json', setup: withLogins('registry.example.com', 'ghcr.io') },
    { line: 'docker login registry.example.com' },
    { line: 'docker login registry.example.com --username ci' },
    { line: 'docker login' },
    { line: 'docker login registry.example.com --password secret-on-the-line' },
    { line: 'docker login bad!host' },
    { line: 'docker login registry.example.com', settings: { readOnly: true } },
    { line: 'docker logout registry.example.com --yes', setup: withLogins('registry.example.com') },
    { line: 'docker logout registry.example.com', setup: withLogins('registry.example.com') },
    { line: 'docker logout https://registry.example.com/v2/ -y', setup: withLogins('registry.example.com') },
    { line: 'docker logout nope.example.com --yes' },
    { line: 'docker logout' },
    { line: 'docker logout registry.example.com --yes', setup: withLogins('registry.example.com'), settings: { readOnly: true } },
    { line: 'docker networks connect backnet toolbox' },
    { line: 'docker networks connect backnet toolbox --alias tb' },
    { line: 'docker networks connect bridge toolbox' },
    { line: 'docker networks connect host toolbox' },
    { line: 'docker networks connect backnet' },
    { line: 'docker networks connect backnet internal-agent', settings: HIDE },
    { line: 'docker networks connect backnet postgres-prod', settings: PROTECT },
    { line: 'docker networks connect nope toolbox' },
    { line: 'docker networks connect lan toolbox', settings: { allowPrivileged: false } },
    { line: 'docker networks connect lan toolbox', settings: { allowPrivileged: true } },
    { line: 'docker networks connect backnet toolbox', settings: { readOnly: true } },
    { line: 'docker networks disconnect shop_default web' },
    { line: 'docker networks disconnect shop_default web --force' },
    { line: 'docker networks disconnect shop_default' },
    { line: 'docker networks disconnect none web' },
    { line: 'docker networks disconnect shop_default web', settings: { readOnly: true } },
    { line: 'docker stacks', settings: { protect: ['db'] } },
    { line: 'docker volumes inspect prod_pgdata', settings: PROTECT },
    { line: 'docker volumes inspect shop_pgdata', settings: { hide: ['db'] } },
];

const connect = (name: string, network: string, body: unknown, extra: Partial<RestScenario> = {}): RestScenario => ({ name, method: 'POST', path: `/admin/networks/${network}/connect`, body, ...extra });
const disconnect = (name: string, network: string, body: unknown, extra: Partial<RestScenario> = {}): RestScenario => ({ name, method: 'POST', path: `/admin/networks/${network}/disconnect`, body, ...extra });

export const REGISTRY_REST_SCENARIOS: RestScenario[] = [
    // ---- 14.1 registries
    { name: 'registries-empty', method: 'GET', path: '/admin/registries' },
    { name: 'registries-list', method: 'GET', path: '/admin/registries', setup: withLogins('registry.example.com', 'ghcr.io', 'docker.io') },
    { name: 'registry-add', method: 'POST', path: '/admin/registries', body: add('registry.example.com', CI.username, CI.password) },
    { name: 'registry-add-normalized', method: 'POST', path: '/admin/registries', body: add('HTTPS://Registry.Example.com/v2/path/', CI.username, CI.password) },
    { name: 'registry-add-hub', method: 'POST', path: '/admin/registries', body: add('https://index.docker.io/v1/', FIXTURE_LOGINS['docker.io'].username, FIXTURE_LOGINS['docker.io'].password) },
    { name: 'registry-add-wrong-password', method: 'POST', path: '/admin/registries', body: add('registry.example.com', CI.username, 'not-the-password-1') },
    { name: 'registry-add-unknown-registry', method: 'POST', path: '/admin/registries', body: add('other.example.org', 'u', 'p-unknown-2') },
    { name: 'registry-add-duplicate', method: 'POST', path: '/admin/registries', body: add('registry.example.com', CI.username, CI.password), setup: withLogins('registry.example.com') },
    { name: 'registry-add-duplicate-hub-alias', method: 'POST', path: '/admin/registries', body: add('registry-1.docker.io', FIXTURE_LOGINS['docker.io'].username, FIXTURE_LOGINS['docker.io'].password), setup: withLogins('docker.io') },
    { name: 'registry-add-too-many', method: 'POST', path: '/admin/registries', body: add('ghcr.io', FIXTURE_LOGINS['ghcr.io'].username, FIXTURE_LOGINS['ghcr.io'].password), setup: fifty },
    { name: 'registry-add-no-body', method: 'POST', path: '/admin/registries', body: {} },
    { name: 'registry-add-server-bad', method: 'POST', path: '/admin/registries', body: add('bad host!', 'u', 'p') },
    { name: 'registry-add-server-long', method: 'POST', path: '/admin/registries', body: add('a'.repeat(254), 'u', 'p') },
    { name: 'registry-add-server-control', method: 'POST', path: '/admin/registries', body: add('reg\u0007istry.example.com', 'u', 'p') },
    { name: 'registry-add-username-empty', method: 'POST', path: '/admin/registries', body: add('registry.example.com', '', 'p') },
    { name: 'registry-add-username-colon', method: 'POST', path: '/admin/registries', body: add('registry.example.com', 'a:b', 'p') },
    { name: 'registry-add-username-long', method: 'POST', path: '/admin/registries', body: add('registry.example.com', 'u'.repeat(256), 'p') },
    { name: 'registry-add-username-control', method: 'POST', path: '/admin/registries', body: add('registry.example.com', 'u\nx', 'p') },
    { name: 'registry-add-password-empty', method: 'POST', path: '/admin/registries', body: add('registry.example.com', 'ci', '') },
    { name: 'registry-add-password-long', method: 'POST', path: '/admin/registries', body: add('registry.example.com', 'ci', `long-password-4${'x'.repeat(4082)}`) },
    { name: 'registry-add-password-control', method: 'POST', path: '/admin/registries', body: add('registry.example.com', 'ci', 'pw\u0000x') },
    { name: 'registry-add-unknown-host', method: 'POST', path: '/admin/registries?host=nope', body: add('registry.example.com', CI.username, CI.password) },
    { name: 'registry-add-read-only', method: 'POST', path: '/admin/registries', body: add('registry.example.com', CI.username, CI.password), settings: { readOnly: true } },
    { name: 'registry-add-unprotected-refused', method: 'POST', path: '/admin/registries', body: add('registry.example.com', CI.username, CI.password), settings: { allowUnprotected: false } },
    { name: 'registry-update-password', method: 'PUT', path: '/admin/registries/registry.example.com', body: { password: CI.password }, setup: withLogins('registry.example.com') },
    { name: 'registry-update-wrong-password', method: 'PUT', path: '/admin/registries/registry.example.com', body: { password: 'not-the-password-1' }, setup: withLogins('registry.example.com') },
    { name: 'registry-update-username-refused', method: 'PUT', path: '/admin/registries/registry.example.com', body: { username: 'someone-else' }, setup: withLogins('registry.example.com') },
    { name: 'registry-update-encoded-server', method: 'PUT', path: '/admin/registries/https%3A%2F%2FRegistry.Example.com%2Fv2%2F', body: { username: 'ci' }, setup: withLogins('registry.example.com') },
    { name: 'registry-update-unknown', method: 'PUT', path: '/admin/registries/nope.example.com', body: { password: 'p-unknown-2' } },
    { name: 'registry-update-empty', method: 'PUT', path: '/admin/registries/registry.example.com', body: {}, setup: withLogins('registry.example.com') },
    { name: 'registry-update-invalid', method: 'PUT', path: '/admin/registries/registry.example.com', body: { username: '' }, setup: withLogins('registry.example.com') },
    { name: 'registry-update-read-only', method: 'PUT', path: '/admin/registries/registry.example.com', body: { password: CI.password }, setup: withLogins('registry.example.com'), settings: { readOnly: true } },
    { name: 'registry-delete', method: 'DELETE', path: '/admin/registries/registry.example.com', setup: withLogins('registry.example.com', 'ghcr.io') },
    { name: 'registry-delete-hub-alias', method: 'DELETE', path: '/admin/registries/https%3A%2F%2Findex.docker.io%2Fv1%2F', setup: withLogins('docker.io') },
    { name: 'registry-delete-unknown', method: 'DELETE', path: '/admin/registries/nope.example.com' },
    { name: 'registry-delete-read-only', method: 'DELETE', path: '/admin/registries/registry.example.com', setup: withLogins('registry.example.com'), settings: { readOnly: true } },
    { name: 'registry-test-ok', method: 'POST', path: '/admin/registries/registry.example.com/test', setup: withLogins('registry.example.com') },
    { name: 'registry-test-refused', method: 'POST', path: '/admin/registries/registry.example.com/test', setup: storedWrong('registry.example.com') },
    { name: 'registry-test-unknown', method: 'POST', path: '/admin/registries/nope.example.com/test' },
    { name: 'registry-test-unknown-host', method: 'POST', path: '/admin/registries/registry.example.com/test?host=nope', setup: withLogins('registry.example.com') },
    { name: 'registry-test-unreachable', method: 'POST', path: '/admin/registries/registry.example.com/test?host=remote', setup: withLogins('registry.example.com'), settings: { hosts: { remote: { endpoint: 'tcp://127.0.0.1:1' } } } },
    // every pull sends the login of the image's registry
    { name: 'pull-private', method: 'POST', path: '/images/pull', body: { image: 'registry.example.com/team/app:1.0' }, setup: withLogins('registry.example.com'), waitOperation: true },
    { name: 'pull-private-no-login', method: 'POST', path: '/images/pull', body: { image: 'registry.example.com/team/app:1.0' }, waitOperation: true },
    { name: 'pull-private-wrong-login', method: 'POST', path: '/images/pull', body: { image: 'registry.example.com/team/app:1.0' }, setup: storedWrong('registry.example.com'), waitOperation: true },
    { name: 'pull-private-hub', method: 'POST', path: '/images/pull', body: { image: 'acme/private:2' }, setup: withLogins('docker.io'), waitOperation: true },
    { name: 'pull-private-hub-no-login', method: 'POST', path: '/images/pull', body: { image: 'acme/private:2' }, waitOperation: true },
    // ---- 14.2 containers of stacks
    { name: 'container-spec-stack-unmanaged', method: 'GET', path: '/admin/containers/scheduler/spec' },
    { name: 'container-spec-stack-no-roots', method: 'GET', path: '/admin/containers/web/spec', settings: { composeRoots: [] } },
    { name: 'container-spec-stack-protected-member', method: 'GET', path: '/admin/containers/web/spec', settings: { protect: ['db'] } },
    { name: 'container-spec-stack-protected', method: 'GET', path: '/admin/containers/db/spec', settings: { protect: ['db'] } },
    { name: 'container-spec-stack-no-compose', method: 'GET', path: '/admin/containers/web/spec', settings: { composeCommand: '/nonexistent/docker compose' } },
    { name: 'container-update-stack-unmanaged-in-place', method: 'PUT', path: '/admin/containers/scheduler', edit: { container: 'scheduler', change: (s) => ({ ...s, memoryBytes: 67108864 }) }, waitOperation: true },
    { name: 'container-update-stack-unmanaged-recreate', method: 'PUT', path: '/admin/containers/scheduler', edit: { container: 'scheduler', change: (s) => ({ ...s, env: [...(s.env ?? []), 'EXTRA=1'] }) }, settings: { allowPrivileged: true }, waitOperation: true },
    { name: 'container-update-stack-no-roots', method: 'PUT', path: '/admin/containers/web', edit: { container: 'web', change: (s) => ({ ...s, workdir: '/srv' }) }, settings: { composeRoots: [], allowPrivileged: true }, waitOperation: true },
    { name: 'container-update-stack-managed-protected-member', method: 'PUT', path: '/admin/containers/web', body: { spec: { image: 'nginx:1.27' } }, settings: { protect: ['db'] } },
    // ---- 14.3 stacks
    { name: 'stacks-protected-member', method: 'GET', path: '/stacks', settings: { protect: ['db'] } },
    { name: 'stacks-hidden-member', method: 'GET', path: '/stacks', settings: { hide: ['cache'] } },
    { name: 'stacks-no-compose-cli', method: 'GET', path: '/stacks', settings: { composeCommand: '/nonexistent/docker compose' } },
    { name: 'stacks-no-roots', method: 'GET', path: '/stacks', settings: { composeRoots: [] } },
    { name: 'stacks-compose-host-off', method: 'GET', path: '/stacks', settings: { composeHosts: [] } },
    { name: 'stack-shop-no-roots', method: 'GET', path: '/stacks/shop', settings: { composeRoots: [] } },
    { name: 'stack-logs-shop', method: 'GET', path: '/stacks/shop/logs' },
    { name: 'stack-logs-shop-tail', method: 'GET', path: '/stacks/shop/logs?tail=1' },
    { name: 'stack-logs-shop-since', method: 'GET', path: '/stacks/shop/logs?since=2026-12-04T08:00:06Z' },
    { name: 'stack-logs-jobs', method: 'GET', path: '/stacks/jobs/logs' },
    { name: 'stack-logs-down', method: 'GET', path: '/stacks/analytics/logs' },
    { name: 'stack-logs-unknown', method: 'GET', path: '/stacks/nope/logs' },
    { name: 'stack-logs-bad-tail', method: 'GET', path: '/stacks/shop/logs?tail=0' },
    { name: 'stack-logs-bad-since', method: 'GET', path: '/stacks/shop/logs?since=yesterday' },
    { name: 'stack-logs-hidden-member', method: 'GET', path: '/stacks/shop/logs', settings: { hide: ['cache'] } },
    { name: 'stack-logs-unknown-host', method: 'GET', path: '/stacks/shop/logs?host=nope' },
    // a label that points into the plugin's private folder (here `<system tmp>/qcli-docker-fixture/compose.json`, where an `up` without a data folder ran)
    { name: 'stack-shop-private-label', method: 'GET', path: '/stacks/shop', engine: { configFilesLabel: PRIVATE_LABEL } },
    { name: 'stack-jobs-private-label', method: 'GET', path: '/stacks/jobs', engine: { configFilesLabel: PRIVATE_LABEL } },
    { name: 'container-web-private-label', method: 'GET', path: '/containers/web', engine: { configFilesLabel: PRIVATE_LABEL } },
    { name: 'containers-jobs-private-label', method: 'GET', path: '/containers?stack=jobs', engine: { configFilesLabel: PRIVATE_LABEL } },
    // ---- 14.7 rules found in review
    { name: 'stack-compose-write-protected-member', method: 'PUT', path: '/admin/stacks/shop/compose', body: { content: NEW_FILE }, settings: { protect: ['db'] } },
    { name: 'stack-compose-write-hidden-member', method: 'PUT', path: '/admin/stacks/shop/compose', body: { content: NEW_FILE }, settings: { hide: ['cache'] } },
    { name: 'stack-compose-delete-protected-member', method: 'DELETE', path: '/admin/stacks/shop/compose', settings: { protect: ['db'] } },
    { name: 'stack-compose-delete-hidden-member', method: 'DELETE', path: '/admin/stacks/shop/compose', settings: { hide: ['cache'] } },
    { name: 'stack-compose-delete-with-containers', method: 'DELETE', path: '/admin/stacks/shop/compose' },
    { name: 'stacks-data-folder-ignored', method: 'GET', path: '/stacks', setup: holder },
    { name: 'stack-data-folder-ignored', method: 'GET', path: '/stacks/holder', setup: holder },
    { name: 'stack-data-folder-up', method: 'POST', path: '/admin/stacks/holder/up', body: {}, setup: holder },
    { name: 'stack-data-folder-write', method: 'PUT', path: '/admin/stacks/holder/compose', body: { content: NEW_FILE }, setup: holder },
    { name: 'stack-data-folder-delete', method: 'DELETE', path: '/admin/stacks/holder/compose', setup: holder },
    { name: 'stack-up-login-redacted', method: 'POST', path: '/admin/stacks/leak-demo/up', body: {}, setup: async (h) => { stackFolder('leak-demo')(h); await withLogins('registry.example.com', 'docker.io')(h); }, waitOperation: true },
    // ---- 14.4 volumes and networks
    { name: 'volume-pgdata', method: 'GET', path: '/volumes/shop_pgdata' },
    { name: 'volume-pgdata-hidden-user', method: 'GET', path: '/volumes/shop_pgdata', settings: { hide: ['db'] } },
    { name: 'volume-prod-protected', method: 'GET', path: '/volumes/prod_pgdata', settings: PROTECT },
    connect('network-connect', 'backnet', { container: 'toolbox' }),
    connect('network-connect-aliases', 'backnet', { container: 'toolbox', aliases: ['tb', 'box.internal'] }),
    connect('network-connect-bridge', 'bridge', { container: 'toolbox' }),
    connect('network-connect-host', 'host', { container: 'toolbox' }),
    connect('network-connect-none', 'none', { container: 'toolbox' }),
    connect('network-connect-protected', 'backnet', { container: 'postgres-prod' }, { settings: PROTECT }),
    connect('network-connect-hidden', 'backnet', { container: 'internal-agent' }, { settings: HIDE }),
    connect('network-connect-unknown-network', 'nope', { container: 'toolbox' }),
    connect('network-connect-unknown-container', 'backnet', { container: 'nope' }),
    connect('network-connect-ambiguous', 'backnet', { container: 'aa11bb' }),
    connect('network-connect-no-container', 'backnet', {}),
    connect('network-connect-bad-aliases', 'backnet', { container: 'toolbox', aliases: ['bad alias'] }),
    connect('network-connect-too-many-aliases', 'backnet', { container: 'toolbox', aliases: Array.from({ length: 21 }, (_, i) => `a${i}`) }),
    connect('network-connect-driver', 'lan', { container: 'toolbox' }, { settings: { allowPrivileged: false } }),
    connect('network-connect-driver-allowed', 'lan', { container: 'toolbox' }, { settings: { allowPrivileged: true } }),
    connect('network-connect-read-only', 'backnet', { container: 'toolbox' }, { settings: { readOnly: true } }),
    connect('network-connect-unprotected-refused', 'backnet', { container: 'toolbox' }, { settings: { allowUnprotected: false } }),
    connect('network-connect-unknown-host', 'backnet', { container: 'toolbox' }, { path: '/admin/networks/backnet/connect?host=nope' }),
    disconnect('network-disconnect', 'shop_default', { container: 'web' }),
    disconnect('network-disconnect-force', 'shop_default', { container: 'web', force: true }),
    disconnect('network-disconnect-host', 'host', { container: 'web' }),
    disconnect('network-disconnect-protected', 'shop_default', { container: 'postgres-prod' }, { settings: PROTECT }),
    disconnect('network-disconnect-bad-force', 'shop_default', { container: 'web', force: 'yes' }),
    disconnect('network-disconnect-no-container', 'shop_default', {}),
    disconnect('network-disconnect-read-only', 'shop_default', { container: 'web' }, { settings: { readOnly: true } }),
];
