/** A server with the Docker plugin on a fake engine, for the Docker tests. */
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AuditEntry, CliEvent } from '@qodalis/cli-server-abstractions';
import { CliDockerBuilder, type CliDockerPluginResult, type DockerSettings } from '@qodalis/cli-server-plugin-docker';
import { createCliServer, type CliServerResult } from '../../create-cli-server';
import { FakeEngine, FIXTURE_NOW, FIXTURES_DIR, type FakeEngineOptions } from './fake-engine';

export const DOCKER = '/api/v1/qcli/docker';

export interface DockerHarness {
    cli: CliServerResult;
    engine: FakeEngine;
    plugin: CliDockerPluginResult;
    settings: DockerSettings;
    audit: AuditEntry[];
    events: CliEvent[];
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
    /** Add the plugin's audit to this array (default true). */
    withAudit?: boolean;
}

/** The compose file of the fixtures for the stack `shop`, whatever the path in the labels. */
export const readFixtureCompose = (path: string): string | null => (path === '/srv/shop/docker-compose.yml' ? readFileSync(join(FIXTURES_DIR, 'compose', 'shop.yml'), 'utf8') : null);

export async function startDocker(options: DockerHarnessOptions = {}): Promise<DockerHarness> {
    const dir = options.unix ? mkdtempSync(join(tmpdir(), 'qd-')) : undefined;
    const engine = await new FakeEngine({ ...options.engine, ...(dir ? { socketPath: join(dir, 'e.sock') } : {}) }).listen();
    const settings: DockerSettings = { endpoint: engine.endpoint, tlsVerify: true, hosts: {}, readOnly: false, hide: [], protect: [], timeoutSeconds: 15, ...options.settings };
    const audit: AuditEntry[] = [];
    const events: CliEvent[] = [];
    let counter = 0;
    const builder = new CliDockerBuilder()
        .setSettings(() => settings)
        .setConsoleDir(false)
        .setTesting({ statsGapMs: 0, now: () => FIXTURE_NOW, newId: () => `op-${++counter}`, readTextFile: readFixtureCompose });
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
        audit,
        events,
        dispose: async () => {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            await engine.close();
            if (dir) rmSync(dir, { recursive: true, force: true });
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
export const normalizeEndpoint = (text: string, endpoint: string): string => text.split(endpoint.replace(/^unix:\/\//, '')).join('/var/run/docker.sock');
