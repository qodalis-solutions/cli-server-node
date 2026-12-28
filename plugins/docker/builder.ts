import type { Router } from 'express';
import type { CliChoiceRegistration, FlowStepType } from '@qodalis/cli-server-abstractions';
import { createDockerChoices } from './choices';
import {
    CLI_INSTALLED_PLUGIN,
    type AuditEntry,
    type CliConsoleModulePage,
    type CliInstalledPlugin,
    type CliPluginSocket,
    type ICliCache,
    type ICliEventBus,
    type ICliModule,
} from '@qodalis/cli-server-abstractions';
import { createDockerFlowSteps } from './flow-steps';
import { createDockerController, DOCKER_PREFIX, DockerPermissions } from './controller';
import { dockerConsolePage } from './console-page';
import { dockerInstalledPlugin } from './package-info';
import { DockerService, OPERATION_EVENT, type DockerSettings } from './service';
import { createDockerModule } from './commands';
import { DockerMcpToolProvider } from './mcp';
import { createExecSocket } from './exec-socket';
import { DOCKER_EVENTS } from './events';
import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The permissions the plugin adds to the server's catalog. */
export const DOCKER_PERMISSION_ENTRIES = [
    { name: DockerPermissions.Read, description: 'See Docker containers, images, stacks, volumes, networks, logs and stats', group: 'Docker' },
    { name: DockerPermissions.Manage, description: 'Start, stop and restart containers and stacks, pull images', group: 'Docker' },
    { name: DockerPermissions.Exec, description: 'Run commands inside containers', group: 'Docker' },
    { name: DockerPermissions.Admin, description: 'Remove containers and images, prune, create and remove volumes and networks', group: 'Docker' },
];

export interface CliDockerPluginResult {
    prefix: typeof DOCKER_PREFIX;
    router: Router;
    /** `docker:read` / `docker:manage` on the prefix, `docker:exec` on `/exec`, `docker:admin` on `/admin`. */
    routePermissions: Array<{ path: string; read: string; write: string }>;
    /** The `docker` terminal commands. */
    module: ICliModule;
    permissions: Array<{ name: string; description: string; group: string }>;
    installedPlugin: CliInstalledPlugin;
    /** The events the plugin publishes, added to the server's event catalog (`GET /api/v1/qcli/events/catalog`) when mounted. */
    events: CliEventDeclaration[];
    /** The Qodalis Console's Docker page and Overview card (`/qcli/modules/docker`), when a build is found. */
    consolePages: CliConsoleModulePage[];
    /** The choice providers `docker.hosts` and `docker.containers` (registered by `mountPlugin`). */
    choices: CliChoiceRegistration[];
    /** The `docker_*` MCP tools. */
    mcpProviders: DockerMcpToolProvider[];
    /** The exec WebSocket (`/ws/v1/qcli/docker/exec`). */
    sockets: CliPluginSocket[];
    /** Only `docker:admin` sees the log and message of a compose operation in the `docker:operation` event. */
    eventPersonalizers: Array<{ type: string; personalize(message: Record<string, unknown>, can: (permission: string) => boolean, principal: boolean): Record<string, unknown> | undefined }>;
    /** Kills the compose processes that are running (the server is stopping) and waits for the running operations to end. */
    dispose(): Promise<void>;
    /** The service the routes, commands, socket and MCP tools share. */
    service: DockerService;
    /** Shared with the flows plugin as the service `flows.steps:docker`. */
    flowSteps: { plugin: 'docker'; steps: FlowStepType[] };
    setEventBus(eventBus: ICliEventBus): void;
    /** Receives the server's plugin services when mounted: each Docker host is listed in the health list (`docker:<host>`). */
    setServices(services: { get<T = unknown>(name: string): T | undefined }): void;
    /** The server's cache, the namespace `docker`, given when the plugin is mounted: the compose-version check is kept in its `local` side (contract 35.5). */
    setCache(cache: ICliCache): void;
    [CLI_INSTALLED_PLUGIN]: CliInstalledPlugin;
}

/**
 * The Docker plugin: containers, images, compose stacks, volumes and networks through the Docker Engine API, in the
 * Console, the terminal (`docker`), MCP and the API at `/api/v1/qcli/docker`, with an interactive exec socket.
 *
 * @example
 * ```ts
 * mountPlugin(new CliDockerBuilder().setSettings(() => ({ endpoint: 'unix:///var/run/docker.sock', ... })).build());
 * ```
 */
