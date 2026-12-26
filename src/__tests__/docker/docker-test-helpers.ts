/** A server with the Docker plugin on a fake engine, for the Docker tests. */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AuditEntry, CliEvent } from '@qodalis/cli-server-abstractions';
import { CliDockerBuilder, type CliDockerPluginResult, type DockerSettings } from '@qodalis/cli-server-plugin-docker';
import { createCliServer, type CliServerResult } from '../../create-cli-server';
import { FakeEngine, FIXTURE_NOW, FIXTURES_DIR, type FakeEngineOptions } from './fake-engine';

export interface ComposeCall {
    cwd: string;
    args: string[];
    env: Record<string, string>;
    /** The other `<key>=<value>` lines of the call (`up-file-mode`, `docker-config-content`, ...). */
    records: Record<string, string>;
}

/** The fake compose CLI of the fixtures (a shell script that records its calls). */
export const FAKE_COMPOSE = join(FIXTURES_DIR, 'compose', 'fake-compose.sh');

export const DOCKER = '/api/v1/qcli/docker';

export interface DockerHarness {
    cli: CliServerResult;
    engine: FakeEngine;
    plugin: CliDockerPluginResult;
    settings: DockerSettings;
    audit: AuditEntry[];
    events: CliEvent[];
    /** The folder that stands for the fixtures' `/srv` (the compose file of `shop` is under it; it is the default `composeRoots`). */
    composeRoot: string;
    /** The server's data folder (the plugin's own is `<dataDir>/plugin-data/docker`, the private compose files are under its `tmp/`). */
    dataDir: string;
    /** The calls the fake compose CLI received (`fixtures/compose/fake-compose.sh`), oldest first. */
    composeCalls(): ComposeCall[];
    dispose(): Promise<void>;
}

export interface DockerHarnessOptions {
    settings?: Partial<DockerSettings>;
    engine?: FakeEngineOptions;
    /** Serve the fake on a unix socket in a temporary folder. */
    unix?: boolean;
    /** Do not mount the plugin on the server (the caller does). */
    noMount?: boolean;
    /** Turn the server's MCP endpoint on. */
    mcp?: boolean;
    /** The service's test hooks (`pullSilenceMs`). */
    testing?: { pullSilenceMs?: number; composeTimeoutMs?: number; composeDownTimeoutMs?: number; suffix?: () => string; progressTickMs?: number; now?: () => Date; sampler?: boolean };
    /** Add the plugin's audit to this array (default true). */
    withAudit?: boolean;
    /** Do not give the plugin a data folder (the private compose files then use a fresh folder under the system temporary folder). */
    noDataDir?: boolean;
    /** The plugin's logger (its warnings), as an array the harness collects the messages in. */
    logs?: string[];
}