export class CliDockerBuilder {
    private _settings: () => DockerSettings = () => ({ endpoint: '', tlsVerify: true, hosts: {}, readOnly: false, hide: [], protect: [], timeoutSeconds: 15, composeRoots: [], allowUnprotected: false, composeCommand: 'docker compose', composeTimeoutSeconds: 900, composeHosts: ['local'], composeEnv: [], bindMounts: [], allowPrivileged: false });
    private _audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>;
    private _consoleDir?: string | false;
    private _statsGapMs?: number;
    private _now?: () => Date;
    private _newId?: () => string;
    private _suffix?: () => string;
    private _pullSilenceMs?: number;
    private _progressTickMs?: number;
    private _dataDir?: string;
    private _serverDataDir?: string;
    private _composeTimeoutMs?: number;
    private _composeDownTimeoutMs?: number;
    private _logger?: { warn(message: string, ...args: unknown[]): void };
    private _eventBus?: ICliEventBus;
    private _sampler?: boolean;

    /** The settings, read on every call (a function reading the plugin's config provider). */
    setSettings(settings: DockerSettings | (() => DockerSettings)): this {
        this._settings = typeof settings === 'function' ? settings : () => settings;
        return this;
    }

    /** Where the changes are audited (`context.audit` of the plugin entry); none by default. */
    setAudit(audit: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>): this {
        this._audit = audit;
        return this;
    }

    setConsoleDir(dir: string | false): this {
        this._consoleDir = dir;
        return this;
    }

    /** The plugin's own data folder (`context.dataDir`: the private compose files live under `tmp/`) and the server's (`context.serverDataDir`: a `bindMounts` entry that covers it is ignored). */
    setDataDirs(dataDir: string, serverDataDir?: string): this {
        this._dataDir = dataDir;
        this._serverDataDir = serverDataDir;
        return this;
    }

    setLogger(logger: { warn(message: string, ...args: unknown[]): void }): this {
        this._logger = logger;
        return this;
    }

    /** Tests: the pause between the two stats samples, the clock and the operation ids. */
    setTesting(options: { statsGapMs?: number; now?: () => Date; newId?: () => string; suffix?: () => string; progressTickMs?: number; pullSilenceMs?: number; composeTimeoutMs?: number; composeDownTimeoutMs?: number; sampler?: boolean }): this {
        this._sampler = options.sampler;
        this._pullSilenceMs = options.pullSilenceMs;
        this._progressTickMs = options.progressTickMs;
        this._composeTimeoutMs = options.composeTimeoutMs;
        this._composeDownTimeoutMs = options.composeDownTimeoutMs;
        this._statsGapMs = options.statsGapMs;
        this._now = options.now;
        this._newId = options.newId;
        this._suffix = options.suffix;
        return this;
    }

    build(): CliDockerPluginResult {
        const service = new DockerService({
            settings: this._settings,
            audit: this._audit ? (entry) => this._audit!(entry) : undefined,
            publish: (type, data, permission) => this._eventBus?.publish(type, data, { permission }),
            logger: this._logger,
            statsGapMs: this._statsGapMs,
            now: this._now,
            newId: this._newId,
            suffix: this._suffix,
            pullSilenceMs: this._pullSilenceMs,
            progressTickMs: this._progressTickMs,
            dataDir: this._dataDir,
            serverDataDir: this._serverDataDir,
            composeTimeoutMs: this._composeTimeoutMs,
            composeDownTimeoutMs: this._composeDownTimeoutMs,
            sampler: this._sampler,
        });
        if (this._sampler !== false) service.startSampler();
        const page = dockerConsolePage(this._consoleDir);
        return {
            prefix: DOCKER_PREFIX,
            router: createDockerController(service),
            routePermissions: [
                { path: DOCKER_PREFIX, read: DockerPermissions.Read, write: DockerPermissions.Manage },
                { path: `${DOCKER_PREFIX}/exec`, read: DockerPermissions.Exec, write: DockerPermissions.Exec },
                { path: `${DOCKER_PREFIX}/admin`, read: DockerPermissions.Admin, write: DockerPermissions.Admin },
            ],
            module: createDockerModule(service),
            permissions: DOCKER_PERMISSION_ENTRIES,
            installedPlugin: dockerInstalledPlugin,
            events: DOCKER_EVENTS,
            consolePages: page ? [page] : [],
            choices: createDockerChoices(service),
            mcpProviders: [new DockerMcpToolProvider(service)],
            sockets: [createExecSocket(service)],
            // only docker:admin sees the log and message of a compose operation: the other sockets get them blanked
            eventPersonalizers: [{ type: OPERATION_EVENT, personalize: (message, can, principal) => (service.mayReadDeployLog(can(DockerPermissions.Admin), principal) ? message : (service.operationForReaders(message as any) as unknown as Record<string, unknown>)) }],
            dispose: () => service.dispose(),
            service,
            flowSteps: { plugin: 'docker', steps: createDockerFlowSteps(() => service) },
            setServices: (services) => service.setHealthServices(services),
            setEventBus: (bus) => {
                this._eventBus = bus;
            },
            setCache: (cache) => {
                service.cache = cache;
                service.registerCaches(cache);
            },
            [CLI_INSTALLED_PLUGIN]: dockerInstalledPlugin,
        };
    }
}