export async function startDocker(options: DockerHarnessOptions = {}): Promise<DockerHarness> {
    const dir = options.unix ? mkdtempSync(join(tmpdir(), 'qd-')) : undefined;
    // The fixtures' /srv is a real folder here, so the compose file can be read (it must be under a composeRoot)
    const composeRoot = realpathSync(mkdtempSync(join(tmpdir(), 'qd-srv-')));
    mkdirSync(join(composeRoot, 'shop'));
    copyFileSync(join(FIXTURES_DIR, 'compose', 'shop.yml'), join(composeRoot, 'shop', 'docker-compose.yml'));
    // a folder with a compose file and no containers: the stack `analytics`, listed as down
    mkdirSync(join(composeRoot, 'analytics'));
    copyFileSync(join(FIXTURES_DIR, 'compose', 'analytics.yml'), join(composeRoot, 'analytics', 'compose.yaml'));
    // the plugin's own data folder (the private compose files go under tmp/) and the server's (outside the compose root)
    const serverDataDir = realpathSync(mkdtempSync(join(tmpdir(), 'qd-data-')));
    const dataDir = join(serverDataDir, 'plugin-data', 'docker');
    mkdirSync(dataDir, { recursive: true });
    const composeLog = join(composeRoot, '.compose-calls.log');
    const composeMarker = join(composeRoot, '.compose-down');
    const previousEnv = { log: process.env.FAKE_COMPOSE_LOG, marker: process.env.FAKE_COMPOSE_DOWN_MARKER };
    process.env.FAKE_COMPOSE_LOG = composeLog;
    process.env.FAKE_COMPOSE_DOWN_MARKER = composeMarker;
    const engine = await new FakeEngine({ composeRoot, composeDownMarker: composeMarker, ...options.engine, ...(dir ? { socketPath: join(dir, 'e.sock') } : {}) }).listen();
    // The tests run as an anonymous caller unless they say otherwise (allowUnprotected: false)
    const settings: DockerSettings = {
        endpoint: engine.endpoint,
        tlsVerify: true,
        hosts: {},
        readOnly: false,
        hide: [],
        protect: [],
        timeoutSeconds: 15,
        composeRoots: [composeRoot],
        composeCommand: FAKE_COMPOSE,
        composeTimeoutSeconds: 900,
        composeHosts: ['local'],
        composeEnv: ['FAKE_COMPOSE_LOG', 'FAKE_COMPOSE_DOWN_MARKER'],
        allowUnprotected: true,
        ...options.settings,
    };
    const audit: AuditEntry[] = [];
    const events: CliEvent[] = [];
    let counter = 0;
    let suffixes = 0;
    const builder = new CliDockerBuilder()
        .setSettings(() => settings)
        .setConsoleDir(false)
        .setDataDirs(...((options.noDataDir ? [] : [dataDir, serverDataDir]) as [string, string]))
        .setTesting({ statsGapMs: 0, now: () => FIXTURE_NOW, newId: () => `op-${++counter}`, progressTickMs: 0, sampler: false, suffix: () => (++suffixes).toString(16).padStart(6, '0'), ...options.testing });
    if (options.logs) builder.setLogger({ warn: (text: string, ...args: unknown[]) => void options.logs!.push([text, ...args.map(String)].join(' ')) });
    if (options.withAudit !== false) builder.setAudit(async (entry) => void audit.push({ timestamp: FIXTURE_NOW.getTime(), ...entry }));
    const plugin = builder.build();
    const cli = createCliServer({ serverPlugins: false, ...(options.mcp ? { mcp: {} } : {}) });
    cli.eventBus.subscribe('*', (event) => void events.push(event));
    if (!options.noMount) cli.mountPlugin(plugin);
    return {
        cli,
        engine,
        plugin,
        settings,
        composeRoot,
        dataDir: serverDataDir,
        composeCalls: () => {
            if (!existsSync(composeLog)) return [];
            return readFileSync(composeLog, 'utf8')
                .split('--- call\n')
                .filter(Boolean)
                .map((block) => {
                    const call: ComposeCall = { cwd: '', args: [], env: {}, records: {} };
                    for (const line of block.split('\n').filter(Boolean)) {
                        if (line.startsWith('cwd=')) call.cwd = line.slice(4);
                        else if (line.startsWith('arg=')) call.args.push(line.slice(4));
                        else if (line.startsWith('env.')) call.env[line.slice(4, line.indexOf('='))] = line.slice(line.indexOf('=') + 1);
                        else if (line.includes('=')) call.records[line.slice(0, line.indexOf('='))] = line.slice(line.indexOf('=') + 1);
                    }
                    return call;
                });
        },
        audit,
        events,
        dispose: async () => {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            // the server's own timers (copies heartbeats, event stats) are stopped too: one server per test would leave them running in the worker
            cli.copies.stop();
            cli.eventBus.stats?.stop();
            await cli.eventBus.stop();
            // close the engine first (it releases held pulls and drops sockets, so the operations end), then stop the compose
            // children and wait for the running operations: nothing may write into the folders that are removed next
            await engine.close();
            await plugin.dispose();
            const remove = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
            if (dir) remove(dir);
            remove(composeRoot);
            remove(serverDataDir);
            if (previousEnv.log === undefined) delete process.env.FAKE_COMPOSE_LOG;
            else process.env.FAKE_COMPOSE_LOG = previousEnv.log;
            if (previousEnv.marker === undefined) delete process.env.FAKE_COMPOSE_DOWN_MARKER;
            else process.env.FAKE_COMPOSE_DOWN_MARKER = previousEnv.marker;
        },
    };
}

/** Waits until `cond` holds (polling), or fails after `ms`. */
export async function until(cond: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
    const start = Date.now();
    while (!(await cond())) {
        if (Date.now() - start > ms) throw new Error('timeout');
        await new Promise((r) => setTimeout(r, 10));
    }
}

/** The address of a unix-socket fake, as the expected files show it. */
export const normalizeEndpoint = (text: string, endpoint: string, composeRoot?: string): string => {
    const normalized = text.split(endpoint.replace(/^unix:\/\//, '')).join('/var/run/docker.sock');
    return composeRoot ? normalized.split(`${composeRoot}/`).join('/srv/').split(`${composeRoot}"`).join('/srv"') : normalized;
};
