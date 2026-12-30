/**
 * All the logic of the Docker plugin: hosts, the hide / protect / read-only rules, container references and the
 * shapes of the contract. The REST routes, the terminal commands, the exec socket and the MCP tools all call it, so
 * the rules hold for each of them.
 */
import { createHash, randomBytes, randomUUID } from 'crypto';
import { chmodSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { basename, dirname, isAbsolute, join } from 'path';
import { registerPluginHealth, splitShellWords, type QdPluginHealthHandle, type IQdCache } from '@qodalis/server-abstractions';
import {
    COMPOSE_FILE_CAP,
    STACK_NAME,
    checkComposeFile,
    checkStackComposeFile,
    discoverComposeStacks,
    findRootComposeFile,
    isLegacyCompose,
    isPlainFolderUnderRoot,
    readComposeFile,
    runCompose,
    type ComposeRunResult,
    type FoundComposeFile,
} from './compose';
import type { Duplex } from 'stream';
import {
    changedFields,
    bindAllowed,
    checkBindMounts,
    checkPrivileged,
    connectBody,
    createBody,
    IN_PLACE_FIELDS,
    mapSpec,
    maskSpec,
    networkPlan,
    normalizeHostPath,
    recreateBody,
    removesLimit,
    resolveMasked,
    privilegedFields,
    hostNetworkNamed,
    hasGatedPowers,
    composeSourceAllowed,
    composeSourceVerdict,
    hasBindOutside,
    isUnder,
    specFromInspect,
    updateBody,
    usesHostPower,
    containerModeRef,
    validateSpec,
    type ContainerSpec,
} from './containers';
import { checkBuildKeys, checkNetworkEntries, checkServiceKeys, checkTopLevelKeys, checkVolumeEntries, composeTooOld, firstLine } from './compose-rules';
import { DockerError, EngineClient, type DockerHostConfig } from './engine';
import { effectiveInterval, EventCounter, parseSummaryHours, StatsHistory, StatsInputError, type CountedEvent, type EventsSummary, type StatsHistoryAnswer, type StatsHistoryQuery } from './stats-history';
import {
    MAX_REGISTRIES,
    RegistryStore,
    checkPassword,
    checkUsername,
    dockerConfigJson,
    normalizeRegistryServer,
    registryAuthHeader,
    registryOfImage,
    registrySecrets,
    scrub,
    toRegistry,
    type DockerRegistry,
    type RegistryEntry,
} from './registries';
import {
    BUILTIN_NETWORKS,
    COMPOSE_CONFIG_FILES,
    COMPOSE_PROJECT,
    COMPOSE_WORKING_DIR,
    containerName,
    isoSeconds,
    mapContainer,
    mapDetail,
    MAX_LOG_LINE,
    mapStats,
    matchesPattern,
    normalizeImageRef,
    parseLogs,
    shortId,
    type DockerContainer,
    type DockerContainerDetail,
    type DockerEvent,
    type DockerImage,
    type DockerLogLine,
    type DockerNetwork,
    type DockerOperation,
    type DockerStack,
    type DockerStackLogLine,
    type DockerStats,
    type DockerVolume,
} from './shapes';

export const HOST_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const LOCAL_HOST = 'local';
export const OPERATION_EVENT = 'docker:operation';
export const DEFAULT_SHELL = ['/bin/sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'];
const MAX_OPERATIONS = 50;
const EXEC_OUTPUT_CAP = 1024 * 1024;

/** The settings of the plugin, read on every call. */
export interface DockerSettings {
    endpoint: string;
    tlsCa?: string;
    tlsCert?: string;
    tlsKey?: string;
    tlsVerify: boolean;
    hosts: Record<string, DockerHostConfig>;
    readOnly: boolean;
    hide: string[];
    protect: string[];
    timeoutSeconds: number;
    /** Folders whose compose files may be shown (empty: no compose file is ever read). */
    composeRoots?: string[];
    /** Serve callers that are not signed in. */
    allowUnprotected?: boolean;
    /** The compose CLI (default `docker compose`). */
    composeCommand?: string;
    /** Time limit of one `up` in seconds (10-3600, default 900). */
    composeTimeoutSeconds?: number;
    /** The hosts compose may change (default only `local`). */
    composeHosts?: string[];
    /** Names of the server's environment variables the compose CLI may see. */
    composeEnv?: string[];
    /** Host folders a created or edited container may bind-mount (absolute paths; empty: no bind mounts). */
    bindMounts?: string[];
    /** Allow the settings that give a container power over the host (privileged, capAdd, devices, host namespaces, ...). */
    allowPrivileged?: boolean;
    /** Seconds between two samples of the running containers (default 30; 0 is off, 1-4 are used as 5). */
    statsIntervalSeconds?: number;
    /** Hours of samples and event counts kept in memory (1-168, default 24). */
    statsHistoryHours?: number;
}

/** Who asks (the audit log and the operations say who did it). */
export interface DockerCaller {
    name?: string;
    /** Whether the call comes from a signed-in user (a protected server); see {@link DockerService.assertCaller}. */
    signedIn?: boolean;
    /** Holds `docker:admin` (or the server is not protected): sees the log and message of compose operations. */
    admin?: boolean;
}

export const UNPROTECTED_TEXT = 'the Docker plugin needs a protected server (sign-in); see its allowUnprotected setting';

export interface DockerAuditEntry {
    event: string;
    username: string;
    actor: string;
    target: string;
    details: string;
    properties: Record<string, unknown>;
}

export interface DockerServiceOptions {
    settings: () => DockerSettings;
    audit?: (entry: DockerAuditEntry) => Promise<void> | void;
    /** Publishes an event on the server's bus for those holding `permission`. */
    publish?: (type: string, data: Record<string, unknown>, permission: string) => Promise<void> | void;
    logger?: { warn(message: string, ...args: unknown[]): void };
    now?: () => Date;
    newId?: () => string;
    /** Pause between the two stats samples (default 1000 ms). */
    statsGapMs?: number;
    /** A pull that receives nothing for this long fails (default 120 000 ms). */
    pullSilenceMs?: number;
    /** Tests: the time limits of compose `up` and `down` in ms (default: the setting, 120 s). */
    composeTimeoutMs?: number;
    composeDownTimeoutMs?: number;
    /** The six hex digits of the temporary names of a recreate (`<name>-next-<hex>`, `<name>-old-<hex>`); tests fix them. */
    suffix?: () => string;
    /** How often a command following an operation re-reads its progress (default 150 ms; 0 = never, so transcripts do not depend on timing). */
    progressTickMs?: number;
    /** The plugin's own folder (`<dataDir>/plugin-data/docker`): the private compose files live under `tmp/` there. */
    dataDir?: string;
    /** The server's data folder: a `bindMounts` entry that covers it is ignored. */
    serverDataDir?: string;
    /** Start the stats sampler with the service (`startSampler()`); default true. Tests turn it off and call `sampleTick`. */
    sampler?: boolean;
}

export interface DockerHostInfo {
    name: string;
    endpoint: string;
    default: boolean;
    reachable: boolean;
    error?: string;
    version?: string;
    containers?: number;
    running?: number;
}

export type ContainerAction = 'start' | 'stop' | 'restart' | 'kill' | 'pause' | 'unpause';
export const CONTAINER_ACTIONS: readonly ContainerAction[] = ['start', 'stop', 'restart', 'kill', 'pause', 'unpause'];

export interface ExecResult {
    exitCode: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
}

export interface PruneResult {
    removed: string[];
    reclaimedBytes: number;
}

interface HostContext {
    name: string;
    client: EngineClient;
}

interface OperationRecord {
    op: DockerOperation;
    /** `<host>/<stack>` of a running `stack-up`: one per stack. */
    key?: string;
    /** `<host>/<container>` names a running create or update holds: one operation per container name. */
    names?: string[];
    done: Promise<void>;
    lastProgressEvent: number;
}

const MAX_RUNNING_OPERATIONS = 5;
const MAX_STATS_IDS = 100;
const STATS_AT_A_TIME = 10;
/** After this many failed ticks in a row a host is tried only every `max(interval, 300)` seconds. */
const SAMPLER_FAILURES = 3;
const SAMPLER_BACKOFF_SECONDS = 300;
/** How often the sampler looks at the two settings (a change restarts it). */
const SAMPLER_WATCH_MS = 5000;

/** What the sampler keeps of one host. */
interface HostSampler {
    history: StatsHistory;
    counter: EventCounter;
    /** The raw engine sample of each container of the previous tick. */
    previous: Map<string, any>;
    running: boolean;
    failures: number;
    /** `t` of the last attempt and of the last tick whose events were read. */
    lastAttempt?: number;
    lastEvents?: number;
    timer?: NodeJS.Timeout;
}

export type SampleResult = 'ok' | 'failed' | 'skipped' | 'off';

export { readComposeFile };

export type PullPolicy = 'missing' | 'always' | 'never';

export const COMPOSE_NOT_FOUND = 'the docker compose CLI was not found on this server';
export const COMPOSE_NO_ROOTS = 'no composeRoots are set';
const COMPOSE_DOWN_SECONDS = 120;
const COMPOSE_CONFIG_SECONDS = 60;

/** The Dockerfile a `build` reads: `dockerfile` joined to the context (default `Dockerfile`), undefined with `dockerfile_inline` or without a build. */
function dockerfilePathOf(build: any, folder: string): string | undefined {
    if (!build || typeof build !== 'object' || build.dockerfile_inline !== undefined) return undefined;
    const dockerfile = typeof build.dockerfile === 'string' && build.dockerfile ? build.dockerfile : 'Dockerfile';
    return dockerfile.startsWith('/') ? dockerfile : join(typeof build.context === 'string' ? build.context : folder, dockerfile);
}

const INLINE_CAP = 1024 * 1024;

/**
 * The text of a file a stack names, read safely: opened without following a final link (`O_NOFOLLOW`), checked on the open file
 * (regular, 1 MB at most), its real path checked again under the stack folder and against the open file (same device and inode: a
 * swap between the check and the read is caught), then read from that open file. A missing optional file is undefined.
 */
function readSafe(path: string, key: string, service: string, optional: boolean, ownFolder: string | undefined): string | undefined {
    const outside = (): never => {
        throw new DockerError(400, `service ${service}: ${key} ${path} is outside the stack folder`);
    };
    let fd: number;
    try {
        fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (err) {
        if (optional && (err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        return outside();
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > INLINE_CAP) throw new DockerError(400, `service ${service}: ${key} ${path} is not a file of 1 MB or less`);
        let real: string;
        let same: boolean;
        try {
            real = realpathSync(path);
            const onDisk = statSync(real);
            same = onDisk.dev === stat.dev && onDisk.ino === stat.ino;
        } catch {
            return outside();
        }
        if (!same || ownFolder === undefined || !isUnder(real, ownFolder)) return outside();
        return readFileSync(fd, 'utf8');
    } finally {
        closeSync(fd);
    }
}

/** Text that goes into the configuration that is resolved again: every `$` doubled, so compose does not interpolate it. */
const literal = (text: string): string => text.replace(/\$/g, '$$$$');

/** The real path of a path that exists, else the path normalized as text. */
const realOrText = (path: string): string => {
    try {
        return realpathSync(path);
    } catch {
        return normalizeHostPath(path) ?? path;
    }
};
const COMPOSE_CHECK_CACHE_MS = 60_000;
const MAX_COMPOSE_PROCESSES = 5;
/** The only names of the server's environment the compose CLI gets besides the ones `composeEnv` lists. */
const COMPOSE_BASE_ENV = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR'];

const sortBy = <T>(items: T[], key: (item: T) => string): T[] => items.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A name or id of `.` or `..` would be normalised away from the engine path (`/volumes/..` is `/`): never sent. */
function assertPathName(kind: string, name: string | undefined): void {
    if (name === '.' || name === '..') throw new DockerError(404, `no such ${kind}: ${name}`);
}

/** The warning of a container of a stack whose compose file the plugin does not manage (section 14.2). */
export const unmanagedWarning = (container: string, stack: string): string =>
    `container ${container} belongs to stack ${stack}, whose compose file the Console does not manage: docker compose up of that stack will undo these changes`;

/** The Docker plugin's service. */
export class DockerService {
    private readonly clients = new Map<string, { key: string; client: EngineClient }>();
    private healthServices?: { get<T = unknown>(name: string): T | undefined };
    private readonly healthHandles = new Map<string, QdPluginHealthHandle>();
    private readonly operationRecords: OperationRecord[] = [];
    /** `<host>/<stack>` of the changes (up, down, write, delete) in progress. */
    private readonly stackReservations = new Set<string>();
    /** `<host>/<name>` and `<host>/#<id>` of the containers a running create or update works on: no change touches them. */
    private readonly locks = new Map<string, number>();
    private readonly warned = new Set<string>();
    private readonly now: () => Date;
    private readonly newId: () => string;

    /** The interval of the progress tick of commands that follow an operation (0: no tick). */
    get progressTickMs(): number {
        return this.options.progressTickMs ?? 150;
    }

    /** The registry logins (`<plugin data dir>/registries.json`). */
    private readonly registryStore: RegistryStore;

    constructor(private readonly options: DockerServiceOptions) {
        this.now = options.now ?? (() => new Date());
        this.newId = options.newId ?? (() => randomUUID());
        this.registryStore = new RegistryStore(options.dataDir);
    }

    // ---- the stats sampler (Overview charts) ----
    private readonly samplers = new Map<string, HostSampler>();
    private samplerKey = '';
    private watcher?: NodeJS.Timeout;
    private started = false;

    /** The service's clock (tests fix it). */
    get clock(): Date {
        return this.now();
    }

    get settings(): DockerSettings {
        return this.options.settings();
    }

    get readOnly(): boolean {
        return this.settings.readOnly === true;
    }

    // ---------------------------------------------------------------------------------------------------------
    // Hosts
    // ---------------------------------------------------------------------------------------------------------

    private warnOnce(key: string, text: string): void {
        if (this.warned.has(key)) return;
        this.warned.add(key);
        this.options.logger?.warn(text);
    }

    /** The configured hosts by name: `local` (the default) first, then the valid entries of `hosts`. */
    hostConfigs(): Map<string, DockerHostConfig> {
        const settings = this.settings;
        const result = new Map<string, DockerHostConfig>();
        if (settings.endpoint?.trim()) {
            result.set(LOCAL_HOST, {
                endpoint: settings.endpoint.trim(),
                tlsCa: settings.tlsCa || undefined,
                tlsCert: settings.tlsCert || undefined,
                tlsKey: settings.tlsKey || undefined,
                tlsVerify: settings.tlsVerify !== false,
            });
        }
        const extra = settings.hosts && typeof settings.hosts === 'object' ? settings.hosts : {};
        for (const name of Object.keys(extra).sort()) {
            const entry = extra[name] as Partial<DockerHostConfig> | undefined;
            if (!HOST_NAME_PATTERN.test(name) || name === LOCAL_HOST) {
                this.warnOnce(`name:${name}`, `docker: ignoring the host "${name}": invalid or reserved name`);
                continue;
            }
            if (!entry || typeof entry !== 'object' || typeof entry.endpoint !== 'string' || !entry.endpoint.trim()) {
                this.warnOnce(`entry:${name}`, `docker: ignoring the host "${name}": it needs an endpoint`);
                continue;
            }
            result.set(name, {
                endpoint: entry.endpoint.trim(),
                tlsCa: entry.tlsCa || undefined,
                tlsCert: entry.tlsCert || undefined,
                tlsKey: entry.tlsKey || undefined,
                tlsVerify: entry.tlsVerify !== false,
            });
        }
        this.pruneHealth(result);
        return result;
    }

    /** A host removed from the settings leaves the health list at once: the settings are read live, so every read of them checks (contract 38). */
    private pruneHealth(wanted: Map<string, DockerHostConfig>): void {
        for (const [name, handle] of [...this.healthHandles]) {
            if (wanted.has(name)) continue;
            handle.unregister();
            this.healthHandles.delete(name);
            this.clients.delete(name);
        }
    }

    private client(name: string, config: DockerHostConfig): EngineClient | undefined {
        const timeout = Math.min(120, Math.max(1, Number(this.settings.timeoutSeconds) || 15)) * 1000;
        const key = JSON.stringify([config, timeout]);
        const cached = this.clients.get(name);
        if (cached && cached.key === key) return cached.client;
        try {
            const client = new EngineClient(name, config, timeout);
            this.clients.set(name, { key, client });
            this.watchHealth(name, client);
            return client;
        } catch (err) {
            this.warnOnce(`endpoint:${name}:${key}`, `docker: ignoring the host "${name}": ${message(err)}`);
            return undefined;
        }
    }

    /** Gets the server's plugin services: every Docker host is listed in the health list (`docker:<host>`), `unknown` until the engine was asked once. */
    setHealthServices(services: { get<T = unknown>(name: string): T | undefined }): void {
        this.healthServices = services;
        for (const name of this.hostConfigs().keys()) {
            try {
                this.host(name);
            } catch {
                // a host that cannot be made is already warned about
            }
        }
    }

    private watchHealth(name: string, client: EngineClient): void {
        if (!this.healthServices) return;
        this.healthHandles.get(name)?.unregister();
        const handle = registerPluginHealth(this.healthServices, `docker:${name}`, `Docker: ${name}`, client.display);
        this.healthHandles.set(name, handle);
        client.reach = { ok: () => handle.ok(), failing: (err) => handle.failing(err) };
    }

    /** The host called `name` (default `local`); 404 when unknown. */
    host(name?: string): HostContext {
        const wanted = name && name.trim() ? name.trim() : LOCAL_HOST;
        const config = this.hostConfigs().get(wanted);
        const client = config ? this.client(wanted, config) : undefined;
        if (!client) throw new DockerError(404, `unknown Docker host: ${wanted}`);
        return { name: wanted, client };
    }

    /** Every host, probed with a 3 s timeout in parallel. */
    async hosts(): Promise<{ hosts: DockerHostInfo[]; readOnly: boolean }> {
        const entries = Array.from(this.hostConfigs().entries());
        const hosts = await Promise.all(
            entries.map(async ([name, config]): Promise<DockerHostInfo> => {
                const client = this.client(name, config);
                const base = { name, endpoint: client?.display ?? '', default: name === LOCAL_HOST };
                if (!client) return { ...base, reachable: false, error: 'invalid endpoint' };
                try {
                    const [version, list] = await Promise.all([
                        client.json<any>('GET', '/version', { timeoutMs: 3000 }),
                        client.json<any[]>('GET', '/containers/json', { query: { all: 1 }, timeoutMs: 3000 }),
                    ]);
                    const visible = this.visible(list ?? []);
                    return {
                        ...base,
                        reachable: true,
                        version: String(version?.Version ?? ''),
                        containers: visible.length,
                        running: visible.filter((c) => c.State === 'running').length,
                    };
                } catch (err) {
                    return { ...base, reachable: false, error: message(err) };
                }
            }),
        );
        return { hosts, readOnly: this.readOnly };
    }

    // ---------------------------------------------------------------------------------------------------------
    // Rules
    // ---------------------------------------------------------------------------------------------------------

    private matchesAny(patterns: string[] | undefined, name: string, labels: Record<string, string>): boolean {
        return (patterns ?? []).some((p) => typeof p === 'string' && matchesPattern(p, name, labels));
    }

    isHidden(name: string, labels: Record<string, string>): boolean {
        return this.matchesAny(this.settings.hide, name, labels);
    }

    isProtected(name: string, labels: Record<string, string>): boolean {
        return this.matchesAny(this.settings.protect, name, labels);
    }

    /** The engine's raw container items without the hidden ones. */
    private visible(raw: any[]): any[] {
        return raw.filter((c) => !this.isHidden(containerName(c), c.Labels ?? {}));
    }

    private map(raw: any): DockerContainer {
        const container = mapContainer(raw, this.isProtected(containerName(raw), raw.Labels ?? {}));
        const files = this.cleanConfigFilesLabel(container.stack, container.labels[COMPOSE_CONFIG_FILES]);
        if (files === container.labels[COMPOSE_CONFIG_FILES]) return container;
        const labels = { ...container.labels };
        if (files === undefined) delete labels[COMPOSE_CONFIG_FILES];
        else labels[COMPOSE_CONFIG_FILES] = files;
        return { ...container, labels };
    }

    /**
     * The `config_files` label as an answer shows it: a file in the plugin's private folder is replaced by the stack's managed file
     * (as `Stack.configFiles` does) or left out, and the label itself is dropped (undefined) when nothing is left.
     */
    private cleanConfigFilesLabel(stack: string | null, value: string | undefined): string | undefined {
        if (!value) return value;
        const files = value.split(',').map((x) => x.trim()).filter(Boolean);
        if (!files.some((f) => this.isPrivatePath(f))) return value;
        const shown = this.shownConfigFiles(this.composeRoots(), stack ?? '', files);
        return shown.length ? shown.join(',') : undefined;
    }

    /**
     * The sign-in rule: the socket is root-equivalent, so unless `allowUnprotected` is on a call without a signed-in
     * caller (a server that is not protected) is refused: 403 with {@link UNPROTECTED_TEXT}. Every entry (routes,
     * commands, the socket, MCP tools) calls it once per call.
     */
    assertCaller(caller: DockerCaller | undefined): void {
        if (this.settings.allowUnprotected === true || caller?.signedIn === true) return;
        throw new DockerError(403, UNPROTECTED_TEXT);
    }

    /** 403 while read-only. */
    assertWritable(): void {
        if (this.readOnly) throw new DockerError(403, 'the Docker plugin is read-only');
    }

    /** Holds the names (`<name>`) and ids (`#<id>`) a create or update works on, until `release`. */
    private lock(host: string, keys: string[]): { add(...more: string[]): void; release(): void } {
        const held: string[] = [];
        const add = (...more: string[]) => {
            for (const k of more) {
                const key = `${host}/${k}`;
                this.locks.set(key, (this.locks.get(key) ?? 0) + 1);
                held.push(key);
            }
        };
        add(...keys);
        return {
            add,
            release: () => {
                for (const key of held.splice(0)) {
                    const n = (this.locks.get(key) ?? 1) - 1;
                    if (n <= 0) this.locks.delete(key);
                    else this.locks.set(key, n);
                }
            },
        };
    }

    private isLocked(host: string, c: { id: string; name: string }): boolean {
        return this.locks.has(`${host}/${c.name}`) || this.locks.has(`${host}/#${c.id}`);
    }

    /** 409 while a create or update works on the container (its old, new and temporary names). */
    private assertNotLocked(host: string, c: { id: string; name: string }): void {
        if (this.isLocked(host, c)) throw new DockerError(409, `container ${c.name} is being updated`);
    }

    private assertNotProtected(c: DockerContainer): void {
        if (c.protected) throw new DockerError(409, `container ${c.name} is protected`);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Audit
    // ---------------------------------------------------------------------------------------------------------

    /** Runs a change and records it: the entry on success, with `properties.error` on failure (the error rethrown). */
    private async audited<T>(
        caller: DockerCaller,
        host: string,
        event: string,
        target: { kind: string; name: string },
        details: string,
        properties: Record<string, unknown>,
        run: () => Promise<T>,
        extra?: (result: T) => Record<string, unknown>,
    ): Promise<T> {
        const record = async (props: Record<string, unknown>, text: string) => {
            if (!this.options.audit) return;
            const user = caller.name || 'anonymous';
            try {
                await this.options.audit({ event, username: user, actor: user, target: `docker:${host}/${target.kind}/${target.name}`, details: text, properties: { host, ...props } });
            } catch (err) {
                this.options.logger?.warn(`docker: audit failed: ${message(err)}`);
            }
        };
        try {
            const result = await run();
            await record({ ...properties, ...(extra ? extra(result) : {}) }, details);
            return result;
        } catch (err) {
            const shown = (err as { auditText?: string }).auditText ?? message(err);
            await record({ ...properties, error: shown }, `${details} (failed: ${shown})`);
            throw err;
        }
    }

    /** Runs a rule check of a change (read-only, protected); a refusal is recorded like any failed change (`properties.error`). */
    private async refusing(caller: DockerCaller, host: string | undefined, event: string, target: { kind: string; name: string }, details: string, properties: Record<string, unknown>, check: () => void): Promise<void> {
        try {
            check();
        } catch (err) {
            await this.audited(caller, host?.trim() || LOCAL_HOST, event, target, details, properties, () => Promise.reject(err)).catch(() => undefined);
            throw err;
        }
    }

    // ---------------------------------------------------------------------------------------------------------
    // Containers
    // ---------------------------------------------------------------------------------------------------------

    private async allRawContainers(h: HostContext, all = true, size = false): Promise<any[]> {
        return (await h.client.json<any[]>('GET', '/containers/json', { query: { all: all ? 1 : 0, size: size ? 1 : undefined } })) ?? [];
    }

    /** The engine's raw container items without the hidden ones. */
    private async rawContainers(h: HostContext, all = true, size = false): Promise<any[]> {
        return this.visible(await this.allRawContainers(h, all, size));
    }

    /** The ids of the hidden containers (their events name them in their attributes). */
    private async hiddenIds(h: HostContext): Promise<Set<string>> {
        const list = await this.allRawContainers(h);
        return new Set(list.filter((c) => this.isHidden(containerName(c), c.Labels ?? {})).map((c) => String(c.Id)));
    }

    /** Whether an event concerns a hidden container: a container event by its name and labels, any other by `attributes.container`. */
    private isHiddenEvent(e: DockerEvent, hidden: Set<string>): boolean {
        if (e.type === 'container') return this.isHidden(e.name, e.attributes) || hidden.has(e.id);
        const container = e.attributes.container;
        return container !== undefined && hidden.has(container);
    }

    async listContainers(hostName?: string, options: { all?: boolean; stack?: string } = {}): Promise<{ host: string; containers: DockerContainer[] }> {
        const h = this.host(hostName);
        let containers = (await this.rawContainers(h, options.all !== false)).map((c) => this.map(c));
        if (options.stack) containers = containers.filter((c) => c.stack === options.stack);
        return { host: h.name, containers: sortBy(containers, (c) => c.name) };
    }

    /** The visible container a reference (full id, id prefix of 3+ characters, or name) names; 404 / 400. */
    private async resolve(h: HostContext, ref: string): Promise<any> {
        return this.resolveIn(await this.rawContainers(h), ref);
    }

    /** {@link resolve} against a container list already fetched. */
    private resolveIn(list: any[], ref: string): any {
        const wanted = String(ref ?? '').trim();
        if (!wanted) throw new DockerError(400, 'a container is required');
        const exact = list.filter((c) => c.Id === wanted || containerName(c) === wanted);
        if (exact.length === 1) return exact[0];
        if (exact.length > 1) throw new DockerError(400, `more than one container matches ${wanted}`);
        if (wanted.length >= 3 && /^[0-9a-f]+$/i.test(wanted)) {
            const lower = wanted.toLowerCase();
            const byPrefix = list.filter((c) => String(c.Id).startsWith(lower));
            if (byPrefix.length === 1) return byPrefix[0];
            if (byPrefix.length > 1) throw new DockerError(400, `more than one container matches ${wanted}`);
        }
        throw new DockerError(404, `no such container: ${wanted}`);
    }

    async getContainer(hostName: string | undefined, ref: string): Promise<{ host: string; container: DockerContainerDetail }> {
        const h = this.host(hostName);
        const raw = await this.resolve(h, ref);
        const inspect = await h.client.json<any>('GET', `/containers/${raw.Id}/json`);
        return { host: h.name, container: mapDetail(this.map(raw), inspect) };
    }

    async logs(
        hostName: string | undefined,
        ref: string,
        options: { tail?: number; since?: string; timestamps?: boolean } = {},
    ): Promise<{ host: string; lines: DockerLogLine[] }> {
        const h = this.host(hostName);
        const tail = options.tail ?? 100;
        if (!Number.isInteger(tail) || tail < 1 || tail > 2000) throw new DockerError(400, 'tail must be a whole number from 1 to 2000');
        let since: number | undefined;
        if (options.since !== undefined && options.since !== '') {
            const t = Date.parse(options.since);
            if (isNaN(t)) throw new DockerError(400, 'since must be an ISO 8601 time');
            since = t / 1000;
        }
        const timestamps = options.timestamps !== false;
        const raw = await this.resolve(h, ref);
        const inspect = await h.client.json<any>('GET', `/containers/${raw.Id}/json`);
        const res = await h.client.request('GET', `/containers/${raw.Id}/logs`, {
            query: { stdout: 1, stderr: 1, tail, since, timestamps: timestamps ? 1 : 0 },
            timeoutMs: 30_000,
        });
        return { host: h.name, lines: parseLogs(res.body, inspect?.Config?.Tty === true, timestamps) };
    }

    /** A live log stream for `--follow`: lines as they come until `signal` aborts. */
    async followLogs(
        hostName: string | undefined,
        ref: string,
        options: { tail?: number; since?: string; timestamps?: boolean; signal: AbortSignal },
        onLines: (lines: DockerLogLine[]) => void,
    ): Promise<void> {
        const h = this.host(hostName);
        const raw = await this.resolve(h, ref);
        const inspect = await h.client.json<any>('GET', `/containers/${raw.Id}/json`);
        const tty = inspect?.Config?.Tty === true;
        const timestamps = options.timestamps !== false;
        const since = options.since ? Date.parse(options.since) / 1000 : undefined;
        if (since !== undefined && isNaN(since)) throw new DockerError(400, 'since must be an ISO 8601 time');
        const res = await h.client.stream('GET', `/containers/${raw.Id}/logs`, {
            query: { stdout: 1, stderr: 1, follow: 1, tail: options.tail ?? 100, since, timestamps: timestamps ? 1 : 0 },
            signal: options.signal,
            timeoutMs: 30_000,
        });
        let buffer = Buffer.alloc(0);
        await new Promise<void>((resolve) => {
            res.on('data', (chunk: Buffer) => {
                buffer = Buffer.concat([buffer, chunk]);
                // only whole frames (multiplexed) or whole lines (tty) are parsed; the rest waits for more
                let end = buffer.length;
                if (tty) {
                    end = buffer.lastIndexOf(0x0a) + 1;
                    // a line that never ends is flushed at the cut length
                    if (end === 0 && buffer.length >= MAX_LOG_LINE) end = buffer.length;
                } else {
                    let offset = 0;
                    while (offset + 8 <= buffer.length && offset + 8 + buffer.readUInt32BE(offset + 4) <= buffer.length) offset += 8 + buffer.readUInt32BE(offset + 4);
                    end = offset;
                }
                if (end > 0) {
                    const lines = parseLogs(buffer.subarray(0, end), tty, timestamps);
                    buffer = buffer.subarray(end);
                    if (lines.length) onLines(lines);
                }
            });
            res.on('end', resolve);
            res.on('close', resolve);
            res.on('error', () => resolve());
        });
    }

    async stats(hostName: string | undefined, ids?: string[]): Promise<{ host: string; at: string; stats: DockerStats[] }> {
        if (ids && ids.length > MAX_STATS_IDS) throw new DockerError(400, `too many ids (${MAX_STATS_IDS} at most)`);
        const h = this.host(hostName);
        // one container list for every reference; the same container named twice is sampled once
        const list = await this.rawContainers(h, ids && ids.length ? true : false);
        let targets = list.filter((c) => c.State === 'running');
        if (ids && ids.length) {
            targets = [];
            for (const ref of ids) {
                const c = this.resolveIn(list, ref);
                if (!targets.some((t) => t.Id === c.Id)) targets.push(c);
            }
        }
        const gap = this.options.statsGapMs ?? 1000;
        const sample = (id: string) => h.client.json<any>('GET', `/containers/${id}/stats`, { query: { stream: 0, 'one-shot': 1 }, timeoutMs: 30_000 });
        const one = async (c: any) => {
            const first = await sample(c.Id);
            if (gap > 0) await new Promise((r) => setTimeout(r, gap));
            const second = await sample(c.Id);
            return mapStats(c.Id, containerName(c), first, second);
        };
        // at most STATS_AT_A_TIME containers are sampled at once
        const stats: DockerStats[] = [];
        for (let i = 0; i < targets.length; i += STATS_AT_A_TIME) stats.push(...(await Promise.all(targets.slice(i, i + STATS_AT_A_TIME).map(one))));
        return { host: h.name, at: this.now().toISOString().replace(/\.\d{3}Z$/, 'Z'), stats: sortBy(stats, (s) => s.name) };
    }

    // ---------------------------------------------------------------------------------------------------------
    // Stats history and events summary (the Overview)
    // ---------------------------------------------------------------------------------------------------------

    private get statsInterval(): number {
        return effectiveInterval(Number(this.settings.statsIntervalSeconds ?? 30));
    }

    private get historyHours(): number {
        const n = Math.floor(Number(this.settings.statsHistoryHours ?? 24));
        return Number.isFinite(n) ? Math.min(168, Math.max(1, n)) : 24;
    }

    private nowSeconds(): number {
        return Math.floor(this.now().getTime() / 1000);
    }

    /** The sampler's state of a host (created on first use). */
    private samplerOf(name: string): HostSampler {
        let state = this.samplers.get(name);
        if (!state) {
            state = { history: new StatsHistory(this.historyHours), counter: new EventCounter(this.historyHours), previous: new Map(), running: false, failures: 0 };
            this.samplers.set(name, state);
        }
        return state;
    }

    /** Starts the sampler: one timer per host, restarted (with empty buffers) when a stats setting or the host list changes. */
    startSampler(): void {
        this.started = true;
        this.syncSampler();
        if (!this.watcher) {
            this.watcher = setInterval(() => this.syncSampler(), SAMPLER_WATCH_MS);
            this.watcher.unref();
        }
    }

    stopSampler(): void {
        this.started = false;
        if (this.watcher) clearInterval(this.watcher);
        this.watcher = undefined;
        for (const state of this.samplers.values()) if (state.timer) clearInterval(state.timer);
        this.samplers.clear();
        this.samplerKey = '';
    }

    /** Whether a host has a sampler timer (tests). */
    samplerTimers(): string[] {
        return Array.from(this.samplers.entries()).filter(([, s]) => s.timer).map(([name]) => name);
    }

    /** Applies a change of `statsIntervalSeconds`, `statsHistoryHours` or of the hosts: empty buffers, new timers. */
    private syncSampler(): void {
        try {
            this.applySampler();
        } catch {
            // a bad configuration (hosts, endpoint): no timers until a later sync succeeds
            for (const state of this.samplers.values()) if (state.timer) clearInterval(state.timer);
            this.samplers.clear();
            this.samplerKey = '';
        }
    }

    private applySampler(): void {
        const interval = this.statsInterval;
        const hosts = Array.from(this.hostConfigs().keys());
        const key = JSON.stringify([interval, this.historyHours, hosts]);
        if (key === this.samplerKey) return;
        for (const state of this.samplers.values()) if (state.timer) clearInterval(state.timer);
        this.samplers.clear();
        this.samplerKey = key;
        if (!interval || !this.started) return;
        for (const name of hosts) {
            const state = this.samplerOf(name);
            state.timer = setInterval(() => void this.sampleTick(name).catch(() => undefined), interval * 1000);
            state.timer.unref();
        }
    }

    /**
     * One tick of a host's sampler (the timer calls it; tests call it directly): one engine sample of each running, visible
     * container, a point for those with a previous sample, then the events since the previous tick. A failing tick records
     * nothing and never throws; after 3 failures in a row the host is tried only every max(interval, 300) seconds.
     */
    async sampleTick(hostName?: string): Promise<SampleResult> {
        const interval = this.statsInterval;
        if (!interval) return 'off';
        const h = this.host(hostName);
        this.syncSampler();
        const state = this.samplerOf(h.name);
        const t = this.nowSeconds();
        if (state.running) return 'skipped';
        if (state.failures >= SAMPLER_FAILURES && state.lastAttempt !== undefined && t < state.lastAttempt + Math.max(interval, SAMPLER_BACKOFF_SECONDS)) return 'skipped';
        state.running = true;
        state.lastAttempt = t;
        try {
            let running: any[];
            try {
                running = this.visible(await this.allRawContainers(h, false)).filter((c) => c.State === 'running');
            } catch {
                state.failures++;
                return 'failed';
            }
            state.failures = 0;
            const current = new Map<string, any>();
            const samples: DockerStats[] = [];
            const one = async (c: any) => {
                try {
                    const raw = await h.client.json<any>('GET', `/containers/${c.Id}/stats`, { query: { stream: 0, 'one-shot': 1 }, timeoutMs: 30_000 });
                    current.set(c.Id, raw);
                    const before = state.previous.get(c.Id);
                    if (before) samples.push(mapStats(c.Id, containerName(c), before, raw));
                } catch {
                    // a container that stopped between the list and the sample: no point, no remembered sample
                }
            };
            for (let i = 0; i < running.length; i += STATS_AT_A_TIME) await Promise.all(running.slice(i, i + STATS_AT_A_TIME).map(one));
            state.previous = current;
            state.history.tick(t, samples);
            await this.countEvents(h, state, t);
            return 'ok';
        } finally {
            state.running = false;
        }
    }

    /** Reads the engine's events after the previous tick and counts them (a failure leaves them for the next tick). */
    private async countEvents(h: HostContext, state: HostSampler, t: number): Promise<void> {
        // the seconds after the previous read up to t - 1: the tick's own second is read by the next tick
        const since = (state.lastEvents ?? t - this.historyHours * 3600 - 1) + 1;
        const until = t - 1;
        if (until < since) return;
        try {
            const events = await this.readCountedEvents(h, since, until);
            state.counter.add(events.events, events.hidden);
            state.counter.drop(t);
            state.lastEvents = until;
        } catch {
            // the next tick reads from the same `since`
        }
    }

    /** The counted-event candidates between two instants and the ids of the hidden containers. */
    private async readCountedEvents(h: HostContext, since: number, until: number): Promise<{ events: CountedEvent[]; hidden: string[] }> {
        const res = await h.client.request('GET', '/events', { query: { since, until }, timeoutMs: 30_000 });
        const hidden = await this.hiddenIds(h);
        const events = this.parseEvents(res.body.toString('utf8'))
            .filter((e) => e.time && !this.isHiddenEvent(e, hidden))
            .map((e): CountedEvent => ({ time: Math.floor(Date.parse(e.time!) / 1000), type: e.type, action: e.action, id: e.id, attributes: e.attributes }));
        return { events, hidden: Array.from(hidden) };
    }

    private inputError<T>(fn: () => T): T {
        try {
            return fn();
        } catch (err) {
            if (err instanceof StatsInputError) throw new DockerError(400, err.message);
            throw err;
        }
    }

    /** `GET /stats/history`: the answer of the host's history buffer (see CONTRACT.md section 4). */
    async statsHistory(hostName: string | undefined, query: { ids?: string[]; from?: string; to?: string; step?: string } = {}): Promise<{ host: string } & StatsHistoryAnswer> {
        if (query.ids && query.ids.length > MAX_STATS_IDS) throw new DockerError(400, `too many ids (${MAX_STATS_IDS} at most)`);
        const h = this.host(hostName);
        this.syncSampler();
        const state = this.samplerOf(h.name);
        const q: StatsHistoryQuery = { ids: query.ids, from: query.from, to: query.to, step: query.step };
        return { host: h.name, ...this.inputError(() => state.history.answer(q, { now: this.nowSeconds(), intervalSeconds: this.statsInterval })) };
    }

    /** `GET /events/summary`: counted container events per hour (the sampler's counter, or on demand when it is off). */
    async eventsSummary(hostName: string | undefined, hoursValue?: string): Promise<{ host: string } & EventsSummary> {
        const h = this.host(hostName);
        this.syncSampler();
        const on = this.statsInterval > 0;
        const keep = this.historyHours;
        const limit = on ? keep : Math.min(24, keep);
        const hours = this.inputError(() => parseSummaryHours(hoursValue, limit, 24));
        const now = this.nowSeconds();
        if (on) return { host: h.name, ...this.samplerOf(h.name).counter.summary(now, hours) };
        // the sampler is off: count the engine's events of the whole hours of the window now
        const first = Math.floor(now / 3600) * 3600 - (hours - 1) * 3600;
        const { events, hidden } = await this.readCountedEvents(h, first, now);
        const counter = new EventCounter(hours);
        counter.add(events, hidden);
        return { host: h.name, ...counter.summary(now, hours) };
    }

    // ---------------------------------------------------------------------------------------------------------
    // Info, disk usage, events
    // ---------------------------------------------------------------------------------------------------------

    async info(hostName?: string) {
        const h = this.host(hostName);
        const [info, version, list] = await Promise.all([
            h.client.json<any>('GET', '/info'),
            h.client.json<any>('GET', '/version'),
            this.rawContainers(h),
        ]);
        const count = (state: string) => list.filter((c) => c.State === state).length;
        return {
            host: h.name,
            version: String(info.ServerVersion ?? version.Version ?? ''),
            apiVersion: String(version.ApiVersion ?? ''),
            os: String(info.OperatingSystem ?? ''),
            kernel: String(info.KernelVersion ?? ''),
            arch: String(info.Architecture ?? ''),
            cpus: Number(info.NCPU ?? 0),
            memoryBytes: Number(info.MemTotal ?? 0),
            name: String(info.Name ?? ''),
            storageDriver: String(info.Driver ?? ''),
            rootDir: String(info.DockerRootDir ?? ''),
            containers: {
                total: list.length,
                running: count('running'),
                paused: count('paused'),
                stopped: list.filter((c) => c.State !== 'running' && c.State !== 'paused').length,
            },
            images: Number(info.Images ?? 0),
        };
    }

    async df(hostName?: string) {
        const h = this.host(hostName);
        const [df, list] = await Promise.all([h.client.json<any>('GET', '/system/df'), this.rawContainers(h)]);
        const visibleIds = new Set(list.map((c) => c.Id));
        const sum = (items: any[], pick: (i: any) => number) => items.reduce((total, i) => total + Math.max(0, pick(i)), 0);
        const images: any[] = df.Images ?? [];
        const containers = ((df.Containers ?? []) as any[]).filter((c) => visibleIds.has(c.Id));
        const volumes: any[] = df.Volumes ?? [];
        const cache: any[] = df.BuildCache ?? [];
        return {
            host: h.name,
            images: {
                count: images.length,
                sizeBytes: sum(images, (i) => Number(i.Size ?? 0)),
                reclaimableBytes: sum(images.filter((i) => Number(i.Containers ?? 0) === 0), (i) => Number(i.Size ?? 0)),
            },
            containers: {
                count: containers.length,
                sizeBytes: sum(containers, (c) => Number(c.SizeRw ?? 0)),
                reclaimableBytes: sum(containers.filter((c) => c.State !== 'running' && c.State !== 'paused'), (c) => Number(c.SizeRw ?? 0)),
            },
            volumes: {
                count: volumes.length,
                sizeBytes: sum(volumes, (v) => Number(v.UsageData?.Size ?? 0)),
                reclaimableBytes: sum(volumes.filter((v) => Number(v.UsageData?.RefCount ?? 0) === 0), (v) => Number(v.UsageData?.Size ?? 0)),
            },
            buildCache: {
                count: cache.length,
                sizeBytes: sum(cache, (c) => Number(c.Size ?? 0)),
                reclaimableBytes: sum(cache.filter((c) => !c.InUse), (c) => Number(c.Size ?? 0)),
            },
        };
    }

    private mapEvent(raw: any): DockerEvent {
        const attributes: Record<string, string> = {};
        for (const [k, v] of Object.entries((raw.Actor?.Attributes ?? {}) as Record<string, unknown>)) attributes[k] = String(v);
        const files = this.cleanConfigFilesLabel(attributes[COMPOSE_PROJECT] ?? null, attributes[COMPOSE_CONFIG_FILES]);
        if (files === undefined) delete attributes[COMPOSE_CONFIG_FILES];
        else attributes[COMPOSE_CONFIG_FILES] = files;
        return {
            time: isoSeconds(raw.time ?? (raw.timeNano ? raw.timeNano / 1e9 : undefined)),
            type: String(raw.Type ?? raw.type ?? ''),
            action: String(raw.Action ?? raw.status ?? ''),
            id: String(raw.Actor?.ID ?? raw.id ?? ''),
            name: String(attributes.name ?? ''),
            attributes,
        };
    }

    async events(hostName: string | undefined, options: { since?: number; limit?: number } = {}): Promise<{ host: string; events: DockerEvent[] }> {
        const h = this.host(hostName);
        const since = options.since ?? 3600;
        const limit = options.limit ?? 200;
        if (!Number.isInteger(since) || since < 1 || since > 86400) throw new DockerError(400, 'since must be a whole number of seconds from 1 to 86400');
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new DockerError(400, 'limit must be a whole number from 1 to 1000');
        const now = Math.floor(this.now().getTime() / 1000);
        const res = await h.client.request('GET', '/events', { query: { since: now - since, until: now }, timeoutMs: 30_000 });
        const hidden = await this.hiddenIds(h);
        const kept = this.parseEvents(res.body.toString('utf8')).filter((e) => !this.isHiddenEvent(e, hidden));
        // newest first; the engine's order is oldest first
        return { host: h.name, events: kept.slice().reverse().slice(0, limit) };
    }

    private parseEvents(text: string): DockerEvent[] {
        const events: DockerEvent[] = [];
        for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            try {
                events.push(this.mapEvent(JSON.parse(line)));
            } catch {
                // a partial line
            }
        }
        return events;
    }

    /** Events as they happen, for `docker system events --follow`. */
    async followEvents(hostName: string | undefined, since: number, signal: AbortSignal, onEvents: (events: DockerEvent[]) => void): Promise<void> {
        const h = this.host(hostName);
        const now = Math.floor(this.now().getTime() / 1000);
        const res = await h.client.stream('GET', '/events', { query: { since: now - since }, signal, timeoutMs: 30_000 });
        const hidden = await this.hiddenIds(h);
        let buffer = '';
        await new Promise<void>((resolve) => {
            res.on('data', (chunk: Buffer) => {
                buffer += chunk.toString('utf8');
                const parts = buffer.split('\n');
                buffer = parts.pop() ?? '';
                const parsed = this.parseEvents(parts.join('\n'));
                // a hidden container created after the follow started: its later events name its id only
                for (const e of parsed) if (e.type === 'container' && e.action === 'create' && this.isHidden(e.name, e.attributes)) hidden.add(e.id);
                const events = parsed.filter((e) => !this.isHiddenEvent(e, hidden));
                if (events.length) onEvents(events);
            });
            res.on('end', resolve);
            res.on('close', resolve);
            res.on('error', () => resolve());
        });
    }

    // ---------------------------------------------------------------------------------------------------------
    // Container actions
    // ---------------------------------------------------------------------------------------------------------

    private async refreshed(h: HostContext, id: string): Promise<DockerContainer> {
        const list = await h.client.json<any[]>('GET', '/containers/json', { query: { all: 1, filters: JSON.stringify({ id: [id] }) } });
        const raw = (list ?? []).find((c) => c.Id === id);
        if (!raw) throw new DockerError(404, `no such container: ${id}`);
        return this.map(raw);
    }

    private async runAction(h: HostContext, id: string, action: ContainerAction): Promise<void> {
        const slow = action === 'stop' || action === 'restart';
        await h.client.request('POST', `/containers/${id}/${action}`, { allow304: true, timeoutMs: slow ? 90_000 : undefined });
    }

    async containerAction(hostName: string | undefined, ref: string, action: ContainerAction, caller: DockerCaller = {}): Promise<{ ok: true; container: DockerContainer }> {
        if (!CONTAINER_ACTIONS.includes(action)) throw new DockerError(400, `unknown action: ${action}`);
        await this.refusing(caller, hostName, `docker.container.${action}`, { kind: 'container', name: ref }, `${action} container ${ref}`, { container: ref }, () => this.assertWritable());
        const h = this.host(hostName);
        const raw = await this.resolve(h, ref);
        const container = this.map(raw);
        await this.refusing(caller, h.name, `docker.container.${action}`, { kind: 'container', name: container.name }, `${action} container ${container.name}`, { container: container.name, id: container.shortId }, () => {
            this.assertNotProtected(container);
            this.assertNotLocked(h.name, container);
        });
        await this.audited(caller, h.name, `docker.container.${action}`, { kind: 'container', name: container.name }, `${action} container ${container.name}`, { container: container.name, id: container.shortId }, () =>
            this.runAction(h, container.id, action),
        );
        return { ok: true, container: await this.refreshed(h, container.id) };
    }

    async removeContainer(hostName: string | undefined, ref: string, options: { force?: boolean; volumes?: boolean }, caller: DockerCaller = {}): Promise<{ ok: true }> {
        await this.refusing(caller, hostName, 'docker.container.remove', { kind: 'container', name: ref }, `remove container ${ref}`, { container: ref }, () => this.assertWritable());
        const h = this.host(hostName);
        const container = this.map(await this.resolve(h, ref));
        await this.refusing(caller, h.name, 'docker.container.remove', { kind: 'container', name: container.name }, `remove container ${container.name}`, { container: container.name, id: container.shortId }, () => {
            this.assertNotProtected(container);
            this.assertNotLocked(h.name, container);
        });
        await this.audited(
            caller,
            h.name,
            'docker.container.remove',
            { kind: 'container', name: container.name },
            `remove container ${container.name}`,
            { container: container.name, id: container.shortId, force: options.force === true, volumes: options.volumes === true },
            () => h.client.request('DELETE', `/containers/${container.id}`, { query: { force: options.force ? 1 : 0, v: options.volumes ? 1 : 0 } }),
        );
        return { ok: true };
    }

    async pruneContainers(hostName: string | undefined, caller: DockerCaller = {}): Promise<PruneResult> {
        await this.refusing(caller, hostName, 'docker.containers.prune', { kind: 'containers', name: 'stopped' }, 'prune stopped containers', {}, () => this.assertWritable());
        const h = this.host(hostName);
        const stopped = (await this.rawContainers(h, true, true)).filter((c) => ['exited', 'dead', 'created'].includes(c.State) && !this.map(c).protected && !this.isLocked(h.name, { id: c.Id, name: containerName(c) }));
        return this.audited(
            caller,
            h.name,
            'docker.containers.prune',
            { kind: 'containers', name: 'stopped' },
            'prune stopped containers',
            {},
            async () => {
                const removed: string[] = [];
                let reclaimedBytes = 0;
                for (const c of sortBy(stopped, containerName)) {
                    try {
                        await h.client.request('DELETE', `/containers/${c.Id}`, { query: { force: 0, v: 0 } });
                        removed.push(containerName(c));
                        reclaimedBytes += Number(c.SizeRw ?? 0);
                    } catch (err) {
                        if (!(err instanceof DockerError) || err.status !== 404) this.options.logger?.warn(`docker: prune skipped ${containerName(c)}: ${message(err)}`);
                    }
                }
                return { removed, reclaimedBytes };
            },
            (r) => ({ removed: r.removed.length, reclaimedBytes: r.reclaimedBytes }),
        );
    }

    // ---------------------------------------------------------------------------------------------------------
    // Exec
    // ---------------------------------------------------------------------------------------------------------

    private validateExec(options: { command: unknown; user?: unknown; workdir?: unknown; timeoutSeconds?: unknown }) {
        const command = options.command;
        if (!Array.isArray(command) || command.length === 0 || command.some((c) => typeof c !== 'string')) throw new DockerError(400, 'command must be a non-empty array of strings');
        if (command.length > 256 || command.some((c: string) => c.length > 65536)) throw new DockerError(400, 'command is too long');
        for (const key of ['user', 'workdir'] as const) {
            const v = options[key];
            if (v !== undefined && v !== null && (typeof v !== 'string' || v.length > 256)) throw new DockerError(400, `${key} must be a string`);
        }
        const timeout = options.timeoutSeconds === undefined || options.timeoutSeconds === null ? 30 : Number(options.timeoutSeconds);
        if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300) throw new DockerError(400, 'timeoutSeconds must be a whole number from 1 to 300');
        return { command: command as string[], user: (options.user as string | undefined) || undefined, workdir: (options.workdir as string | undefined) || undefined, timeout };
    }

    /** Runs a command in a container and returns its output (each stream capped at 1 MB). */
    async exec(
        hostName: string | undefined,
        ref: string,
        options: { command: unknown; user?: unknown; workdir?: unknown; timeoutSeconds?: unknown },
        caller: DockerCaller = {},
    ): Promise<ExecResult> {
        const input = this.validateExec(options);
        const text = input.command.join(' ');
        const brief = text.length > 200 ? `${text.slice(0, 200)}…` : text;
        await this.refusing(caller, hostName, 'docker.exec.run', { kind: 'container', name: ref }, `run in ${ref}: ${brief}`, { container: ref, command: input.command }, () => this.assertWritable());
        const h = this.host(hostName);
        const container = this.map(await this.resolve(h, ref));
        await this.refusing(caller, h.name, 'docker.exec.run', { kind: 'container', name: container.name }, `run in ${container.name}: ${brief}`, { container: container.name, command: input.command }, () => {
            this.assertNotProtected(container);
            this.assertNotLocked(h.name, container);
        });
        return this.audited(
            caller,
            h.name,
            'docker.exec.run',
            { kind: 'container', name: container.name },
            `run in ${container.name}: ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`,
            { container: container.name, command: input.command, ...(input.user ? { user: input.user } : {}), ...(input.workdir ? { workdir: input.workdir } : {}) },
            async () => {
                const created = await h.client.json<{ Id: string }>('POST', `/containers/${container.id}/exec`, {
                    body: { AttachStdout: true, AttachStderr: true, Tty: false, Cmd: input.command, ...(input.user ? { User: input.user } : {}), ...(input.workdir ? { WorkingDir: input.workdir } : {}) },
                });
                const { socket, head } = await h.client.upgrade(`/exec/${created.Id}/start`, { Detach: false, Tty: false });
                const out = await this.collectExec(socket, head, input.timeout);
                return { exitCode: await this.execExitCode(h, created.Id), ...out };
            },
            (r) => ({ exitCode: r.exitCode }),
        );
    }

    /** The exit code of an exec, read once the engine says it is no longer running (polled for up to 2 s; 1 when it never stops). */
    private async execExitCode(h: HostContext, execId: string): Promise<number> {
        const deadline = Date.now() + 2000;
        for (;;) {
            let inspect: any;
            try {
                inspect = await h.client.json<any>('GET', `/exec/${execId}/json`);
            } catch {
                return 1;
            }
            if (inspect?.Running !== true) return Number(inspect?.ExitCode ?? 0);
            if (Date.now() >= deadline) return 1;
            await new Promise((r) => setTimeout(r, 50));
        }
    }

    private collectExec(socket: Duplex, head: Buffer, timeoutSeconds: number): Promise<{ stdout: string; stderr: string; truncated: boolean }> {
        return new Promise((resolve, reject) => {
            const chunks: Record<'stdout' | 'stderr', Buffer[]> = { stdout: [], stderr: [] };
            const sizes = { stdout: 0, stderr: 0 };
            let truncated = false;
            let pending = Buffer.alloc(0);
            const feed = (data: Buffer) => {
                pending = Buffer.concat([pending, data]);
                while (pending.length >= 8) {
                    const size = pending.readUInt32BE(4);
                    if (pending.length < 8 + size) break;
                    const stream = pending[0] === 2 ? 'stderr' : 'stdout';
                    const payload = pending.subarray(8, 8 + size);
                    pending = pending.subarray(8 + size);
                    const room = EXEC_OUTPUT_CAP - sizes[stream];
                    if (payload.length > room) truncated = true;
                    if (room > 0) {
                        const part = payload.subarray(0, room);
                        chunks[stream].push(Buffer.from(part));
                        sizes[stream] += part.length;
                    }
                }
            };
            const timer = setTimeout(() => {
                socket.destroy();
                reject(new DockerError(504, `the command did not finish in ${timeoutSeconds} s`));
            }, timeoutSeconds * 1000);
            const finish = () => {
                clearTimeout(timer);
                resolve({ stdout: Buffer.concat(chunks.stdout).toString('utf8'), stderr: Buffer.concat(chunks.stderr).toString('utf8'), truncated });
            };
            if (head?.length) feed(head);
            socket.on('data', feed);
            socket.on('end', finish);
            socket.on('close', finish);
            socket.on('error', (err) => {
                clearTimeout(timer);
                reject(new DockerError(502, `cannot reach Docker: ${message(err)}`));
            });
        });
    }

    /** The rules an exec must pass (not read-only, a known host and container, not protected): the container, else the error. */
    async checkExec(hostName: string | undefined, ref: string, caller: DockerCaller = {}): Promise<{ host: string; container: DockerContainer }> {
        const brief = `interactive session in ${ref}`;
        await this.refusing(caller, hostName, 'docker.exec.session', { kind: 'container', name: ref }, brief, { container: ref }, () => this.assertWritable());
        const h = this.host(hostName);
        const container = this.map(await this.resolve(h, ref));
        await this.refusing(caller, h.name, 'docker.exec.session', { kind: 'container', name: container.name }, `interactive session in ${container.name}`, { container: container.name }, () => {
            this.assertNotProtected(container);
            this.assertNotLocked(h.name, container);
        });
        if (container.state === 'paused') throw new DockerError(409, `container ${container.name} is paused, unpause it before exec`);
        if (container.state !== 'running') throw new DockerError(409, `container ${container.name} is not running`);
        return { host: h.name, container };
    }

    /**
     * Prepares an interactive exec session (a TTY): the rules, the container and the exec created; the socket route
     * refuses the upgrade with the status of the error, and starts it (`startExecSession`) once upgraded.
     */
    async prepareExecSession(
        hostName: string | undefined,
        ref: string,
        options: { command?: string[]; user?: string },
        caller: DockerCaller = {},
    ): Promise<{ host: string; container: DockerContainer; execId: string; command: string[]; user?: string }> {
        await this.refusing(caller, hostName, 'docker.exec.session', { kind: 'container', name: ref }, `interactive session in ${ref}`, { container: ref }, () => this.assertWritable());
        // the same cap as the REST route
        if (options.user !== undefined && options.user !== null && (typeof options.user !== 'string' || options.user.length > 256)) throw new DockerError(400, 'user must be a string');
        const h = this.host(hostName);
        const container = this.map(await this.resolve(h, ref));
        await this.refusing(caller, h.name, 'docker.exec.session', { kind: 'container', name: container.name }, `interactive session in ${container.name}`, { container: container.name }, () => {
            this.assertNotProtected(container);
            this.assertNotLocked(h.name, container);
        });
        if (container.state === 'paused') throw new DockerError(409, `container ${container.name} is paused, unpause it before exec`);
        if (container.state !== 'running') throw new DockerError(409, `container ${container.name} is not running`);
        const command = options.command && options.command.length ? options.command : DEFAULT_SHELL;
        const created = await h.client.json<{ Id: string }>('POST', `/containers/${container.id}/exec`, {
            body: {
                AttachStdin: true,
                AttachStdout: true,
                AttachStderr: true,
                Tty: true,
                Cmd: command,
                Env: ['TERM=xterm-256color'],
                ...(options.user ? { User: options.user } : {}),
            },
        });
        return { host: h.name, container, execId: created.Id, command, ...(options.user ? { user: options.user } : {}) };
    }

    /** Starts a prepared exec and hands over the raw TTY stream (plus a `resize`). */
    async startExecSession(
        prepared: { host: string; container: DockerContainer; execId: string; command: string[]; user?: string },
        size: { cols?: number; rows?: number },
        caller: DockerCaller = {},
    ): Promise<{ socket: Duplex; head: Buffer; resize(cols: number, rows: number): Promise<void>; exitCode(): Promise<number> }> {
        const h = this.host(prepared.host);
        const resize = async (cols: number, rows: number) => {
            try {
                await h.client.request('POST', `/exec/${prepared.execId}/resize`, { query: { h: rows, w: cols } });
            } catch {
                // the exec may have ended
            }
        };
        const { socket, head } = await this.audited(
            caller,
            h.name,
            'docker.exec.session',
            { kind: 'container', name: prepared.container.name },
            `interactive session in ${prepared.container.name}: ${prepared.command.join(' ')}`,
            { container: prepared.container.name, command: prepared.command, ...(prepared.user ? { user: prepared.user } : {}) },
            () => h.client.upgrade(`/exec/${prepared.execId}/start`, { Detach: false, Tty: true }),
        );
        if (size.cols && size.rows) await resize(size.cols, size.rows);
        return { socket, head, resize, exitCode: () => this.execExitCode(h, prepared.execId) };
    }

    // ---------------------------------------------------------------------------------------------------------
    // Images
    // ---------------------------------------------------------------------------------------------------------

    async images(hostName?: string): Promise<{ host: string; images: DockerImage[] }> {
        const h = this.host(hostName);
        const [raw, containers] = await Promise.all([h.client.json<any[]>('GET', '/images/json'), this.rawContainers(h)]);
        const images = (raw ?? []).map((i): DockerImage => {
            const tags = ((i.RepoTags ?? []) as string[]).filter((t) => t && t !== '<none>:<none>');
            return {
                id: String(i.Id),
                shortId: shortId(i.Id),
                tags,
                sizeBytes: Number(i.Size ?? 0),
                createdAt: isoSeconds(i.Created),
                containers: containers.filter((c) => c.ImageID === i.Id).length,
                dangling: tags.length === 0,
            };
        });
        images.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.id.localeCompare(b.id));
        return { host: h.name, images };
    }

    async removeImage(hostName: string | undefined, id: string, options: { force?: boolean }, caller: DockerCaller = {}): Promise<{ ok: true; untagged: string[]; deleted: string[] }> {
        await this.refusing(caller, hostName, 'docker.image.remove', { kind: 'image', name: id }, `remove image ${id}`, { image: id }, () => this.assertWritable());
        const h = this.host(hostName);
        if (!id || !id.trim()) throw new DockerError(400, 'an image is required');
        assertPathName('image', id);
        return this.audited(
            caller,
            h.name,
            'docker.image.remove',
            { kind: 'image', name: id },
            `remove image ${id}`,
            { image: id, force: options.force === true },
            async () => {
                const items = (await h.client.json<any[]>('DELETE', `/images/${encodeURIComponent(id)}`, { query: { force: options.force ? 1 : 0 } })) ?? [];
                return {
                    ok: true as const,
                    untagged: items.filter((i) => i.Untagged).map((i) => String(i.Untagged)),
                    deleted: items.filter((i) => i.Deleted).map((i) => String(i.Deleted)),
                };
            },
        );
    }

    async pruneImages(hostName: string | undefined, options: { all?: boolean }, caller: DockerCaller = {}): Promise<PruneResult> {
        await this.refusing(caller, hostName, 'docker.images.prune', { kind: 'images', name: options.all ? 'unused' : 'dangling' }, options.all ? 'prune every unused image' : 'prune dangling images', { all: options.all === true }, () => this.assertWritable());
        const h = this.host(hostName);
        return this.audited(
            caller,
            h.name,
            'docker.images.prune',
            { kind: 'images', name: options.all ? 'unused' : 'dangling' },
            options.all ? 'prune every unused image' : 'prune dangling images',
            { all: options.all === true },
            async () => {
                const res = await h.client.json<any>('POST', '/images/prune', { query: { filters: JSON.stringify({ dangling: [options.all ? 'false' : 'true'] }) }, timeoutMs: 120_000 });
                const removed: string[] = [];
                for (const i of (res?.ImagesDeleted ?? []) as any[]) removed.push(String(i.Untagged ?? i.Deleted));
                return { removed, reclaimedBytes: Number(res?.SpaceReclaimed ?? 0) };
            },
            (r) => ({ removed: r.removed.length, reclaimedBytes: r.reclaimedBytes }),
        );
    }

    // ---------------------------------------------------------------------------------------------------------
    // Operations (pulls)
    // ---------------------------------------------------------------------------------------------------------

    /** Compose output can quote values (`.env`, interpolation): only `docker:admin` sees the log and message of a `stack-up`. */
    private shownTo(op: DockerOperation, caller?: DockerCaller): DockerOperation {
        if (op.kind !== 'stack-up' || this.mayReadDeployLog(caller?.admin === true, caller?.signedIn === true)) return { ...op };
        const { message: _message, ...rest } = op;
        return { ...rest, log: [] };
    }

    /** Whether the `log` and `message` of a `stack-up` are shown: to `docker:admin`, and a caller without a principal only when `allowUnprotected` is on. */
    mayReadDeployLog(admin: boolean, principal: boolean): boolean {
        return admin && (principal || this.settings.allowUnprotected === true);
    }

    /** The operation as callers without the right to its log may see it (the event personalizer of the plugin uses it). */
    operationForReaders(op: DockerOperation): DockerOperation {
        return this.shownTo(op, {});
    }

    operations(caller?: DockerCaller): { operations: DockerOperation[] } {
        // every running operation, then the most recent finished ones up to MAX_OPERATIONS in all (newest first)
        const running = this.operationRecords.filter((r) => r.op.state === 'running').length;
        let room = Math.max(0, MAX_OPERATIONS - running);
        const kept = new Set<OperationRecord>();
        for (let i = this.operationRecords.length - 1; i >= 0; i--) {
            const r = this.operationRecords[i];
            if (r.op.state === 'running') kept.add(r);
            else if (room > 0) {
                kept.add(r);
                room--;
            }
        }
        return { operations: this.operationRecords.filter((r) => kept.has(r)).map((r) => this.shownTo(r.op, caller)).reverse() };
    }

    operation(id: string, caller?: DockerCaller): { operation: DockerOperation } {
        const record = this.operationRecords.find((r) => r.op.id === id);
        if (!record) throw new DockerError(404, `no such operation: ${id}`);
        return { operation: this.shownTo(record.op, caller) };
    }

    /** Resolves when the operation ended (done or failed). */
    async waitOperation(id: string): Promise<DockerOperation> {
        const record = this.operationRecords.find((r) => r.op.id === id);
        if (!record) throw new DockerError(404, `no such operation: ${id}`);
        await record.done;
        return { ...record.op };
    }

    private iso(): string {
        return this.now().toISOString().replace(/\.\d{3}Z$/, 'Z');
    }

    private startOperation(kind: DockerOperation['kind'], title: string, host: string, caller: DockerCaller, run: (update: (patch: Partial<DockerOperation>) => void) => Promise<string | undefined>, key?: string, names?: string[]): DockerOperation {
        if (this.operationRecords.filter((r) => r.op.state === 'running').length >= MAX_RUNNING_OPERATIONS) throw new DockerError(409, `too many operations are running (${MAX_RUNNING_OPERATIONS} at most)`);
        const busy = names?.find((n) => this.operationRecords.some((r) => r.op.state === 'running' && r.names?.includes(n)));
        if (busy) throw new DockerError(409, `container ${busy.slice(busy.indexOf('/') + 1)} is already being updated`);
        const op: DockerOperation = { id: this.newId(), kind, title, state: 'running', startedAt: this.iso(), progress: null, log: [], ...(caller.name ? { user: caller.name } : {}), host };
        const record: OperationRecord = { op, key, names, done: Promise.resolve(), lastProgressEvent: 0 };
        const emit = (force: boolean) => {
            const now = Date.now();
            if (!force && now - record.lastProgressEvent < 1000) return;
            record.lastProgressEvent = now;
            void Promise.resolve(this.options.publish?.(OPERATION_EVENT, { ...op }, 'docker:read')).catch(() => undefined);
        };
        const update = (patch: Partial<DockerOperation>) => {
            Object.assign(op, patch);
            emit(false);
        };
        this.operationRecords.push(record);
        // only finished records go: a running one still holds its stack and counts toward the running cap
        if (this.operationRecords.length > MAX_OPERATIONS * 2) {
            let excess = this.operationRecords.length - MAX_OPERATIONS;
            for (let i = 0; i < this.operationRecords.length && excess > 0; ) {
                if (this.operationRecords[i].op.state === 'running') i++;
                else {
                    this.operationRecords.splice(i, 1);
                    excess--;
                }
            }
        }
        emit(true);
        record.done = (async () => {
            try {
                const final = await run(update);
                op.state = 'done';
                op.finishedAt = this.iso();
                if (final) op.message = final;
            } catch (err) {
                op.state = 'failed';
                op.finishedAt = this.iso();
                op.error = message(err);
            }
            emit(true);
        })();
        return { ...op };
    }

    /** Pulls one image (progress as bytes of the layers) and returns the last status line. */
    private async pullInto(h: HostContext, image: string, update: (patch: Partial<DockerOperation>) => void): Promise<string | undefined> {
        const { name, tag } = normalizeImageRef(image);
        const query = tag.startsWith('@') ? { fromImage: `${name}${tag}` } : { fromImage: name, tag };
        const login = this.registryFor(name);
        const res = await h.client.stream('POST', '/images/create', { query, timeoutMs: 60_000, ...(login ? { headers: { 'X-Registry-Auth': registryAuthHeader(login) } } : {}) });
        const layers = new Map<string, { current: number; total: number }>();
        let last: string | undefined;
        let error: string | undefined;
        let buffer = '';
        const line = (text: string) => {
            if (!text.trim()) return;
            let item: any;
            try {
                item = JSON.parse(text);
            } catch {
                return;
            }
            if (item.error) error = String(item.error);
            if (item.status) last = String(item.status);
            const d = item.progressDetail;
            if (item.id && d && Number(d.total) > 0) layers.set(String(item.id), { current: Number(d.current ?? 0), total: Number(d.total) });
            if (layers.size) {
                let current = 0;
                let total = 0;
                for (const l of layers.values()) {
                    current += Math.min(l.current, l.total);
                    total += l.total;
                }
                update({ progress: { current, total }, ...(last ? { message: last } : {}) });
            } else if (last) {
                update({ message: last });
            }
        };
        const silenceMs = this.options.pullSilenceMs ?? 120_000;
        await new Promise<void>((resolve, reject) => {
            let ended = false;
            let timer: NodeJS.Timeout | undefined;
            const finish = (err?: Error) => {
                clearTimeout(timer);
                if (err) {
                    res.destroy();
                    reject(err);
                } else {
                    resolve();
                }
            };
            // An engine that goes silent fails the pull
            const arm = () => {
                clearTimeout(timer);
                timer = setTimeout(() => finish(new Error(`the engine sent nothing for ${Math.round(silenceMs / 1000)} s`)), silenceMs);
            };
            arm();
            res.on('data', (chunk: Buffer) => {
                arm();
                buffer += chunk.toString('utf8');
                const parts = buffer.split('\n');
                buffer = parts.pop() ?? '';
                parts.forEach(line);
            });
            res.on('end', () => {
                ended = true;
                line(buffer);
                finish();
            });
            // A connection that closes without the end of the stream ends without a result
            res.on('close', () => {
                if (!ended) finish(new Error('the engine closed the connection before the pull ended'));
            });
            res.on('error', () => finish(new Error('the engine closed the connection before the pull ended')));
        });
        if (error) throw new Error(error);
        return last;
    }

    /** Starts a pull in the background; 202 with the operation. */
    async pull(hostName: string | undefined, image: unknown, caller: DockerCaller = {}): Promise<DockerOperation> {
        if (typeof image !== 'string' || !image.trim() || image.length > 512 || /\s/.test(image.trim())) throw new DockerError(400, 'image must be an image name, for example nginx:1.27');
        const ref = normalizeImageRef(image).ref;
        await this.refusing(caller, hostName, 'docker.image.pull', { kind: 'image', name: ref }, `pull image ${ref}`, { image: ref }, () => this.assertWritable());
        const h = this.host(hostName);
        return this.startOperation('pull', `Pull ${ref}`, h.name, caller, (update) =>
            this.audited(caller, h.name, 'docker.image.pull', { kind: 'image', name: ref }, `pull image ${ref}`, { image: ref }, () => this.pullInto(h, ref, update)),
        );
    }

    // ---------------------------------------------------------------------------------------------------------
    // Registries (section 14.1)
    // ---------------------------------------------------------------------------------------------------------

    /** The login for the registry an image comes from (used by every Engine API pull); a registries file that cannot be read is warned about once and the pull goes without. */
    private registryFor(imageName: string): RegistryEntry | undefined {
        try {
            return this.registryStore.find(registryOfImage(imageName));
        } catch (err) {
            this.warnOnce('registries', `docker: ${message(err)}; pulls go without registry logins`);
            return undefined;
        }
    }

    /** The logins as the engine hands them to compose: `<private folder>/docker/config.json` (0600) and its folder (0700), or undefined without any login. */
    private writeDockerConfig(privateDir: string): { folder: string; secrets: string[] } | undefined {
        let entries: RegistryEntry[];
        try {
            entries = this.registryStore.load();
        } catch (err) {
            this.warnOnce('registries', `docker: ${message(err)}; compose runs go without registry logins`);
            return undefined;
        }
        if (!entries.length) return undefined;
        const folder = join(privateDir, 'docker');
        mkdirSync(folder, { mode: 0o700 });
        chmodSync(folder, 0o700);
        const file = join(folder, 'config.json');
        writeFileSync(file, dockerConfigJson(entries), { flag: 'wx', mode: 0o600 });
        chmodSync(file, 0o600);
        // the docker CLI finds its plugins (compose) under DOCKER_CONFIG: keep the server user's plugins findable through a link in the private folder
        const plugins = join(process.env.HOME || homedir(), '.docker', 'cli-plugins');
        if (statSync(plugins, { throwIfNoEntry: false })?.isDirectory()) symlinkSync(plugins, join(folder, 'cli-plugins'));
        return { folder, secrets: registrySecrets(entries) };
    }

    /** The server of a registry named by a path or an argument; 404 `no such registry` for text that is not a server. */
    private registryServer(raw: string): string {
        try {
            return normalizeRegistryServer(raw);
        } catch {
            throw new DockerError(404, `no such registry: ${String(raw).slice(0, 253)}`);
        }
    }

    /** The server a refused or failed change is audited under (a name that is not a server is `(invalid)`). */
    private registryLabel(raw: unknown): string {
        try {
            return normalizeRegistryServer(raw);
        } catch {
            return '(invalid)';
        }
    }

    /** Checks a login with the engine's `POST /auth`: its status text, or 400 `login to <server> failed: <engine message>` (an unreachable engine keeps its 502). */
    private async engineLogin(h: HostContext, server: string, username: string, password: string): Promise<string> {
        try {
            const res = await h.client.json<{ Status?: string }>('POST', '/auth', { body: { username, password, serveraddress: server } });
            return typeof res?.Status === 'string' && res.Status ? scrub(res.Status, password) : 'Login Succeeded';
        } catch (err) {
            if (!(err instanceof DockerError) || err.message.startsWith('cannot reach Docker at ') || err.message.startsWith('cannot read the TLS files of ')) throw err;
            throw new DockerError(400, `login to ${server} failed: ${scrub(err.message, password)}`);
        }
    }

    /** The logins, without their passwords, sorted by server. */
    registries(): { registries: DockerRegistry[] } {
        return { registries: this.registryStore.load().map(toRegistry) };
    }

    /** One login without its password, or undefined. */
    registry(server: string): DockerRegistry | undefined {
        const entry = this.registryStore.find(this.registryServer(server));
        return entry ? toRegistry(entry) : undefined;
    }

    /** Adds a login after the engine of the host accepted it; 409 for a server that is already there. */
    async addRegistry(hostName: string | undefined, body: { server?: unknown; username?: unknown; password?: unknown }, caller: DockerCaller = {}): Promise<{ registry: DockerRegistry }> {
        const event = 'docker.registry.add';
        const input = body && typeof body === 'object' ? body : {};
        const label = this.registryLabel(input.server);
        await this.refusing(caller, hostName, event, { kind: 'registry', name: label }, `add the login to registry ${label}`, {}, () => this.assertWritable());
        const server = normalizeRegistryServer(input.server);
        const username = checkUsername(input.username);
        const password = checkPassword(input.password);
        const h = this.host(hostName);
        const target = { kind: 'registry', name: server };
        const details = `add the login to registry ${server}`;
        await this.refusing(caller, h.name, event, target, details, { server, username }, () => {
            const entries = this.registryStore.load();
            if (entries.some((e) => e.server === server)) throw new DockerError(409, `registry ${server} already exists`);
            if (entries.length >= MAX_REGISTRIES) throw new DockerError(409, `too many registries (${MAX_REGISTRIES} at most)`);
        });
        const entry = await this.audited(caller, h.name, event, target, details, { server, username }, async () => {
            await this.engineLogin(h, server, username, password);
            const at = this.iso();
            const created: RegistryEntry = { server, username, password, addedBy: caller.name || 'anonymous', addedAt: at, updatedAt: at };
            return this.registryStore.mutate((entries) => {
                if (entries.some((e) => e.server === server)) throw new DockerError(409, `registry ${server} already exists`);
                if (entries.length >= MAX_REGISTRIES) throw new DockerError(409, `too many registries (${MAX_REGISTRIES} at most)`);
                return { entries: [...entries, created], result: created };
            });
        });
        return { registry: toRegistry(entry) };
    }

    /** Changes the username or the password of a login, checked with the engine like an add; 404 for an unknown server. */
    async updateRegistry(hostName: string | undefined, rawServer: string, body: { username?: unknown; password?: unknown }, caller: DockerCaller = {}): Promise<{ registry: DockerRegistry }> {
        const event = 'docker.registry.update';
        const server = this.registryServer(rawServer);
        await this.refusing(caller, hostName, event, { kind: 'registry', name: server }, `update the login to registry ${server}`, {}, () => this.assertWritable());
        const input = body && typeof body === 'object' ? body : {};
        if (input.username === undefined && input.password === undefined) throw new DockerError(400, 'username or password is required');
        const username = input.username === undefined ? undefined : checkUsername(input.username);
        const password = input.password === undefined ? undefined : checkPassword(input.password);
        const h = this.host(hostName);
        const current = this.registryStore.find(server);
        if (!current) throw new DockerError(404, `no such registry: ${server}`);
        const nextUser = username ?? current.username;
        const nextPassword = password ?? current.password;
        const entry = await this.audited(caller, h.name, event, { kind: 'registry', name: server }, `update the login to registry ${server}`, { server, username: nextUser }, async () => {
            await this.engineLogin(h, server, nextUser, nextPassword);
            const at = this.iso();
            return this.registryStore.mutate((entries) => {
                const at2 = entries.findIndex((e) => e.server === server);
                if (at2 < 0) throw new DockerError(404, `no such registry: ${server}`);
                const updated: RegistryEntry = { ...entries[at2], username: nextUser, password: nextPassword, updatedAt: at };
                return { entries: entries.map((e, i) => (i === at2 ? updated : e)), result: updated };
            });
        });
        return { registry: toRegistry(entry) };
    }

    /** Removes a login (it applies to every host); 404 for an unknown server. */
    async removeRegistry(rawServer: string, caller: DockerCaller = {}): Promise<{ ok: true }> {
        const event = 'docker.registry.remove';
        const server = this.registryServer(rawServer);
        await this.refusing(caller, undefined, event, { kind: 'registry', name: server }, `remove the login to registry ${server}`, {}, () => this.assertWritable());
        const current = this.registryStore.find(server);
        if (!current) throw new DockerError(404, `no such registry: ${server}`);
        await this.audited(caller, LOCAL_HOST, event, { kind: 'registry', name: server }, `remove the login to registry ${server}`, { server, username: current.username }, () =>
            this.registryStore.mutate((entries) => {
                if (!entries.some((e) => e.server === server)) throw new DockerError(404, `no such registry: ${server}`);
                return { entries: entries.filter((e) => e.server !== server), result: undefined };
            }),
        );
        return { ok: true };
    }

    /** Tries a stored login with the engine of the host: `ok` false with the engine's message for a refused login (never a 4xx for that). */
    async testRegistry(hostName: string | undefined, rawServer: string, caller: DockerCaller = {}): Promise<{ ok: boolean; message: string }> {
        const server = this.registryServer(rawServer);
        const h = this.host(hostName);
        const current = this.registryStore.find(server);
        if (!current) throw new DockerError(404, `no such registry: ${server}`);
        return this.audited(
            caller,
            h.name,
            'docker.registry.test',
            { kind: 'registry', name: server },
            `test the login to registry ${server}`,
            { server, username: current.username },
            async () => {
                try {
                    return { ok: true, message: await this.engineLogin(h, server, current.username, current.password) };
                } catch (err) {
                    if (err instanceof DockerError && err.status === 400 && err.message.startsWith(`login to ${server} failed: `)) return { ok: false, message: err.message.slice(`login to ${server} failed: `.length) };
                    throw err;
                }
            },
            (r) => ({ ok: r.ok }),
        );
    }

    // ---------------------------------------------------------------------------------------------------------
    // Stacks
    // ---------------------------------------------------------------------------------------------------------

    /** The roots that apply to a host: the folders belong to the hosts of `composeHosts`, no root file or `down` stack is used for another host. */
    private composeRootsFor(h: HostContext): string[] {
        const hosts = Array.isArray(this.settings.composeHosts) ? this.settings.composeHosts : [LOCAL_HOST];
        return hosts.includes(h.name) ? this.composeRoots() : [];
    }

    /** The roots that are absolute paths (the others are ignored). */
    private composeRoots(): string[] {
        return Array.isArray(this.settings.composeRoots) ? this.settings.composeRoots.filter((r) => typeof r === 'string' && isAbsolute(r.trim())).map((r) => r.trim()) : [];
    }

    private readonly folderChecks = new Map<string, { at: number; forbidden: boolean }>();
    private folderCheckHits = 0;
    private folderCheckMisses = 0;
    private unregisterCaches: Array<() => void> = [];

    /** Shows the folder checks on the Cache tab (contract 35.4): their count and hit rate, clearable on this copy; dropped by {@link dispose}. */
    registerCaches(cache: IQdCache): void {
        for (const off of this.unregisterCaches.splice(0)) off();
        this.unregisterCaches.push(
            cache.registerLocal({ name: 'docker.folder-checks', title: 'Stack folder checks', stats: () => ({ entries: this.folderChecks.size, hits: this.folderCheckHits, misses: this.folderCheckMisses }), clear: () => this.folderChecks.clear() }),
        );
    }

    /**
     * Section 14.7: a stack folder that is the server's data folder or the plugin's, lies inside one, or contains one (found by device
     * and inode, searching at most 4 levels deep and 2000 entries, so another mount or a link to the same folder is found too) is never
     * used: not found, not written, not deployed, not taken down. One warning in the log. The answer is kept for 10 s.
     */
    private forbiddenFolder(folder: string): boolean {
        const targets = [this.options.serverDataDir, this.options.dataDir].filter((x): x is string => typeof x === 'string' && x !== '');
        if (!targets.length) return false;
        const cached = this.folderChecks.get(folder);
        if (cached && Date.now() - cached.at < 10_000) {
            this.folderCheckHits++;
            return cached.forbidden;
        }
        this.folderCheckMisses++;
        const ids = new Set<string>();
        const reals: string[] = [];
        for (const t of targets) {
            const st = statSync(t, { throwIfNoEntry: false });
            if (st) ids.add(`${st.dev}:${st.ino}`);
            reals.push(realOrText(t));
        }
        const same = (path: string): boolean => {
            const st = statSync(path, { throwIfNoEntry: false });
            return !!st && ids.has(`${st.dev}:${st.ino}`);
        };
        const search = (): boolean => {
            if (same(folder)) return true;
            const real = realOrText(folder);
            if (reals.some((r) => isUnder(real, r))) return true;
            let seen = 0;
            let level: string[] = [folder];
            for (let depth = 1; depth <= 4 && level.length; depth++) {
                const next: string[] = [];
                for (const dir of level) {
                    let entries: string[];
                    try {
                        entries = readdirSync(dir);
                    } catch {
                        continue;
                    }
                    for (const entry of entries) {
                        if (++seen > 2000) return false;
                        const path = join(dir, entry);
                        if (same(path)) return true;
                        // links are compared but not followed
                        if (depth < 4 && lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) next.push(path);
                    }
                }
                level = next;
            }
            return false;
        };
        const forbidden = search();
        this.folderChecks.set(folder, { at: Date.now(), forbidden });
        if (forbidden) this.warnOnce(`datafolder:${folder}`, `docker: ignoring the stack folder ${folder}: it is, contains or lies inside the server's data folder`);
        return forbidden;
    }

    /** {@link findRootComposeFile} without the folders the server's data may be in. */
    private rootComposeFile(name: string, roots: string[]): FoundComposeFile | null {
        const found = findRootComposeFile(name, roots);
        return found && !this.forbiddenFolder(dirname(found.path)) ? found : null;
    }

    /**
     * The compose file of a stack: the first of the stack's `config_files` label (only on a unix socket host, and it must
     * pass the checks of the roots) and `<root>/<name>/compose.yaml|compose.yml|docker-compose.yml|docker-compose.yaml`
     * (the stack folder a real folder directly under the root). `real` is the checked path the CLI is given.
     */
    private composeFileOf(h: HostContext, name: string, configFiles: string[]): FoundComposeFile | null {
        const roots = this.composeRootsFor(h);
        if (!roots.length) return null;
        const label = configFiles[0];
        if (label && h.client.isUnixSocket) {
            const real = checkStackComposeFile(label, roots);
            if (real && !this.forbiddenFolder(dirname(label))) return { path: label, real };
        }
        return this.rootComposeFile(name, roots);
    }

    /** Whether a path lies in one of the plugin's private folders (the compose files of a run: `<dataDir>/tmp/...`, or `qd-docker-*` under the system temporary folder). */
    private isPrivatePath(path: string): boolean {
        const roots: string[] = [];
        if (this.options.dataDir) {
            const own = join(this.options.dataDir, 'tmp');
            roots.push(own, realOrText(own));
        }
        for (const base of [tmpdir(), realOrText(tmpdir())]) roots.push(join(base, 'qd-docker-'));
        const normalized = normalizeHostPath(path) ?? path;
        // `<tmp>/qd-docker-<random>/...` is a folder named by prefix, the others are folders
        return roots.some((root) => (root.endsWith('qd-docker-') ? normalized.startsWith(root) : isUnder(normalized, root)));
    }

    /**
     * The compose files a label names, as they are shown: a file in the plugin's private folder is replaced by the stack's
     * managed file (rule 2 of section 12) or left out, and a name shows once.
     */
    private shownConfigFiles(roots: string[], name: string, labelFiles: string[]): string[] {
        const shown: string[] = [];
        let managed: string | undefined;
        for (const file of labelFiles) {
            let path = file;
            if (this.isPrivatePath(file)) {
                managed ??= this.rootComposeFile(name, roots)?.path ?? '';
                path = managed;
            }
            if (path && !shown.includes(path)) shown.push(path);
        }
        return shown;
    }

    private stackOf(h: HostContext, name: string, containers: DockerContainer[], composeFile: string | null): DockerStack {
        const running = containers.filter((c) => c.state === 'running').length;
        const first = containers.find((c) => c.labels[COMPOSE_WORKING_DIR] || c.labels[COMPOSE_CONFIG_FILES]);
        return {
            name,
            state: running === 0 ? 'stopped' : running === containers.length ? 'running' : 'partial',
            containers: containers.length,
            running,
            services: Array.from(new Set(containers.map((c) => c.service).filter((s): s is string => !!s))).sort(),
            workingDir: first?.labels[COMPOSE_WORKING_DIR] ?? '',
            configFiles: this.shownConfigFiles(this.composeRootsFor(h), name, (first?.labels[COMPOSE_CONFIG_FILES] ?? '').split(',').map((s) => s.trim()).filter(Boolean)),
            composeFile,
            editable: false,
        };
    }

    private downStack(name: string, file: string): DockerStack {
        return { name, state: 'down', containers: 0, running: 0, services: [], workingDir: dirname(file), configFiles: [file], composeFile: file, editable: false };
    }

    /** The `GET /compose` error of a host (why no stack can be edited there), or undefined when compose is available. */
    private async composeUnavailable(h: HostContext): Promise<string | undefined> {
        try {
            const status = await this.composeStatus(h.name);
            return status.available ? undefined : (status.error ?? COMPOSE_NOT_FOUND);
        } catch (err) {
            return message(err);
        }
    }

    /**
     * Section 14.3: whether a stack may be edited and deployed, and why not (in this order: compose is not available, the
     * compose file is not one the plugin may use, a protected container, a hidden one). `raw` are the engine's containers
     * of the project, hidden ones included.
     */
    private editability(name: string, raw: any[], found: FoundComposeFile | null, labelFile: string | undefined, unavailable: string | undefined): { editable: boolean; reason?: string } {
        const no = (reason: string) => ({ editable: false, reason });
        if (unavailable) return no(unavailable);
        if (!found) return no(labelFile ? `the compose file of stack ${name} is outside the compose folders (composeRoots): ${labelFile}` : `stack ${name} has no compose file under composeRoots`);
        if (raw.some((c) => this.map(c).protected)) return no(`stack ${name} has a protected container`);
        if (raw.some((c) => this.isHidden(containerName(c), c.Labels ?? {}))) return no(`stack ${name} has containers this plugin may not change`);
        return { editable: true };
    }

    /** A stack that has visible containers, with its compose file by the rule of section 12 and its editability. */
    private stackWithContainers(h: HostContext, name: string, list: DockerContainer[], raw: any[], unavailable: string | undefined): { stack: DockerStack; found: FoundComposeFile | null } {
        const stack = this.stackOf(h, name, list, null);
        const found = this.composeFileOf(h, name, stack.configFiles);
        stack.composeFile = found?.path ?? null;
        Object.assign(stack, this.editability(name, raw, found, stack.configFiles[0], unavailable));
        return { stack, found };
    }

    /** A stack of a root's folder that has no containers at all. */
    private downStackOf(name: string, file: FoundComposeFile, unavailable: string | undefined): DockerStack {
        return Object.assign(this.downStack(name, file.path), this.editability(name, [], file, undefined, unavailable));
    }

    /** The compose project of each engine container, hidden ones included. */
    private byProject(all: any[]): Map<string, any[]> {
        const groups = new Map<string, any[]>();
        for (const c of all) {
            const project = (c.Labels ?? {})[COMPOSE_PROJECT];
            if (project) groups.set(project, [...(groups.get(project) ?? []), c]);
        }
        return groups;
    }

    /** The compose projects that have containers at all, hidden ones included. */
    private async projectsWithContainers(h: HostContext): Promise<Set<string>> {
        return new Set(this.byProject(await this.allRawContainers(h)).keys());
    }

    /**
     * The compose file of the down stack that a root's folder `name` stands for, or null: a project of that name has containers (hidden ones too),
     * no root has a compose file there, or the file is already the compose file of a project with containers under another name
     * (`name:` in the file or `-p`), so the folder is not a second, down stack.
     */
    private downStackFile(name: string, roots: string[], all: any[]): FoundComposeFile | null {
        if (all.some((c) => (c.Labels ?? {})[COMPOSE_PROJECT] === name)) return null;
        const found = this.rootComposeFile(name, roots);
        if (!found) return null;
        const claimed = all.some((c) => {
            const labels = c.Labels ?? {};
            const project = labels[COMPOSE_PROJECT];
            if (!project || project === name) return false;
            const files = String(labels[COMPOSE_CONFIG_FILES] ?? '').split(',').map((f) => f.trim()).filter(Boolean);
            return files.some((f) => f === found.path || realOrText(f) === found.real);
        });
        return claimed ? null : found;
    }

    async stacks(hostName?: string): Promise<{ host: string; stacks: DockerStack[] }> {
        const h = this.host(hostName);
        const all = await this.allRawContainers(h);
        const unavailable = await this.composeUnavailable(h);
        const containers = this.visible(all).map((c) => this.map(c));
        const groups = new Map<string, DockerContainer[]>();
        for (const c of containers) if (c.stack) groups.set(c.stack, [...(groups.get(c.stack) ?? []), c]);
        const projects = this.byProject(all);
        const stacks = Array.from(groups.entries()).map(([name, list]) => this.stackWithContainers(h, name, list, projects.get(name) ?? [], unavailable).stack);
        // a folder of a root with a compose file is a stack even without containers; a project whose containers are all hidden is not, nor is a folder whose file runs as a project of another name
        const roots = this.composeRootsFor(h);
        for (const folder of discoverComposeStacks(roots)) {
            const file = this.downStackFile(folder.name, roots, all);
            if (file && !this.forbiddenFolder(dirname(file.path))) stacks.push(this.downStackOf(folder.name, file, unavailable));
        }
        return { host: h.name, stacks: sortBy(stacks, (s) => s.name) };
    }

    private async stackContainers(h: HostContext, name: string): Promise<DockerContainer[]> {
        const containers = (await this.rawContainers(h)).map((c) => this.map(c)).filter((c) => c.stack === name);
        if (containers.length === 0) throw new DockerError(404, `no such stack: ${name}`);
        return sortBy(containers, (c) => c.name);
    }

    async stack(hostName: string | undefined, name: string) {
        const h = this.host(hostName);
        const all = await this.allRawContainers(h);
        const unavailable = await this.composeUnavailable(h);
        const containers = this.visible(all).map((c) => this.map(c)).filter((c) => c.stack === name);
        const roots = this.composeRootsFor(h);
        let stack: DockerStack;
        let real: string | null = null;
        if (containers.length) {
            const described = this.stackWithContainers(h, name, sortBy(containers, (c) => c.name), this.byProject(all).get(name) ?? [], unavailable);
            stack = described.stack;
            real = described.found?.real ?? null;
        } else {
            // no containers at all: a down stack (a project whose containers are all hidden does not exist)
            const found = this.downStackFile(name, roots, all);
            if (!found) throw new DockerError(404, `no such stack: ${name}`);
            stack = this.downStackOf(name, found, unavailable);
            real = found.real;
        }
        const content = real ? readComposeFile(real, roots, COMPOSE_FILE_CAP) : null;
        return { host: h.name, stack, containers: sortBy(containers, (c) => c.name), composeFile: stack.composeFile && content !== null ? { path: stack.composeFile, content } : null };
    }

    /** The merged logs of a stack's containers (each one's tail), oldest first: `GET /stacks/:name/logs`. */
    async stackLogs(hostName: string | undefined, name: string, options: { tail?: number; since?: string } = {}): Promise<{ host: string; lines: DockerStackLogLine[] }> {
        const h = this.host(hostName);
        const tail = options.tail ?? 100;
        if (!Number.isInteger(tail) || tail < 1 || tail > 2000) throw new DockerError(400, 'tail must be a whole number from 1 to 2000');
        const all = await this.allRawContainers(h);
        const containers = sortBy(this.visible(all).map((c) => this.map(c)).filter((c) => c.stack === name), (c) => c.name);
        if (!containers.length) {
            // a stack of a root's folder has no containers and no logs; any other name does not exist
            const known = this.downStackFile(name, this.composeRootsFor(h), all) !== null;
            if (!known) throw new DockerError(404, `no such stack: ${name}`);
            return { host: h.name, lines: [] };
        }
        const perContainer = await Promise.all(containers.map((c) => this.logs(h.name, c.id, { tail, since: options.since, timestamps: true })));
        // the engine's times have nine fractional digits; padded, the text compares like the time
        const key = (time: string | undefined): string => (time ? time.replace(/(\.\d*)?Z$/, (_m, f: string | undefined) => `.${(f ?? '').slice(1).padEnd(9, '0')}Z`) : '');
        const merged = perContainer.flatMap((r, ci) => r.lines.map((line, li) => ({ ci, li, container: containers[ci], line })));
        merged.sort((a, b) => (key(a.line.time) < key(b.line.time) ? -1 : key(a.line.time) > key(b.line.time) ? 1 : a.ci - b.ci || a.li - b.li));
        return {
            host: h.name,
            lines: merged.map(({ container, line }) => ({ container: container.name, service: container.service, stream: line.stream, ...(line.time ? { time: line.time } : {}), text: line.text })),
        };
    }

    // ---------------------------------------------------------------------------------------------------------
    // Compose (the docker compose CLI of the server's machine)
    // ---------------------------------------------------------------------------------------------------------

    private composeWords(): string[] {
        const words = splitShellWords(this.settings.composeCommand?.trim() || 'docker compose');
        return words.length ? words : ['docker', 'compose'];
    }

    /** The server's cache, the namespace `docker` (given when the plugin is mounted); without it the check is kept in this object. */
    cache?: IQdCache;
    private composeCheck = new Map<string, { at: number; version?: string; error?: string }>();
    private composeChecking = new Map<string, Promise<void>>();
    private readonly composeProcesses = new Set<{ kill(): void }>();
    private composeSlots = 0;
    private readonly composeWaiting: Array<() => void> = [];

    /** At most 5 compose processes run at once besides the operations; more wait. */
    private async withComposeSlot<T>(run: () => Promise<T>): Promise<T> {
        if (this.composeSlots >= MAX_COMPOSE_PROCESSES) await new Promise<void>((resolve) => this.composeWaiting.push(resolve));
        else this.composeSlots++;
        try {
            return await run();
        } finally {
            const next = this.composeWaiting.shift();
            if (next) next();
            else this.composeSlots--;
        }
    }

    /**
     * Kills the compose processes that are running (the server is stopping) and resolves once every running operation has
     * finished, so nothing still writes to the private folders or the stack folders afterwards.
     */
    async dispose(): Promise<void> {
        for (const handle of this.healthHandles.values()) handle.unregister();
        this.healthHandles.clear();
        for (const off of this.unregisterCaches.splice(0)) off();
        this.stopSampler();
        for (let round = 0; round < 5; round++) {
            for (const p of Array.from(this.composeProcesses)) p.kill();
            this.composeProcesses.clear();
            const pending = this.operationRecords.filter((r) => r.op.state === 'running').map((r) => r.done);
            if (!pending.length) break;
            await Promise.allSettled(pending);
        }
    }

    /** 409 for a host compose may not change (`composeHosts`, default only `local`). */
    private assertComposeHost(name: string): void {
        const hosts = Array.isArray(this.settings.composeHosts) ? this.settings.composeHosts : [LOCAL_HOST];
        if (!hosts.includes(name)) throw new DockerError(409, `compose is not enabled for host ${name}`);
    }

    /** Whether the compose CLI answers (`version --short`, 5 s, cached for 60 s, one check at a time) and the roots it works under. */
    async compose(hostName?: string): Promise<{ available: boolean; version?: string; roots: string[]; error?: string; bindMounts: string[]; allowPrivileged: boolean }> {
        const policy = { bindMounts: this.bindMounts(), allowPrivileged: this.settings.allowPrivileged === true };
        return { ...(await this.composeStatus(hostName)), ...policy };
    }

    /** The folders created and edited containers may bind-mount (absolute paths, normalized). */
    bindMounts(): string[] {
        const roots = Array.isArray(this.settings.bindMounts) ? this.settings.bindMounts : [];
        const all = roots.filter((p): p is string => typeof p === 'string').map((p) => normalizeHostPath(p.trim())).filter((p): p is string => p !== null);
        // an entry that covers the server's data folder would let a container read and rewrite the server's own files: ignored
        const data = this.options.serverDataDir ? normalizeHostPath(this.options.serverDataDir) : null;
        const real = this.options.serverDataDir ? realOrText(this.options.serverDataDir) : null;
        return all.filter((root) => {
            const covers = (data !== null && isUnder(data, root)) || (real !== null && isUnder(real, root));
            if (covers && !this.ignoredBindMounts.has(root)) {
                this.ignoredBindMounts.add(root);
                this.options.logger?.warn(`docker: the bindMounts entry ${root} covers the server's data folder and is ignored`);
            }
            return !covers;
        });
    }

    private readonly ignoredBindMounts = new Set<string>();

    /** A new private folder (0700) for the compose files of one check or `up`: `<dataDir>/tmp/<random>`, never the system temporary folder. */
    private makePrivateDir(): string {
        // without a data folder (library use) a fresh 0700 folder straight under the system temporary folder, which only this user can open
        if (!this.options.dataDir) return mkdtempSync(join(tmpdir(), 'qd-docker-'));
        const root = join(this.options.dataDir, 'tmp');
        mkdirSync(root, { recursive: true, mode: 0o700 });
        chmodSync(root, 0o700);
        const owner = statSync(root).uid;
        if (typeof process.getuid === 'function' && owner !== process.getuid()) throw new DockerError(500, `the private folder ${root} is not owned by the server's user`);
        return mkdtempSync(join(root, 'c-'));
    }

    private async composeStatus(hostName?: string): Promise<{ available: boolean; version?: string; roots: string[]; error?: string }> {
        const roots = this.composeRoots();
        if (!roots.length) return { available: false, roots, error: COMPOSE_NO_ROOTS };
        const h = this.host(hostName);
        const hosts = Array.isArray(this.settings.composeHosts) ? this.settings.composeHosts : [LOCAL_HOST];
        if (!hosts.includes(h.name)) return { available: false, roots, error: `compose is not enabled for host ${h.name}` };
        const key = JSON.stringify([this.composeWords(), h.name]);
        const check = async (): Promise<{ at: number; version?: string; error?: string }> => {
            const { argv, env } = this.composeInvocation(h, ['version', '--short']);
            const res = await this.withComposeSlot(() => runCompose({ argv, cwd: process.cwd(), env, timeoutMs: 5000, registry: this.composeProcesses, redact: this.tlsPaths(h) }));
            const entry: { at: number; version?: string; error?: string } = { at: Date.now() };
            if (res.spawnError || res.timedOut || res.exitCode !== 0) entry.error = res.spawnError || res.timedOut ? COMPOSE_NOT_FOUND : (res.lines.at(-1) ?? COMPOSE_NOT_FOUND);
            else entry.version = res.lines.at(-1) ?? '';
            return entry;
        };
        // About this machine's binary: the cache of this process (`cache.local`, the namespace `docker`), one check at a time, for 60 seconds (contract 35.5)
        const kept = this.cache?.local;
        if (kept) {
            const { version, error } = await kept.getOrCreate(`compose-check:${createHash('sha256').update(key).digest('base64url').slice(0, 32)}`, check, { ttl: COMPOSE_CHECK_CACHE_MS / 1000 });
            return error ? { available: false, roots, error } : { available: true, version, roots };
        }
        const cached = this.composeCheck.get(key);
        if (!cached || Date.now() - cached.at > COMPOSE_CHECK_CACHE_MS) {
            let pending = this.composeChecking.get(key);
            if (!pending) {
                pending = check()
                    .then((entry) => void this.composeCheck.set(key, entry))
                    .finally(() => this.composeChecking.delete(key));
                this.composeChecking.set(key, pending);
            }
            await pending;
        }
        const { version, error } = this.composeCheck.get(key)!;
        return error ? { available: false, roots, error } : { available: true, version, roots };
    }

    private async assertCompose(hostName?: string): Promise<void> {
        const info = await this.compose(hostName);
        if (!info.available) throw new DockerError(409, info.error ?? COMPOSE_NOT_FOUND);
    }

    /** The CLI's environment: a few names of the server's, the ones `composeEnv` lists (never DOCKER_* or COMPOSE_*) and the fixed ones. */
    private composeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = {};
        const listed = Array.isArray(this.settings.composeEnv) ? this.settings.composeEnv : [];
        for (const name of [...COMPOSE_BASE_ENV, ...listed.filter((n) => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && !/^(DOCKER_|COMPOSE_)/i.test(n))]) {
            if (process.env[name] !== undefined) env[name] = process.env[name];
        }
        return { ...env, COMPOSE_INTERACTIVE_NO_CLI: '1', COMPOSE_MENU: 'false', NO_COLOR: '1', ...extra };
    }

    /** The TLS file paths of a host: the compose CLI can quote them in its messages, which are shown and logged without them. */
    private tlsPaths(h: HostContext): string[] {
        const c = h.client.connection;
        return [c.tlsCa, c.tlsCert, c.tlsKey].filter((x): x is string => typeof x === 'string' && !!x);
    }

    /**
     * The CLI's words and the host's connection as docker's global flags: always, the default socket included, so a docker
     * context or `DOCKER_HOST` of the server can never pick another engine (`docker-compose` gets `DOCKER_HOST`).
     */
    private composeInvocation(h: HostContext, args: string[], extraEnv: Record<string, string> = {}): { argv: string[]; env: NodeJS.ProcessEnv } {
        const words = this.composeWords();
        const c = h.client.connection;
        const target = c.tcp ?? `unix://${c.unixPath}`;
        if (isLegacyCompose(words)) {
            // docker-compose has no global connection flags: DOCKER_HOST cannot carry separate TLS files
            if (c.tls) throw new DockerError(400, 'compose on a TLS host needs "docker compose"');
            return { argv: [...words, ...args], env: this.composeEnv({ DOCKER_HOST: target, ...extraEnv }) };
        }
        const flags = ['--host', target];
        if (c.tls) {
            flags.push(c.tlsVerify ? '--tlsverify' : '--tls');
            if (c.tlsCa) flags.push('--tlscacert', c.tlsCa);
            if (c.tlsCert) flags.push('--tlscert', c.tlsCert);
            if (c.tlsKey) flags.push('--tlskey', c.tlsKey);
        }
        // the global flags come right after the program (`docker --host x compose ...`)
        return { argv: [words[0], ...flags, ...words.slice(1), ...args], env: this.composeEnv(extraEnv) };
    }

    private assertStackName(name: string): void {
        if (typeof name !== 'string' || !STACK_NAME.test(name)) throw new DockerError(400, 'invalid stack name');
    }

    /**
     * Reserves `<host>/<stack>` for a whole change (up, down, write, delete): 409 while another change holds it or an `up`
     * of the stack still runs. Returns the release, which the caller runs in a `finally`.
     */
    private reserveStack(h: HostContext, name: string): () => void {
        const key = `${h.name}/${name}`;
        if (this.stackReservations.has(key) || this.operationRecords.some((r) => r.key === key && r.op.state === 'running')) throw new DockerError(409, `stack ${name} is already being updated`);
        this.stackReservations.add(key);
        return () => void this.stackReservations.delete(key);
    }

    private async reserving<T>(h: HostContext, name: string, run: () => Promise<T>): Promise<T> {
        const release = this.reserveStack(h, name);
        try {
            return await run();
        } finally {
            release();
        }
    }

    /** The containers of a stack as the engine lists them, hidden ones included (they decide what may be changed). */
    private async stackContainersUnfiltered(h: HostContext, name: string): Promise<any[]> {
        return (await this.allRawContainers(h)).filter((c) => (c.Labels ?? {})[COMPOSE_PROJECT] === name);
    }

    /** 409 when a container of the stack is protected or hidden: compose would change it. */
    private assertStackChangeable(name: string, raw: any[], host?: string): void {
        const protectedOne = raw.map((c) => this.map(c)).find((c) => c.protected);
        if (protectedOne) throw new DockerError(409, `container ${protectedOne.name} is protected`);
        if (raw.some((c) => this.isHidden(containerName(c), c.Labels ?? {}))) throw new DockerError(409, `stack ${name} has containers this plugin may not change`);
        const busy = host === undefined ? undefined : raw.find((c) => this.isLocked(host, { id: String(c.Id), name: containerName(c) }));
        if (busy) throw new DockerError(409, `container ${containerName(busy)} is being updated`);
    }

    private labelFilesOf(raw: any[]): string[] {
        return ((raw.map((c) => (c.Labels ?? {})[COMPOSE_CONFIG_FILES]).find(Boolean) as string | undefined) ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    }

    /** Runs compose `up` of a stack in the background (kind `stack-up`); 202 with the operation. */
    async upStack(hostName: string | undefined, name: string, body: { pull?: unknown; file?: unknown } = {}, caller: DockerCaller = {}): Promise<DockerOperation> {
        const event = 'docker.stack.up';
        await this.refusing(caller, hostName, event, { kind: 'stack', name }, `deploy stack ${name}`, { stack: name }, () => this.assertWritable());
        this.assertStackName(name);
        if (body.pull !== undefined && typeof body.pull !== 'boolean') throw new DockerError(400, 'pull must be true or false');
        if (body.file !== undefined && typeof body.file !== 'string') throw new DockerError(400, 'file must be a path');
        const bodyFile = body.file as string | undefined;
        const h = this.host(hostName);
        return this.reserving(h, name, async () => {
            this.assertComposeHost(h.name);
            await this.assertCompose(h.name);
            this.composeInvocation(h, []); // a host the CLI cannot reach (docker-compose on a TLS host) is 400 before anything runs
            const raw = await this.stackContainersUnfiltered(h, name);
            await this.refusing(caller, h.name, event, { kind: 'stack', name }, `deploy stack ${name}`, { stack: name }, () => this.assertStackChangeable(name, raw, h.name));
            const found = this.composeFileOf(h, name, this.labelFilesOf(raw));
            let file = found?.path ?? null;
            let real = found?.real ?? null;
            if (!file && bodyFile !== undefined) {
                // `file` is only for a stack that has no file by the rule, and it must pass the same checks
                real = checkStackComposeFile(bodyFile, this.composeRoots());
                if (real && this.forbiddenFolder(dirname(bodyFile))) real = null;
                if (!real) throw new DockerError(400, 'file must be a compose file under composeRoots');
                file = bodyFile;
            }
            if (!file || !real) throw new DockerError(400, `stack ${name} has no compose file under composeRoots`);
            let checked = '';
            try {
                checked = await this.checkComposeRules(h, name, real, dirname(real));
            } catch (err) {
                await this.refusing(caller, h.name, event, { kind: 'stack', name }, `deploy stack ${name}`, { stack: name }, () => {
                    throw err;
                });
            }
            const key = `${h.name}/${name}`;
            const limitMs = this.options.composeTimeoutMs ?? Math.min(3600, Math.max(10, Number(this.settings.composeTimeoutSeconds) || 900)) * 1000;
            const seconds = limitMs / 1000;
            // `up` runs exactly the configuration that was checked: from a private temporary file outside the stack folder, with the
            // stack folder as project directory and no .env (a container could rewrite the compose file, .env or included files meanwhile)
            const privateDir = this.makePrivateDir();
            const cleanPrivate = (): void => rmSync(privateDir, { recursive: true, force: true });
            const runFile = real;
            let invocation: { argv: string[]; env: NodeJS.ProcessEnv };
            let secrets: string[] = [];
            try {
                const privateFile = join(privateDir, 'compose.json');
                writeFileSync(privateFile, checked, { flag: 'wx', mode: 0o600 });
                chmodSync(privateFile, 0o600);
                // the registry logins go to compose as a docker config folder inside the private folder (removed with it): the pulls and builds of `up` use them
                const dockerConfig = this.writeDockerConfig(privateDir);
                secrets = dockerConfig?.secrets ?? [];
                invocation = this.composeInvocation(
                    h,
                    [
                        `--project-name=${name}`,
                        `--file=${privateFile}`,
                        `--project-directory=${dirname(runFile)}`,
                        '--env-file=/dev/null',
                        'up',
                        '-d',
                        '--remove-orphans',
                        ...(body.pull === true ? ['--pull', 'always'] : []),
                    ],
                    dockerConfig ? { DOCKER_CONFIG: dockerConfig.folder } : {},
                );
            } catch (err) {
                cleanPrivate();
                throw err;
            }
            try {
                return await this.startOperation(
                    'stack-up',
                    `Deploy stack ${name}`,
                    h.name,
                    caller,
                    (update) =>
                        this.audited(caller, h.name, event, { kind: 'stack', name }, `deploy stack ${name}`, { stack: name, file: file!, pull: body.pull === true }, async () => {
                            const res = await runCompose({
                                argv: invocation.argv,
                                cwd: dirname(runFile),
                                env: invocation.env,
                                timeoutMs: limitMs,
                                registry: this.composeProcesses,
                                redact: this.tlsPaths(h),
                                secrets,
                                onLines: (lines) => update({ log: lines, ...(lines.length ? { message: lines[lines.length - 1] } : {}) }),
                            });
                            update({ log: res.lines });
                            this.composeOutcome(res, `compose did not finish in ${seconds} s`);
                            return res.lines.at(-1);
                        }).finally(cleanPrivate),
                    key,
                );
            } catch (err) {
                cleanPrivate();
                throw err;
            }
        });
    }

    /** Runs `config --format json` (and the `extra` flags) for a compose file and parses it; the refusals are the CLI's first line (400) or a missing CLI (409). */
    private async composeConfig(h: HostContext, name: string, file: string, folder: string, options: { globals?: string[]; flags?: string[] } = {}): Promise<{ text: string; config: any }> {
        const { argv, env } = this.composeInvocation(h, [`--project-name=${name}`, `--file=${file}`, ...(options.globals ?? []), 'config', '--format', 'json', ...(options.flags ?? [])]);
        const res = await this.withComposeSlot(() => runCompose({ argv, cwd: folder, env, timeoutMs: COMPOSE_CONFIG_SECONDS * 1000, registry: this.composeProcesses, redact: this.tlsPaths(h) }));
        if (res.spawnError) throw new DockerError(409, COMPOSE_NOT_FOUND);
        if (res.timedOut) throw new DockerError(504, `compose config did not finish in ${COMPOSE_CONFIG_SECONDS} s`);
        if (res.exitCode !== 0) throw new DockerError(400, firstLine(res.text.trim() || `compose exited with code ${res.exitCode}`));
        try {
            return { text: res.stdout, config: JSON.parse(res.stdout) };
        } catch {
            throw new DockerError(400, 'compose config did not answer JSON');
        }
    }

    /**
     * Checks a compose file before it is written or deployed, and returns the configuration `up` runs. One resolution, checked and
     * run: `config --no-env-resolution` once, the paths in it checked (`env_file`, `label_file`, `build.dockerfile`), what `up`
     * would read again inlined (each `label_file` merged into `labels`, the Dockerfile into `build.dockerfile_inline`), that written
     * to a private file and resolved again (`--project-directory`, `--env-file=/dev/null`: it reads only the env files that were
     * checked), and every key check run on that output (allow-lists, `allowPrivileged`, `container:` modes, bind sources, volumes,
     * names, `volumes_from`, `build`, logging, annotations, external networks). Throws the refusal.
     */
    private async checkComposeRules(h: HostContext, name: string, file: string, folder: string): Promise<string> {
        const status = await this.composeStatus(h.name);
        if (composeTooOld(status.version)) throw new DockerError(409, `compose ${String(status.version).replace(/^v/i, '')} is too old (2.24 or newer)`);
        const ownFolder = this.forbiddenFolder(folder) ? undefined : this.stackOwnFolder(name, folder);
        const raw = (await this.composeConfig(h, name, file, folder, { flags: ['--no-env-resolution'] })).config;
        this.checkRawPaths(raw, ownFolder, folder);
        const privateDir = this.makePrivateDir();
        let text: string;
        let config: any;
        try {
            const inlined = this.inlineFiles(raw, ownFolder, folder, privateDir);
            const resolvable = join(privateDir, 'stack.json');
            writeFileSync(resolvable, JSON.stringify(inlined), { flag: 'wx', mode: 0o600 });
            ({ text, config } = await this.composeConfig(h, name, resolvable, folder, { globals: [`--project-directory=${folder}`, '--env-file=/dev/null'] }));
        } finally {
            rmSync(privateDir, { recursive: true, force: true });
        }
        const allowPrivileged = this.settings.allowPrivileged === true;
        const bindMounts = this.bindMounts();
        // the stack's own folder is a bind source only when the file's real folder is exactly <root>/<name> and the host is local
        const bindFolder = h.name === LOCAL_HOST ? ownFolder : undefined;
        const localDisk = h.name === LOCAL_HOST;
        const all = await this.allRawContainers(h);
        const visible = this.visible(all);
        const volumeNames: Record<string, any> = config?.volumes && typeof config.volumes === 'object' ? config.volumes : {};
        let engineNetworks: any[] | undefined;
        const hostNetworkIds = async (): Promise<Set<string>> => {
            engineNetworks ??= (await h.client.json<any[]>('GET', '/networks')) ?? [];
            return new Set(engineNetworks.filter((n) => n.Driver === 'host' || n.Name === 'host').flatMap((n) => [String(n.Name), String(n.Id)]));
        };
        const networkNames: Record<string, any> = config?.networks && typeof config.networks === 'object' ? config.networks : {};
        checkTopLevelKeys(config, allowPrivileged);
        const binds: Array<{ service: string; source: string; readOnly: boolean }> = [];
        for (const [service, def] of Object.entries((config?.services ?? {}) as Record<string, any>)) {
            const at = `service ${service}: `;
            const refuse = (field: string): never => {
                throw new DockerError(400, `${at}${field} needs the allowPrivileged setting`);
            };
            checkServiceKeys(service, def, allowPrivileged);
            checkBuildKeys(service, def.build);
            if (!allowPrivileged) {
                for (const field of ['network_mode', 'pid', 'ipc']) if (def[field] === 'host') refuse(field);
                // a network named host (or the host network's id) is the host network
                const used = Array.isArray(def.networks) ? def.networks : def.networks && typeof def.networks === 'object' ? Object.keys(def.networks) : [];
                if (used.length) {
                    const hostIds = await hostNetworkIds();
                    for (const key of used) {
                        const actual = String(networkNames[key]?.name ?? (key === 'host' ? 'host' : `${name}_${key}`));
                        if (actual === 'host' || hostIds.has(actual)) refuse('network_mode');
                    }
                }
            }
            for (const field of ['network_mode', 'pid', 'ipc']) {
                const ref = containerModeRef(typeof def[field] === 'string' ? def[field] : undefined);
                if (ref !== undefined) await this.checkContainerMode(h, field, ref, at);
            }
            for (const m of Array.isArray(def.volumes) ? def.volumes : []) {
                if (m?.type === 'bind') {
                    const source = String(m.source ?? '');
                    const verdict = localDisk ? composeSourceVerdict(source, bindMounts, bindFolder) : bindAllowed(source, bindMounts) ? 'ok' : 'outside';
                    if (verdict === 'folder') throw new DockerError(400, `${at}bind mount ${source} would expose the stack folder`);
                    if (verdict !== 'ok') throw new DockerError(400, `${at}bind mount ${source} is outside the allowed folders`);
                    binds.push({ service, source, readOnly: m.read_only === true });
                } else if (m?.type === 'volume' && m.source) {
                    const actual = String(volumeNames[m.source]?.name ?? `${name}_${m.source}`);
                    this.checkVolumeUse(all, actual, m.read_only === true);
                }
            }
            this.checkComposeBuild(at, def.build, ownFolder);
            const replicas = Math.min(100, Math.max(1, Math.floor(Number(def.scale ?? def.deploy?.replicas ?? 1)) || 1));
            const labels: Record<string, string> = def.labels && typeof def.labels === 'object' && !Array.isArray(def.labels) ? def.labels : {};
            const containerNames = typeof def.container_name === 'string' && def.container_name ? [def.container_name] : Array.from({ length: replicas }, (_, n) => `${name}-${service}-${n + 1}`);
            for (const containerNameOf of containerNames) {
                if (this.isHidden(containerNameOf, labels) || this.isProtected(containerNameOf, labels)) throw new DockerError(409, `${at}container ${containerNameOf} would be hidden or protected`);
            }
            for (const entry of Array.isArray(def.volumes_from) ? def.volumes_from : []) {
                const ref = containerModeRef(typeof entry === 'string' ? entry : undefined);
                if (ref === undefined) continue;
                const shown = ref.split(':')[0];
                const target = this.map(this.resolveIn(visible, shown));
                this.assertNotProtected(target);
                if (allowPrivileged) continue;
                const inspect = await h.client.json<any>('GET', `/containers/${target.id}/json`);
                if (hasGatedPowers(inspect) || hasBindOutside(inspect, [...bindMounts, ...(bindFolder ? [bindFolder] : [])])) throw new DockerError(400, `${at}volumes_from ${shown} needs the allowPrivileged setting`);
            }
        }
        // no bind of the stack lies inside the source of another read-write bind of it (a container could swap that folder)
        for (const inner of binds) {
            const real = (source: string) => (localDisk ? realOrText(source) : source);
            const outer = binds.find((o) => !o.readOnly && real(o.source) !== real(inner.source) && isUnder(real(inner.source), real(o.source)));
            if (outer) throw new DockerError(400, `service ${inner.service}: bind mount ${inner.source} lies inside the read-write bind ${outer.source}`);
        }
        // files read at up time (build contexts, secret and config files) must not lie inside a read-write bind of the stack either
        const insideBind = (path: string): string | undefined => {
            const here = localDisk ? realOrText(path) : path;
            return binds.find((o) => !o.readOnly && (localDisk ? realOrText(o.source) : o.source) !== here && isUnder(here, localDisk ? realOrText(o.source) : o.source))?.source;
        };
        for (const [service, def] of Object.entries((config?.services ?? {}) as Record<string, any>)) {
            const build = def?.build;
            if (!build || typeof build !== 'object') continue;
            const extra = build.additional_contexts;
            const extras = Array.isArray(extra) ? extra.map((x: unknown) => String(x).split('=').slice(1).join('=')) : extra && typeof extra === 'object' ? Object.values(extra) : [];
            for (const path of [build.context, ...extras]) {
                if (typeof path !== 'string' || !path.startsWith('/')) continue;
                const outer = insideBind(path);
                if (outer) throw new DockerError(400, `service ${service}: build context ${path} lies inside the read-write bind ${outer}`);
            }
        }
        for (const [kind, entries] of [['secret', config?.secrets], ['config', config?.configs]] as const) {
            for (const [entry, def] of Object.entries((entries && typeof entries === 'object' ? entries : {}) as Record<string, any>)) {
                const path = typeof def?.file === 'string' ? def.file : undefined;
                const outer = path ? insideBind(path) : undefined;
                if (path && outer) throw new DockerError(400, `${kind} ${entry}: file ${path} lies inside the read-write bind ${outer}`);
            }
        }
        // an external network of another driver than bridge or overlay (macvlan, ipvlan, plugins) reaches the physical network
        if (!allowPrivileged) {
            for (const [key, def] of Object.entries(networkNames)) {
                if (def?.external !== true) continue;
                const external = String(def.name ?? key);
                const driver = await this.networkDriver(h, external);
                if (driver !== undefined) this.refuseNetworkDriver(external, driver);
            }
        }
        checkVolumeEntries(config?.volumes, allowPrivileged);
        checkNetworkEntries(config?.networks, allowPrivileged);
        // secrets and configs with a file are bind mounts of the server's disk
        for (const [kind, entries] of [['secret', config?.secrets], ['config', config?.configs]] as const) {
            for (const [entry, def] of Object.entries((entries && typeof entries === 'object' ? entries : {}) as Record<string, any>)) {
                const secretFile = typeof def?.file === 'string' ? def.file : undefined;
                const ok = secretFile === undefined || (localDisk ? composeSourceAllowed(secretFile, bindMounts, bindFolder) : bindAllowed(secretFile, bindMounts));
                if (!ok) throw new DockerError(400, `${kind} ${entry}: file ${secretFile} is outside the allowed folders`);
            }
        }
        return text;
    }

    /** The files `up` would read on the server (`env_file`, `label_file`, `build.dockerfile`): each must resolve under the stack's own folder. */
    private checkRawPaths(raw: any, ownFolder: string | undefined, folder: string): void {
        for (const [service, def] of Object.entries((raw?.services ?? {}) as Record<string, any>)) {
            const check = (key: string, path: unknown, optional = false): void => {
                if (typeof path !== 'string' || !path) return;
                let real: string | undefined;
                try {
                    real = realpathSync(path);
                } catch {
                    if (optional) return;
                }
                if (real === undefined || ownFolder === undefined || !isUnder(real, ownFolder)) throw new DockerError(400, `service ${service}: ${key} ${path} is outside the stack folder`);
            };
            for (const key of ['env_file', 'label_file'] as const) {
                const list = def?.[key];
                for (const entry of Array.isArray(list) ? list : list === undefined || list === null ? [] : [list]) {
                    if (typeof entry === 'string') check(key, entry);
                    else if (entry && typeof entry === 'object') check(key, entry.path, entry.required === false);
                }
            }
            // the context first (a Dockerfile outside the stack is then reported as the context)
            this.checkComposeBuild(`service ${service}: `, def?.build, ownFolder);
            const dockerfile = dockerfilePathOf(def?.build, folder);
            if (dockerfile !== undefined) check('build.dockerfile', dockerfile);
        }
    }

    /**
     * What `up` would read again, put into the configuration that is resolved and run: each `label_file` merged into `labels` (the
     * explicit labels win) and removed, the Dockerfile (real path, 1 MB at most) into `build.dockerfile_inline` with `dockerfile` removed.
     */
    private inlineFiles(raw: any, ownFolder: string | undefined, folder: string, privateDir: string): any {
        const config = JSON.parse(JSON.stringify(raw ?? {}));
        for (const [service, def] of Object.entries((config.services ?? {}) as Record<string, any>)) {
            // env files are read the same safe way and copied into the private folder: the second config reads nothing from the stack folder
            if (def?.env_file !== undefined && def.env_file !== null) {
                const copies: any[] = [];
                let n = 0;
                for (const entry of Array.isArray(def.env_file) ? def.env_file : [def.env_file]) {
                    const path = typeof entry === 'string' ? entry : entry?.path;
                    if (typeof path !== 'string') continue;
                    const content = readSafe(path, 'env_file', service, entry?.required === false, ownFolder);
                    if (content === undefined) continue;
                    const copy = join(privateDir, `env-${service.replace(/[^A-Za-z0-9_.-]/g, '_')}-${n++}`);
                    writeFileSync(copy, content, { flag: 'wx', mode: 0o600 });
                    copies.push(typeof entry === 'string' ? { path: copy } : { ...entry, path: copy });
                }
                if (copies.length) def.env_file = copies;
                else delete def.env_file;
            }
            const list = def?.label_file;
            if (list !== undefined) {
                const labels: Record<string, string> = {};
                for (const entry of Array.isArray(list) ? list : [list]) {
                    const path = typeof entry === 'string' ? entry : entry?.path;
                    if (typeof path !== 'string') continue;
                    const content = readSafe(path, 'label_file', service, entry?.required === false, ownFolder);
                    for (const line of content === undefined ? [] : content.split(/\r?\n/)) {
                        const m = /^\s*([^#=\s][^=]*?)\s*=\s*(.*)$/.exec(line);
                        if (m) labels[m[1]] = literal(m[2]);
                    }
                }
                const explicit = def.labels && typeof def.labels === 'object' && !Array.isArray(def.labels) ? def.labels : {};
                def.labels = { ...labels, ...explicit };
                delete def.label_file;
            }
            const build = def?.build;
            if (build && typeof build === 'object') {
                if (build.dockerfile_inline === undefined) {
                    const path = dockerfilePathOf(build, folder);
                    if (path !== undefined) build.dockerfile_inline = literal(readSafe(path, 'build.dockerfile', service, false, ownFolder) ?? '');
                }
                delete build.dockerfile;
            }
        }
        return config;
    }

    /** The real folder of the stack when it is exactly `<root>/<name>` (a root's real path), else undefined. */
    private stackOwnFolder(name: string, folder: string): string | undefined {
        let real: string;
        try {
            real = realpathSync(folder);
        } catch {
            return undefined;
        }
        return this.composeRoots().some((r) => {
            try {
                return join(realpathSync(r), name) === real;
            } catch {
                return false;
            }
        })
            ? real
            : undefined;
    }

    /** Compose `build`: the context and `additional_contexts` under the stack's own folder (the allowed keys are `checkBuildKeys`). */
    private checkComposeBuild(at: string, build: any, ownFolder: string | undefined): void {
        if (build === undefined || build === null) return;
        const def = typeof build === 'string' ? { context: build } : build;
        const inside = (path: unknown): boolean => {
            if (typeof path !== 'string' || ownFolder === undefined) return false;
            const real = (() => {
                try {
                    return realpathSync(path);
                } catch {
                    return null;
                }
            })();
            return real !== null && isUnder(real, ownFolder);
        };
        const contexts: unknown[] = [def.context ?? ownFolder];
        const extra = def.additional_contexts;
        const extras = Array.isArray(extra) ? extra.map((x: unknown) => String(x).split('=').slice(1).join('=')) : extra && typeof extra === 'object' ? Object.values(extra) : [];
        for (const path of [...contexts, ...extras.filter((x) => !(typeof x === 'string' && (x.startsWith('service:') || x.startsWith('docker-image://'))))]) {
            if (!inside(path)) throw new DockerError(400, `${at}build context ${String(path)} is outside the stack folder`);
        }
    }

    /** Throws when a compose run failed: not started, over its time, or an exit code other than 0. */
    private composeOutcome(res: ComposeRunResult, timeoutText: string): void {
        if (res.spawnError) throw new Error(COMPOSE_NOT_FOUND);
        if (res.timedOut) throw new Error(timeoutText);
        if (res.exitCode !== 0) throw new Error(`compose exited with code ${res.exitCode}`);
    }

    /** Writes the compose file of a stack (the existing one, or `<first usable root>/<name>/compose.yaml`) after `config --quiet` accepted it. */
    async writeStackCompose(hostName: string | undefined, name: string, body: { content?: unknown } = {}, caller: DockerCaller = {}) {
        const event = 'docker.stack.compose.write';
        await this.refusing(caller, hostName, event, { kind: 'stack', name }, `write the compose file of stack ${name}`, { stack: name }, () => this.assertWritable());
        this.assertStackName(name);
        const content = body?.content;
        if (typeof content !== 'string' || !content.trim()) throw new DockerError(400, 'content must be the compose file as text');
        if (Buffer.byteLength(content, 'utf8') > COMPOSE_FILE_CAP) throw new DockerError(400, 'the compose file is too large (256 KB at most)');
        const h = this.host(hostName);
        this.assertComposeHost(h.name);
        await this.assertCompose(h.name);
        return this.reserving(h, name, async () => {
            const roots = this.composeRoots();
            // refused like `up`: a protected container, or hidden ones, of the stack (a write would change what the next `up` does to them)
            const unfiltered = await this.stackContainersUnfiltered(h, name);
            await this.refusing(caller, h.name, event, { kind: 'stack', name }, `write the compose file of stack ${name}`, { stack: name }, () => this.assertStackChangeable(name, unfiltered, h.name));
            const visible = (await this.rawContainers(h)).map((c) => this.map(c)).filter((c) => c.stack === name);
            const labelFiles = (visible.find((c) => c.labels[COMPOSE_CONFIG_FILES])?.labels[COMPOSE_CONFIG_FILES] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
            const existing = this.composeFileOf(h, name, labelFiles);
            // a new stack goes under the first root that exists
            const root = existing ? undefined : roots.find((r) => statSync(r, { throwIfNoEntry: false })?.isDirectory());
            if (!existing && !root) throw new DockerError(409, COMPOSE_NO_ROOTS);
            const target = existing ? existing.path : join(root!, name, 'compose.yaml');
            const shown = target;
            const folder = dirname(target);
            await this.audited(caller, h.name, event, { kind: 'stack', name }, `write the compose file of stack ${name}`, { stack: name, file: shown }, async () => {
                let created = false;
                let temp: string | undefined;
                const cleanup = () => {
                    if (temp) {
                        try {
                            unlinkSync(temp);
                        } catch {
                            // already gone
                        }
                    }
                    // a folder this call made goes again when anything after it failed
                    if (created) {
                        try {
                            rmdirSync(folder);
                        } catch {
                            // not empty
                        }
                    }
                };
                try {
                    if (!existing) {
                        try {
                            mkdirSync(folder);
                            created = true;
                        } catch (err) {
                            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw new DockerError(500, `cannot create the folder of stack ${name}`);
                        }
                    }
                    // the folder and the target are never links, and the folder's real path is under a root
                    if (!isPlainFolderUnderRoot(folder, roots) || this.forbiddenFolder(folder)) throw new DockerError(400, 'the folder of the compose file is not a plain folder under composeRoots');
                    let mode = 0o644;
                    try {
                        const stat = lstatSync(target);
                        if (stat.isSymbolicLink()) throw new DockerError(400, 'the compose file is a symbolic link');
                        mode = stat.mode & 0o777; // a replaced file keeps its permissions
                    } catch (err) {
                        if (err instanceof DockerError) throw err;
                    }
                    // the CLI is given the real path of the folder it works in
                    const realFolder = realpathSync(folder);
                    temp = join(realFolder, `.qd-${name}-${this.newId().replace(/[^a-z0-9]/gi, '').slice(0, 12)}.yaml`);
                    writeFileSync(temp, content, { flag: 'wx', mode });
                    chmodSync(temp, mode);
                    const { argv, env } = this.composeInvocation(h, [`--project-name=${name}`, `--file=${temp}`, 'config', '--quiet']);
                    const res = await this.withComposeSlot(() => runCompose({ argv, cwd: realFolder, env, timeoutMs: COMPOSE_CONFIG_SECONDS * 1000, registry: this.composeProcesses, redact: this.tlsPaths(h) }));
                    if (res.spawnError) throw new DockerError(409, COMPOSE_NOT_FOUND);
                    if (res.timedOut) throw new DockerError(504, `compose config did not finish in ${COMPOSE_CONFIG_SECONDS} s`);
                    if (res.exitCode !== 0) {
                        // the caller sees compose's message; the audit log only the exit code (the message can quote values)
                        const tempPaths = Array.from(new Set([temp, join(folder, basename(temp)), join(realFolder, basename(temp))]));
                        const shownText = tempPaths.reduce((t, x) => t.split(x).join('compose.yaml'), res.text.trim());
                        throw Object.assign(new DockerError(400, firstLine(shownText || `compose exited with code ${res.exitCode}`)), { auditText: `compose exited with code ${res.exitCode}` });
                    }
                    await this.checkComposeRules(h, name, temp, realFolder);
                    renameSync(temp, join(realFolder, basename(target)));
                    temp = undefined;
                } catch (err) {
                    cleanup();
                    throw err;
                }
            });
            const result = await this.stack(hostName, name);
            return { stack: result.stack, composeFile: result.composeFile ?? { path: shown, content } };
        });
    }

    /** Removes the compose file (not the folder) of a stack that has no containers. */
    async deleteStackCompose(hostName: string | undefined, name: string, caller: DockerCaller = {}): Promise<{ ok: true }> {
        const event = 'docker.stack.compose.remove';
        await this.refusing(caller, hostName, event, { kind: 'stack', name }, `remove the compose file of stack ${name}`, { stack: name }, () => this.assertWritable());
        this.assertStackName(name);
        const h = this.host(hostName);
        this.assertComposeHost(h.name);
        await this.assertCompose(h.name);
        return this.reserving(h, name, async () => {
            const raw = await this.stackContainersUnfiltered(h, name);
            await this.refusing(caller, h.name, event, { kind: 'stack', name }, `remove the compose file of stack ${name}`, { stack: name }, () => this.assertStackChangeable(name, raw, h.name));
            if (raw.length) throw new DockerError(409, `stack ${name} still has containers`);
            const file = this.rootComposeFile(name, this.composeRoots());
            if (!file) throw new DockerError(404, `stack ${name} has no compose file under composeRoots`);
            await this.audited(caller, h.name, event, { kind: 'stack', name }, `remove the compose file of stack ${name}`, { stack: name, file: file.path }, async () => {
                unlinkSync(file.path);
            });
            return { ok: true };
        });
    }

    async stackAction(
        hostName: string | undefined,
        name: string,
        action: 'start' | 'stop' | 'restart',
        caller: DockerCaller = {},
    ): Promise<{ ok: boolean; results: Array<{ container: string; ok: boolean; error?: string }> }> {
        await this.refusing(caller, hostName, `docker.stack.${action}`, { kind: 'stack', name: name }, `${action} stack ${name}`, { stack: name }, () => this.assertWritable());
        const h = this.host(hostName);
        const containers = await this.stackContainers(h, name);
        return this.audited(
            caller,
            h.name,
            `docker.stack.${action}`,
            { kind: 'stack', name },
            `${action} stack ${name}`,
            { stack: name, containers: containers.length },
            async () => {
                const results = await Promise.all(
                    containers.map(async (c) => {
                        if (c.protected) return { container: c.name, ok: false, error: `container ${c.name} is protected` };
                        if (this.isLocked(h.name, c)) return { container: c.name, ok: false, error: `container ${c.name} is being updated` };
                        try {
                            await this.runAction(h, c.id, action);
                            return { container: c.name, ok: true };
                        } catch (err) {
                            return { container: c.name, ok: false, error: message(err) };
                        }
                    }),
                );
                return { ok: results.every((r) => r.ok), results };
            },
            (r) => ({ failed: r.results.filter((x) => !x.ok).length }),
        );
    }

    async stackPull(hostName: string | undefined, name: string, caller: DockerCaller = {}): Promise<DockerOperation> {
        await this.refusing(caller, hostName, 'docker.stack.pull', { kind: 'stack', name }, `pull the images of stack ${name}`, { stack: name }, () => this.assertWritable());
        const h = this.host(hostName);
        return this.stackContainers(h, name).then((containers) => {
            const images = Array.from(new Set(containers.map((c) => c.image))).filter((i) => i && !/^(sha256:)?[0-9a-f]{12,64}$/.test(i)).sort();
            return this.startOperation('stack-pull', `Pull stack ${name}`, h.name, caller, (update) =>
                this.audited(
                    caller,
                    h.name,
                    'docker.stack.pull',
                    { kind: 'stack', name },
                    `pull the images of stack ${name}`,
                    { stack: name, images },
                    async () => {
                        update({ progress: { current: 0, total: images.length } });
                        for (let i = 0; i < images.length; i++) {
                            update({ message: `pulling ${images[i]} (${i + 1}/${images.length})` });
                            await this.pullInto(h, images[i], () => undefined);
                            update({ progress: { current: i + 1, total: images.length } });
                        }
                        return images.length ? `pulled ${images.length} image(s)` : 'no image to pull';
                    },
                ),
            );
        });
    }

    async stackDown(hostName: string | undefined, name: string, caller: DockerCaller = {}, options: { volumes?: unknown } = {}): Promise<{ ok: boolean; removedContainers: string[]; removedNetworks: string[]; errors: string[] }> {
        await this.refusing(caller, hostName, 'docker.stack.down', { kind: 'stack', name: name }, `take down stack ${name}`, { stack: name }, () => this.assertWritable());
        if (options.volumes !== undefined && typeof options.volumes !== 'boolean') throw new DockerError(400, 'volumes must be true or false');
        const h = this.host(hostName);
        // a stack with a compose file goes down through the compose CLI (and `volumes` removes its volumes)
        if (this.composeRootsFor(h).length) {
            const visible = (await this.rawContainers(h)).map((c) => this.map(c)).filter((c) => c.stack === name);
            const labelFiles = (visible.find((c) => c.labels[COMPOSE_CONFIG_FILES])?.labels[COMPOSE_CONFIG_FILES] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
            const file = this.composeFileOf(h, name, labelFiles);
            if (file) return this.composeDown(h, name, file, options.volumes === true, caller);
        }
        // the Engine API way has no volumes to remove
        if (options.volumes === true) throw new DockerError(400, 'volumes needs a compose file');
        const containers = await this.stackContainers(h, name);
        const blocked = containers.find((c) => c.protected);
        await this.refusing(caller, h.name, 'docker.stack.down', { kind: 'stack', name }, `take down stack ${name}`, { stack: name }, () => {
            if (blocked) throw new DockerError(409, `container ${blocked.name} is protected`);
            const busy = containers.find((c) => this.isLocked(h.name, c));
            if (busy) throw new DockerError(409, `container ${busy.name} is being updated`);
        });
        // Hidden containers are not removed and cannot be told about: with some, the stack's networks stay too
        const hasHidden = (await this.allRawContainers(h)).some((c) => (c.Labels ?? {})[COMPOSE_PROJECT] === name && this.isHidden(containerName(c), c.Labels ?? {}));
        return this.audited(
            caller,
            h.name,
            'docker.stack.down',
            { kind: 'stack', name },
            `take down stack ${name}`,
            { stack: name, containers: containers.length },
            async () => {
                const removedContainers: string[] = [];
                const removedNetworks: string[] = [];
                const errors: string[] = [];
                for (const c of containers) {
                    try {
                        if (c.state === 'running' || c.state === 'paused' || c.state === 'restarting') {
                            if (c.state === 'paused') await this.runAction(h, c.id, 'unpause');
                            await this.runAction(h, c.id, 'stop');
                        }
                        await h.client.request('DELETE', `/containers/${c.id}`, { query: { force: 0, v: 0 } });
                        removedContainers.push(c.name);
                    } catch (err) {
                        errors.push(`container ${c.name}: ${message(err)}`);
                    }
                }
                const networks = hasHidden ? [] : ((await h.client.json<any[]>('GET', '/networks', { query: { filters: JSON.stringify({ label: [`${COMPOSE_PROJECT}=${name}`] }) } })) ?? []);
                for (const n of sortBy(networks.filter((x) => !BUILTIN_NETWORKS.has(x.Name)), (x) => String(x.Name))) {
                    try {
                        await h.client.request('DELETE', `/networks/${n.Id}`);
                        removedNetworks.push(String(n.Name));
                    } catch (err) {
                        errors.push(`network ${n.Name}: ${message(err)}`);
                    }
                }
                return { ok: errors.length === 0, removedContainers, removedNetworks, errors };
            },
            (r) => ({ removedContainers: r.removedContainers.length, removedNetworks: r.removedNetworks.length, errors: r.errors.length }),
        );
    }

    /** `compose down` of a stack with a file; the answer lists what the engine no longer has (containers and networks of the project, before and after). */
    private async composeDown(h: HostContext, name: string, file: FoundComposeFile, volumes: boolean, caller: DockerCaller) {
        const event = 'docker.stack.down';
        this.assertStackName(name);
        this.assertComposeHost(h.name);
        await this.assertCompose(h.name);
        return this.reserving(h, name, async () => {
            const raw = await this.stackContainersUnfiltered(h, name);
            await this.refusing(caller, h.name, event, { kind: 'stack', name }, `take down stack ${name}`, { stack: name }, () => this.assertStackChangeable(name, raw, h.name));
            const { argv, env } = this.composeInvocation(h, [`--project-name=${name}`, `--file=${file.real}`, 'down', ...(volumes ? ['--volumes'] : [])]);
            const lists = async () => ({
                containers: (await this.stackContainersUnfiltered(h, name)).map(containerName),
                networks: ((await h.client.json<any[]>('GET', '/networks', { query: { filters: JSON.stringify({ label: [`${COMPOSE_PROJECT}=${name}`] }) } })) ?? []).map((n) => String(n.Name)).filter((n) => !BUILTIN_NETWORKS.has(n)),
            });
            return this.audited(
                caller,
                h.name,
                event,
                { kind: 'stack', name },
                `take down stack ${name}`,
                { stack: name, containers: raw.length, compose: true, volumes },
                async () => {
                    const before = await lists();
                    const limitMs = this.options.composeDownTimeoutMs ?? COMPOSE_DOWN_SECONDS * 1000;
                    const res = await this.withComposeSlot(() => runCompose({ argv, cwd: dirname(file.real), env, timeoutMs: limitMs, registry: this.composeProcesses, redact: this.tlsPaths(h) }));
                    if (res.spawnError) throw new DockerError(409, COMPOSE_NOT_FOUND);
                    if (res.timedOut) throw new DockerError(504, `compose down did not finish in ${limitMs / 1000} s`);
                    const after = await lists();
                    const errors = res.exitCode === 0 ? [] : [`compose exited with code ${res.exitCode}`];
                    return {
                        ok: errors.length === 0,
                        removedContainers: sortBy(before.containers.filter((c) => !after.containers.includes(c)), (c) => c),
                        removedNetworks: sortBy(before.networks.filter((n) => !after.networks.includes(n)), (n) => n),
                        errors,
                    };
                },
                (r) => ({ removedContainers: r.removedContainers.length, removedNetworks: r.removedNetworks.length, errors: r.errors.length }),
            );
        });
    }

    // ---------------------------------------------------------------------------------------------------------
    // Creating and editing containers (section 13)
    // ---------------------------------------------------------------------------------------------------------

    private imagePath(ref: string): string {
        return `/images/${ref.split('/').map(encodeURIComponent).join('/')}/json`;
    }

    /** The image's `Config` (its defaults), or undefined when the host has no such image. */
    private async imageConfig(h: HostContext, ref: string): Promise<any | undefined> {
        try {
            return (await h.client.json<any>('GET', this.imagePath(ref)))?.Config ?? {};
        } catch (err) {
            if (err instanceof DockerError && err.status === 404) return undefined;
            throw err;
        }
    }

    /** The spec of a container from its inspect answer (image defaults left out). */
    private async specOf(h: HostContext, inspect: any): Promise<ContainerSpec> {
        return specFromInspect(inspect, inspect?.Image ? await this.imageConfig(h, String(inspect.Image)) : undefined);
    }

    /** `GET /admin/containers/:id/spec`: the container's configuration as a spec, secret-like env values masked. */
    async containerSpec(
        hostName: string | undefined,
        ref: string,
    ): Promise<{ host: string; spec: ContainerSpec; stack: string | null; stackEditable?: boolean; editable: boolean; reason?: string; warning?: string }> {
        const h = this.host(hostName);
        const container = this.map(await this.resolve(h, ref));
        const inspect = await h.client.json<any>('GET', `/containers/${container.id}/json`);
        const spec = maskSpec(await this.specOf(h, inspect));
        const belongs = container.stack ? await this.stackOfContainer(h, container.stack) : undefined;
        let reason: string | undefined;
        let warning: string | undefined;
        if (container.protected) reason = `container ${container.name} is protected`;
        else if (belongs?.found) reason = `container ${container.name} belongs to stack ${container.stack}; edit the stack`;
        else if (belongs) warning = unmanagedWarning(container.name, container.stack!);
        return {
            host: h.name,
            spec,
            stack: container.stack,
            ...(belongs ? { stackEditable: belongs.stack.editable } : {}),
            editable: reason === undefined,
            ...(reason ? { reason } : {}),
            ...(warning ? { warning } : {}),
        };
    }

    /** The stack a container belongs to (visible containers) and the compose file the plugin may use for it (null: the stack is not managed). */
    private async stackOfContainer(h: HostContext, name: string): Promise<{ stack: DockerStack; found: FoundComposeFile | null }> {
        const all = await this.allRawContainers(h);
        const list = sortBy(this.visible(all).map((c) => this.map(c)).filter((c) => c.stack === name), (c) => c.name);
        return this.stackWithContainers(h, name, list, this.byProject(all).get(name) ?? [], await this.composeUnavailable(h));
    }

    /** Pulls as asked (`missing`: only when the host does not have it; `never` fails without it). */
    private async ensureImage(h: HostContext, image: string, pull: PullPolicy, update: (patch: Partial<DockerOperation>) => void): Promise<void> {
        const ref = normalizeImageRef(image).ref;
        if (pull !== 'always') {
            const present = (await this.imageConfig(h, ref)) !== undefined;
            if (present) return;
            if (pull === 'never') throw new Error(`image ${ref} is not on host ${h.name}`);
        }
        update({ message: `pulling ${ref}` });
        await this.pullInto(h, ref, (patch) => {
            if (patch.progress) update({ progress: patch.progress });
        });
        update({ progress: null });
    }

    private async connectNetworks(h: HostContext, id: string, networks: ContainerSpec['networks']): Promise<void> {
        for (const n of networks ?? []) await h.client.request('POST', `/networks/${encodeURIComponent(n.name)}/connect`, { body: connectBody(id, n) });
    }

    private pullPolicy(value: unknown): PullPolicy {
        if (value === undefined || value === null) return 'missing';
        if (value === 'missing' || value === 'always' || value === 'never') return value;
        throw new DockerError(400, 'pull must be missing, always or never');
    }

    /** The rules of section 13 that need the host: settings, hidden or protected names, name conflicts, unknown networks. */
    private async checkSpecRules(
        h: HostContext,
        spec: ContainerSpec,
        current: ContainerSpec | undefined,
        otherThan: string | undefined,
        refuse: (check: () => void) => Promise<void>,
    ): Promise<void> {
        const settings = this.settings;
        await refuse(() => {
            checkBindMounts(spec, this.bindMounts(), current);
            checkPrivileged(spec, settings.allowPrivileged === true, current);
        });
        const labels = spec.labels ?? {};
        await refuse(() => {
            if (this.isHidden(spec.name ?? '', labels) || this.isProtected(spec.name ?? '', labels)) throw new DockerError(409, `container ${spec.name ?? spec.image} would be hidden or protected`);
        });
        if (spec.name) {
            const clash = (await this.allRawContainers(h)).find((c) => containerName(c) === spec.name && c.Id !== otherThan);
            if (clash) throw new DockerError(409, `a container named ${spec.name} already exists`);
        }
        await this.checkContainerModes(h, spec, current, refuse);
        await this.checkVolumes(h, spec, current, otherThan, refuse);
        const plan = networkPlan(spec);
        const wanted = [...(spec.networks ?? []).map((n) => n.name), ...(plan.mode && !spec.networks?.length && !['bridge', 'default', 'host', 'none'].includes(plan.mode) && !plan.mode.startsWith('container:') ? [plan.mode] : [])];
        if (wanted.length) {
            const networks = (await h.client.json<any[]>('GET', '/networks')) ?? [];
            const known = new Set(networks.flatMap((n) => [String(n.Name), String(n.Id)]));
            const missing = wanted.find((n) => !known.has(n) && !['bridge', 'host', 'none'].includes(n));
            if (missing) throw new DockerError(404, `no such network: ${missing}`);
            // the host network by its id is the host network
            const hostIds = new Set(networks.filter((n) => n.Driver === 'host' || n.Name === 'host').flatMap((n) => [String(n.Name), String(n.Id)]));
            const had = (n: string) => (current?.networks ?? []).some((x) => x.name === n) || current?.networkMode === n;
            const added = wanted.find((n) => hostIds.has(n) && !had(n));
            if (added && settings.allowPrivileged !== true) {
                await refuse(() => {
                    throw new DockerError(400, 'networkMode needs the allowPrivileged setting');
                });
            }
            // a network of another driver than bridge or overlay (macvlan, ipvlan, plugins) reaches the physical network
            if (settings.allowPrivileged !== true) {
                for (const n of wanted) {
                    if (had(n)) continue;
                    const found = networks.find((x) => String(x.Name) === n || String(x.Id) === n);
                    if (found) await refuse(() => this.refuseNetworkDriver(n, String(found.Driver ?? '')));
                }
            }
        }
    }

    /** The driver of an engine network by name or id (undefined when there is none). */
    private async networkDriver(h: HostContext, ref: string): Promise<string | undefined> {
        const networks = (await h.client.json<any[]>('GET', '/networks')) ?? [];
        const found = networks.find((n) => String(n.Name) === ref || String(n.Id) === ref) ?? networks.find((n) => String(n.Id).startsWith(ref) && ref.length >= 12);
        return found === undefined ? undefined : String(found.Driver ?? '');
    }

    /** 400 `network <name>: driver <driver> needs the allowPrivileged setting` unless the driver is `bridge` or `overlay` (the built-in `none` network is free). */
    private refuseNetworkDriver(name: string, driver: string): void {
        if (name === 'none' || driver === 'bridge' || driver === 'overlay') return;
        throw new DockerError(400, `network ${name}: driver ${driver || 'unknown'} needs the allowPrivileged setting`);
    }

    /** `container:<x>`: resolved like a container reference (404 hidden or unknown, 409 protected); a target that (directly or down its `container:` chain) is privileged or on a host namespace needs `allowPrivileged`. */
    private async checkContainerMode(h: HostContext, field: string, ref: string, prefix = ''): Promise<void> {
        const target = this.map(this.resolveIn(await this.rawContainers(h), ref));
        this.assertNotProtected(target);
        if (this.settings.allowPrivileged === true) return;
        if (await this.chainHasPower(h, field, target.id)) throw new DockerError(400, `${prefix}${field} needs the allowPrivileged setting`);
    }

    /**
     * Follows `container:<y>` modes of the same kind from a container (at most 5 steps) and tells whether any container on the way
     * is privileged or uses a host namespace: the last target's powers count as the container's own. A longer chain counts as powerful.
     */
    private async chainHasPower(h: HostContext, field: string, firstId: string): Promise<boolean> {
        const key = ({ networkMode: 'NetworkMode', network_mode: 'NetworkMode', pidMode: 'PidMode', pid: 'PidMode', ipcMode: 'IpcMode', ipc: 'IpcMode' } as Record<string, string>)[field] ?? 'NetworkMode';
        let id: string | undefined = firstId;
        for (let step = 0; step < 5 && id !== undefined; step++) {
            const inspect = await h.client.json<any>('GET', `/containers/${id}/json`);
            if (usesHostPower(inspect)) return true;
            const next = containerModeRef(inspect?.HostConfig?.[key]);
            if (next === undefined) return false;
            try {
                id = String(this.resolveIn(await this.allRawContainers(h), next).Id);
            } catch {
                return false;
            }
        }
        return true;
    }

    /** Whether a container's current spec has powers `allowPrivileged` gates, directly or through a `container:` target. */
    private async currentHasGatedPowers(h: HostContext, current: ContainerSpec, inspect: any): Promise<boolean> {
        if (privilegedFields(current).length || hasGatedPowers(inspect)) return true;
        // a bind mount `bindMounts` would not allow is a power too
        if (hasBindOutside(inspect, this.bindMounts())) return true;
        for (const field of ['networkMode', 'pidMode', 'ipcMode'] as const) {
            const ref = containerModeRef(current[field]);
            if (ref === undefined) continue;
            let id: string;
            try {
                id = String(this.resolveIn(await this.allRawContainers(h), ref).Id);
            } catch {
                continue;
            }
            if (await this.chainHasPower(h, field, id)) return true;
        }
        return false;
    }

    private async checkContainerModes(h: HostContext, spec: ContainerSpec, current: ContainerSpec | undefined, refuse: (check: () => void) => Promise<void>): Promise<void> {
        for (const field of ['networkMode', 'pidMode', 'ipcMode'] as const) {
            const ref = containerModeRef(spec[field]);
            // a mode the container already has is kept
            if (ref === undefined || current?.[field] === spec[field]) continue;
            try {
                await this.checkContainerMode(h, field, ref);
            } catch (err) {
                if (err instanceof DockerError && err.status !== 404) await refuse(() => {
                    throw err;
                });
                throw err;
            }
        }
    }

    /** A volume used by a hidden container is 404 `no such volume`; one used by a protected container may only be mounted read-only. */
    private checkVolumeUse(all: any[], source: string, readOnly: boolean, exceptId?: string): void {
        const users = all.filter((c) => c.Id !== exceptId && ((c.Mounts ?? []) as any[]).some((m) => m.Type === 'volume' && m.Name === source));
        if (users.some((c) => this.isHidden(containerName(c), c.Labels ?? {}))) throw new DockerError(404, `no such volume: ${source}`);
        const guarded = users.find((c) => this.isProtected(containerName(c), c.Labels ?? {}));
        if (guarded && !readOnly) throw new DockerError(409, `volume ${source} belongs to protected container ${containerName(guarded)}`);
    }

    private async checkVolumes(h: HostContext, spec: ContainerSpec, current: ContainerSpec | undefined, ownId: string | undefined, refuse: (check: () => void) => Promise<void>): Promise<void> {
        const wanted = (spec.mounts ?? []).filter((m) => m.type === 'volume' && m.source);
        if (!wanted.length) return;
        const all = await this.allRawContainers(h);
        for (const m of wanted) {
            // a mount the container already has (not widened to read-write) is kept
            if ((current?.mounts ?? []).some((x) => x.type === 'volume' && x.source === m.source && x.destination === m.destination && (m.readOnly === true || x.readOnly !== true))) continue;
            try {
                this.checkVolumeUse(all, m.source!, m.readOnly === true, ownId);
            } catch (err) {
                if (err instanceof DockerError && err.status !== 404) await refuse(() => {
                    throw err;
                });
                throw err;
            }
        }
    }

    private bodyOf(body: unknown): Record<string, unknown> {
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new DockerError(400, 'the body must be an object with a spec');
        return body as Record<string, unknown>;
    }

    private specName(raw: unknown): string {
        const spec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        return typeof spec.name === 'string' && spec.name ? spec.name : typeof spec.image === 'string' ? spec.image : '(unnamed)';
    }

    /** `POST /admin/containers`: creates (and starts) a container in the background; 202 with the operation. */
    async createContainer(hostName: string | undefined, body: unknown, caller: DockerCaller = {}): Promise<DockerOperation> {
        const event = 'docker.container.create';
        const input = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
        const shown = this.specName(input.spec);
        await this.refusing(caller, hostName, event, { kind: 'container', name: shown }, `create container ${shown}`, {}, () => this.assertWritable());
        this.bodyOf(body);
        const spec = resolveMasked(validateSpec(input.spec), []); // nothing to keep on a create: NAME=•••••• is 400
        if (input.start !== undefined && typeof input.start !== 'boolean') throw new DockerError(400, 'start must be true or false');
        const start = input.start !== false;
        const pull = this.pullPolicy(input.pull);
        const h = this.host(hostName);
        const label = spec.name ?? spec.image;
        const refuse = (check: () => void) => this.refusing(caller, h.name, event, { kind: 'container', name: label }, `create container ${label}`, { image: spec.image, recreated: false }, check);
        await this.checkSpecRules(h, spec, undefined, undefined, refuse);
        const target = { kind: 'container', name: label };
        const names = spec.name ? [`${h.name}/${spec.name}`] : undefined;
        return this.startOperation(
            'container-create',
            `Create ${label}`,
            h.name,
            caller,
            (update) => {
                const lock = this.lock(h.name, spec.name ? [spec.name] : []);
                return this.audited(caller, h.name, event, target, `create container ${label}`, { image: spec.image, recreated: false }, async () => {
                    const mapped = mapSpec(spec);
                    await this.ensureImage(h, spec.image, pull, update);
                    update({ message: spec.name ? `creating ${spec.name}` : 'creating the container' });
                    const created = await h.client.json<{ Id: string }>('POST', '/containers/create', { query: { name: mapped.name, platform: mapped.platform }, body: createBody(mapped), timeoutMs: 60_000 });
                    const made = await this.refreshed(h, created.Id);
                    lock.add(`#${made.id}`, made.name);
                    target.name = made.name;
                    try {
                        await this.connectNetworks(h, made.id, mapped.extraNetworks);
                    } catch (err) {
                        await h.client.request('DELETE', `/containers/${made.id}`, { query: { force: 1, v: 0 } }).catch(() => undefined);
                        throw err;
                    }
                    update({ result: { container: made } });
                    if (start) {
                        update({ message: `starting ${made.name}` });
                        await this.runAction(h, made.id, 'start');
                        update({ result: { container: await this.refreshed(h, made.id) } });
                    }
                    return `created ${made.name}`;
                }).finally(lock.release);
            },
            undefined,
            names,
        );
    }

    /** `PUT /admin/containers/:id`: an in-place update of the few settings the engine can change, else a recreate; 202 with the operation. */
    async updateContainer(hostName: string | undefined, ref: string, body: unknown, caller: DockerCaller = {}, options: { inPlaceOnly?: boolean } = {}): Promise<DockerOperation> {
        const event = 'docker.container.update';
        const input = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
        await this.refusing(caller, hostName, event, { kind: 'container', name: ref }, `update container ${ref}`, {}, () => this.assertWritable());
        this.bodyOf(body);
        const submitted = validateSpec(input.spec);
        const pull = this.pullPolicy(input.pull);
        const h = this.host(hostName);
        const raw = await this.resolve(h, ref);
        const container = this.map(raw);
        const properties = { image: submitted.image, recreated: false };
        // a container of a stack whose compose file the plugin manages is changed through the stack; any other is edited like a standalone one
        const managed = container.stack && !container.protected ? (await this.stackOfContainer(h, container.stack)).found !== null : false;
        await this.refusing(caller, h.name, event, { kind: 'container', name: container.name }, `update container ${container.name}`, properties, () => {
            this.assertNotProtected(container);
            if (managed) throw new DockerError(409, `container ${container.name} belongs to stack ${container.stack}; edit the stack`);
            this.assertNotLocked(h.name, container);
        });
        const inspect = await h.client.json<any>('GET', `/containers/${container.id}/json`);
        const current = await this.specOf(h, inspect);
        const spec = resolveMasked({ ...submitted, name: submitted.name ?? container.name }, inspect?.Config?.Env ?? []);
        const refuse = (check: () => void) => this.refusing(caller, h.name, event, { kind: 'container', name: container.name }, `update container ${container.name}`, properties, check);
        await this.checkSpecRules(h, spec, current, container.id, refuse);
        const changed = changedFields(spec, current);
        const inPlace = changed.every((k) => IN_PLACE_FIELDS.has(k)) && !removesLimit(spec, current) && !(changed.length === 0 && pull === 'always');
        if (!inPlace && inspect?.HostConfig?.AutoRemove === true) {
            await refuse(() => {
                throw new DockerError(409, `container ${container.name} removes itself when stopped (autoRemove); it cannot be recreated`);
            });
        }
        if (options.inPlaceOnly && !inPlace) throw new DockerError(400, 'the change cannot be applied in place (the engine cannot remove a limit; edit the container to recreate it)');
        // a container with powers over the host (its own, or through a `container:` target) keeps them: any edit that recreates it needs the setting; in-place updates do not
        if (!inPlace && this.settings.allowPrivileged !== true && (await this.currentHasGatedPowers(h, current, inspect))) {
            const field = changed.find((k) => !IN_PLACE_FIELDS.has(k)) ?? 'image';
            await refuse(() => {
                throw new DockerError(400, `${field} needs the allowPrivileged setting`);
            });
        }
        const finalName = spec.name!;
        const target = { kind: 'container', name: container.name };
        const details = `update container ${container.name}`;
        const names = Array.from(new Set([`${h.name}/${container.name}`, `${h.name}/${finalName}`]));
        return this.startOperation(
            'container-update',
            `Update ${container.name}`,
            h.name,
            caller,
            (update) => {
                const lock = this.lock(h.name, [container.name, finalName, `#${container.id}`]);
                return this.audited(
                    caller,
                    h.name,
                    event,
                    target,
                    details,
                    { image: spec.image, recreated: !inPlace },
                    async () => {
                        if (inPlace) {
                            const patch = updateBody(spec, current);
                            if (Object.keys(patch).length) await h.client.request('POST', `/containers/${container.id}/update`, { body: patch, timeoutMs: 60_000 });
                            update({ result: { container: await this.refreshed(h, container.id) } });
                            return 'updated in place';
                        }
                        return this.recreate(h, container, inspect, spec, pull, update, lock);
                    },
                ).finally(lock.release);
            },
            undefined,
            names,
        );
    }

    /** Recreates a container under its name (or a new one) from its own configuration with the spec's fields applied; the old one is put back on a failure. */
    private async recreate(h: HostContext, old: DockerContainer, inspect: any, spec: ContainerSpec, pull: PullPolicy, update: (patch: Partial<DockerOperation>) => void, lock: { add(...more: string[]): void }): Promise<string> {
        const finalName = spec.name!;
        const hex = (this.options.suffix ?? (() => randomBytes(3).toString('hex')))();
        const nextName = `${finalName}-next-${hex}`;
        const oldName = `${old.name}-old-${hex}`;
        const wasRunning = ['running', 'paused', 'restarting'].includes(old.state);
        const wasPaused = old.state === 'paused';
        lock.add(nextName, oldName);
        const mapped = mapSpec(spec);
        await this.ensureImage(h, spec.image, pull, update);
        update({ message: `creating ${finalName}` });
        const created = await h.client.json<{ Id: string }>('POST', '/containers/create', { query: { name: nextName }, body: recreateBody(inspect, mapped), timeoutMs: 60_000 });
        const newId = created.Id;
        lock.add(`#${newId}`);
        let stopped = false;
        let renamedOld = false;
        const rename = (id: string, name: string) => h.client.request('POST', `/containers/${id}/rename`, { query: { name } });
        try {
            await this.connectNetworks(h, newId, mapped.extraNetworks);
            if (wasRunning) {
                update({ message: `stopping ${old.name}` });
                if (old.state === 'paused') await this.runAction(h, old.id, 'unpause');
                await this.runAction(h, old.id, 'stop');
                stopped = true;
            }
            await rename(old.id, oldName);
            renamedOld = true;
            await rename(newId, finalName);
            if (wasRunning) {
                update({ message: `starting ${finalName}` });
                await this.runAction(h, newId, 'start');
                if (wasPaused) await h.client.request('POST', `/containers/${newId}/pause`);
            }
            // reading the new container back is part of the swap: a failure here puts the old one back
            update({ result: { container: await this.refreshed(h, newId) } });
        } catch (err) {
            const failures: string[] = [];
            const attempt = async (step: () => Promise<unknown>) => {
                try {
                    await step();
                } catch (e) {
                    failures.push(message(e));
                }
            };
            await attempt(() => h.client.request('DELETE', `/containers/${newId}`, { query: { force: 1, v: 0 } }));
            if (renamedOld) await attempt(() => rename(old.id, old.name));
            if (stopped) await attempt(() => this.runAction(h, old.id, 'start'));
            if (stopped && wasPaused) await attempt(() => h.client.request('POST', `/containers/${old.id}/pause`));
            await attempt(async () => update({ result: { container: await this.refreshed(h, old.id) } }));
            if (!stopped && !renamedOld) throw err;
            throw new Error(failures.length ? `${message(err)}; restoring the old container failed: ${failures.join('; ')}` : `${message(err)}; the old container was restored`);
        }
        update({ message: 'removing the old container' });
        try {
            await h.client.request('DELETE', `/containers/${old.id}`, { query: { force: 0, v: 0 } });
        } catch (err) {
            throw new Error(`${message(err)}; the old container remains as ${oldName}`);
        }
        return `recreated ${finalName}`;
    }

    // ---------------------------------------------------------------------------------------------------------
    // Volumes
    // ---------------------------------------------------------------------------------------------------------

    private mapVolume(raw: any, inUse: Set<string>): DockerVolume {
        const labels: Record<string, string> = {};
        for (const [k, v] of Object.entries((raw.Labels ?? {}) as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))) labels[k] = String(v);
        return {
            name: String(raw.Name),
            driver: String(raw.Driver ?? ''),
            mountpoint: String(raw.Mountpoint ?? ''),
            createdAt: isoSeconds(raw.CreatedAt),
            labels,
            stack: labels[COMPOSE_PROJECT] ?? null,
            inUse: inUse.has(String(raw.Name)),
        };
    }

    /** Volumes used by any container, hidden ones included (so a volume of a hidden container never looks unused). */
    private async volumesInUse(h: HostContext): Promise<Set<string>> {
        const all = (await h.client.json<any[]>('GET', '/containers/json', { query: { all: 1 } })) ?? [];
        const used = new Set<string>();
        for (const c of all) for (const m of (c.Mounts ?? []) as any[]) if (m.Type === 'volume' && m.Name) used.add(String(m.Name));
        return used;
    }

    async volumes(hostName?: string): Promise<{ host: string; volumes: DockerVolume[] }> {
        const h = this.host(hostName);
        const [res, used] = await Promise.all([h.client.json<any>('GET', '/volumes'), this.volumesInUse(h)]);
        return { host: h.name, volumes: sortBy(((res?.Volumes ?? []) as any[]).map((v) => this.mapVolume(v, used)), (v) => v.name) };
    }

    async volume(hostName: string | undefined, name: string): Promise<{ host: string; volume: DockerVolume; containers: Array<{ id: string; name: string }> }> {
        const h = this.host(hostName);
        assertPathName('volume', name);
        const [raw, all] = await Promise.all([h.client.json<any>('GET', `/volumes/${encodeURIComponent(name)}`), this.allRawContainers(h)]);
        const used = new Set<string>();
        for (const c of all) for (const m of (c.Mounts ?? []) as any[]) if (m.Type === 'volume' && m.Name) used.add(String(m.Name));
        // the containers that mount it: visible ones only (a hidden container does not exist)
        const users = this.visible(all).filter((c) => ((c.Mounts ?? []) as any[]).some((m) => m.Type === 'volume' && m.Name === String(raw.Name)));
        return { host: h.name, volume: this.mapVolume(raw, used), containers: sortBy(users.map((c) => ({ id: String(c.Id), name: containerName(c) })), (c) => c.name) };
    }

    async createVolume(hostName: string | undefined, body: { name?: unknown; driver?: unknown; labels?: unknown }, caller: DockerCaller = {}): Promise<{ volume: DockerVolume }> {
        const name = body?.name;
        if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(name)) throw new DockerError(400, 'name must start with a letter or digit and contain only letters, digits, _ . -');
        if (body.driver !== undefined && (typeof body.driver !== 'string' || !body.driver.trim() || body.driver.length > 64)) throw new DockerError(400, 'driver must be a driver name');
        let labels: Record<string, string> | undefined;
        if (body.labels !== undefined && body.labels !== null) {
            if (typeof body.labels !== 'object' || Array.isArray(body.labels) || Object.values(body.labels as object).some((v) => typeof v !== 'string')) throw new DockerError(400, 'labels must be an object of strings');
            labels = body.labels as Record<string, string>;
        }
        await this.refusing(caller, hostName, 'docker.volume.create', { kind: 'volume', name: name }, `create volume ${name}`, { volume: name }, () => this.assertWritable());
        const h = this.host(hostName);
        const raw = await this.audited(caller, h.name, 'docker.volume.create', { kind: 'volume', name }, `create volume ${name}`, { volume: name, ...(body.driver ? { driver: body.driver } : {}) }, () =>
            h.client.json<any>('POST', '/volumes/create', { body: { Name: name, ...(body.driver ? { Driver: body.driver } : {}), ...(labels ? { Labels: labels } : {}) } }),
        );
        return { volume: this.mapVolume(raw, new Set()) };
    }

    async removeVolume(hostName: string | undefined, name: string, options: { force?: boolean }, caller: DockerCaller = {}): Promise<{ ok: true }> {
        await this.refusing(caller, hostName, 'docker.volume.remove', { kind: 'volume', name: name }, `remove volume ${name}`, { volume: name }, () => this.assertWritable());
        const h = this.host(hostName);
        assertPathName('volume', name);
        await this.audited(caller, h.name, 'docker.volume.remove', { kind: 'volume', name }, `remove volume ${name}`, { volume: name, force: options.force === true }, () =>
            h.client.request('DELETE', `/volumes/${encodeURIComponent(name)}`, { query: { force: options.force ? 1 : 0 } }),
        );
        return { ok: true };
    }

    async pruneVolumes(hostName: string | undefined, caller: DockerCaller = {}): Promise<PruneResult> {
        await this.refusing(caller, hostName, 'docker.volumes.prune', { kind: 'volumes', name: 'unused' }, 'prune unused volumes', {}, () => this.assertWritable());
        const h = this.host(hostName);
        return this.audited(
            caller,
            h.name,
            'docker.volumes.prune',
            { kind: 'volumes', name: 'unused' },
            'prune unused volumes',
            {},
            async () => {
                let res: any;
                try {
                    res = await h.client.json<any>('POST', '/volumes/prune', { query: { filters: JSON.stringify({ all: ['true'] }) }, timeoutMs: 120_000 });
                } catch (err) {
                    // engines before API 1.42 do not know the `all` filter (they prune every unused volume anyway)
                    if (!(err instanceof DockerError) || err.status !== 400) throw err;
                    res = await h.client.json<any>('POST', '/volumes/prune', { timeoutMs: 120_000 });
                }
                return { removed: ((res?.VolumesDeleted ?? []) as string[]).map(String), reclaimedBytes: Number(res?.SpaceReclaimed ?? 0) };
            },
            (r) => ({ removed: r.removed.length, reclaimedBytes: r.reclaimedBytes }),
        );
    }

    // ---------------------------------------------------------------------------------------------------------
    // Networks
    // ---------------------------------------------------------------------------------------------------------

    private mapNetwork(raw: any, containers: any[]): DockerNetwork {
        const labels = (raw.Labels ?? {}) as Record<string, string>;
        const count = containers.filter((c) => Object.values((c.NetworkSettings?.Networks ?? {}) as Record<string, any>).some((n) => n.NetworkID === raw.Id)).length;
        return {
            id: String(raw.Id),
            shortId: String(raw.Id).slice(0, 12),
            name: String(raw.Name),
            driver: String(raw.Driver ?? ''),
            scope: String(raw.Scope ?? ''),
            internal: raw.Internal === true,
            createdAt: isoSeconds(raw.Created),
            subnets: ((raw.IPAM?.Config ?? []) as any[]).map((c) => String(c.Subnet ?? '')).filter(Boolean),
            containers: count,
            stack: labels[COMPOSE_PROJECT] ?? null,
            builtin: BUILTIN_NETWORKS.has(String(raw.Name)),
        };
    }

    async networks(hostName?: string): Promise<{ host: string; networks: DockerNetwork[] }> {
        const h = this.host(hostName);
        const [raw, containers] = await Promise.all([h.client.json<any[]>('GET', '/networks'), this.rawContainers(h)]);
        return { host: h.name, networks: sortBy((raw ?? []).map((n) => this.mapNetwork(n, containers)), (n) => n.name) };
    }

    async network(hostName: string | undefined, id: string) {
        const h = this.host(hostName);
        assertPathName('network', id);
        const [raw, containers] = await Promise.all([h.client.json<any>('GET', `/networks/${encodeURIComponent(id)}`), this.rawContainers(h)]);
        const byId = new Map(containers.map((c) => [c.Id, c]));
        const attached = Object.entries((raw.Containers ?? {}) as Record<string, any>)
            .filter(([cid]) => byId.has(cid))
            .map(([cid, c]) => ({ id: cid, name: String(c.Name ?? containerName(byId.get(cid))), ip: String(c.IPv4Address ?? '').replace(/\/\d+$/, '') }));
        return { host: h.name, network: this.mapNetwork(raw, containers), containers: sortBy(attached, (c) => c.name) };
    }

    async createNetwork(hostName: string | undefined, body: { name?: unknown; driver?: unknown; internal?: unknown; subnet?: unknown }, caller: DockerCaller = {}): Promise<{ network: DockerNetwork }> {
        const name = body?.name;
        if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(name)) throw new DockerError(400, 'name must start with a letter or digit and contain only letters, digits, _ . -');
        if (body.driver !== undefined && (typeof body.driver !== 'string' || !body.driver.trim() || body.driver.length > 64)) throw new DockerError(400, 'driver must be a driver name');
        if (body.internal !== undefined && typeof body.internal !== 'boolean') throw new DockerError(400, 'internal must be true or false');
        if (body.subnet !== undefined && (typeof body.subnet !== 'string' || !/^[0-9a-fA-F:.]+\/\d{1,3}$/.test(body.subnet))) throw new DockerError(400, 'subnet must be a CIDR, for example 10.20.0.0/24');
        await this.refusing(caller, hostName, 'docker.network.create', { kind: 'network', name: name }, `create network ${name}`, { network: name }, () => this.assertWritable());
        const h = this.host(hostName);
        const created = await this.audited(
            caller,
            h.name,
            'docker.network.create',
            { kind: 'network', name },
            `create network ${name}`,
            { network: name, driver: body.driver ?? 'bridge', internal: body.internal === true, ...(body.subnet ? { subnet: body.subnet } : {}) },
            () =>
                h.client.json<{ Id: string }>('POST', '/networks/create', {
                    body: { Name: name, Driver: body.driver ?? 'bridge', Internal: body.internal === true, ...(body.subnet ? { IPAM: { Config: [{ Subnet: body.subnet }] } } : {}) },
                }),
        );
        return { network: (await this.network(h.name, created.Id)).network };
    }

    /**
     * Connects a container to a network (`POST /admin/networks/:id/connect`, body `{ container, aliases? }`) or takes it off
     * (`.../disconnect`, body `{ container, force? }`). The container is resolved like any reference (hidden: 404), a protected
     * one is 409, a built-in network other than `bridge` is 409, and, without `allowPrivileged`, a network of a driver that
     * reaches the physical network (macvlan, ipvlan, plugins) is refused for a connect, as for a created container.
     */
    async changeNetwork(hostName: string | undefined, id: string, action: 'connect' | 'disconnect', body: { container?: unknown; aliases?: unknown; force?: unknown }, caller: DockerCaller = {}): Promise<{ ok: true }> {
        const event = `docker.network.${action}`;
        const input = body && typeof body === 'object' ? body : {};
        const shown = String(id).slice(0, 255);
        await this.refusing(caller, hostName, event, { kind: 'network', name: shown }, `${action} a container ${action === 'connect' ? 'to' : 'from'} network ${shown}`, {}, () => this.assertWritable());
        if (typeof input.container !== 'string' || !input.container.trim()) throw new DockerError(400, 'container must be a container name or id');
        let aliases: string[] | undefined;
        if (action === 'connect' && input.aliases !== undefined && input.aliases !== null) {
            if (!Array.isArray(input.aliases) || input.aliases.length > 20 || input.aliases.some((a) => typeof a !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(a))) {
                throw new DockerError(400, 'aliases must be a list of up to 20 names (letters, digits, _ . -)');
            }
            aliases = input.aliases as string[];
        }
        if (action === 'disconnect' && input.force !== undefined && typeof input.force !== 'boolean') throw new DockerError(400, 'force must be true or false');
        const h = this.host(hostName);
        assertPathName('network', id);
        const raw = await h.client.json<any>('GET', `/networks/${encodeURIComponent(id)}`);
        const network = String(raw.Name);
        const container = this.map(this.resolveIn(await this.rawContainers(h), input.container));
        const details = `${action} container ${container.name} ${action === 'connect' ? 'to' : 'from'} network ${network}`;
        const properties = { network, container: container.name, ...(aliases?.length ? { aliases } : {}), ...(action === 'disconnect' ? { force: input.force === true } : {}) };
        await this.refusing(caller, h.name, event, { kind: 'network', name: network }, details, properties, () => {
            if (BUILTIN_NETWORKS.has(network) && network !== 'bridge') throw new DockerError(409, `${network} is a built-in network`);
            this.assertNotProtected(container);
            this.assertNotLocked(h.name, container);
            if (action === 'connect' && this.settings.allowPrivileged !== true) this.refuseNetworkDriver(network, String(raw.Driver ?? ''));
        });
        await this.audited(caller, h.name, event, { kind: 'network', name: network }, details, properties, () =>
            h.client.request('POST', `/networks/${raw.Id}/${action}`, { body: action === 'connect' ? { Container: container.id, ...(aliases?.length ? { EndpointConfig: { Aliases: aliases } } : {}) } : { Container: container.id, Force: input.force === true } }),
        );
        return { ok: true };
    }

    async removeNetwork(hostName: string | undefined, id: string, caller: DockerCaller = {}): Promise<{ ok: true }> {
        await this.refusing(caller, hostName, 'docker.network.remove', { kind: 'network', name: id }, `remove network ${id}`, { network: id }, () => this.assertWritable());
        const h = this.host(hostName);
        assertPathName('network', id);
        const raw = await h.client.json<any>('GET', `/networks/${encodeURIComponent(id)}`);
        const name = String(raw.Name);
        if (BUILTIN_NETWORKS.has(name)) throw new DockerError(409, `${name} is a built-in network`);
        await this.audited(caller, h.name, 'docker.network.remove', { kind: 'network', name }, `remove network ${name}`, { network: name }, () => h.client.request('DELETE', `/networks/${raw.Id}`));
        return { ok: true };
    }

    async pruneNetworks(hostName: string | undefined, caller: DockerCaller = {}): Promise<{ removed: string[] }> {
        await this.refusing(caller, hostName, 'docker.networks.prune', { kind: 'networks', name: 'unused' }, 'prune unused networks', {}, () => this.assertWritable());
        const h = this.host(hostName);
        return this.audited(
            caller,
            h.name,
            'docker.networks.prune',
            { kind: 'networks', name: 'unused' },
            'prune unused networks',
            {},
            async () => {
                // Not the engine's prune: it would remove the networks of hidden and protected containers too
                const [networks, containers] = await Promise.all([h.client.json<any[]>('GET', '/networks'), this.allRawContainers(h)]);
                const attached = (c: any): string[] => [...Object.keys(c.NetworkSettings?.Networks ?? {}), ...(c.HostConfig?.NetworkMode ? [String(c.HostConfig.NetworkMode)] : [])];
                const inUse = new Set<string>();
                const kept = new Set<string>();
                for (const c of containers) {
                    const names = attached(c);
                    const ids = Object.values((c.NetworkSettings?.Networks ?? {}) as Record<string, any>).map((n) => String(n.NetworkID ?? ''));
                    const guarded = this.isHidden(containerName(c), c.Labels ?? {}) || this.isProtected(containerName(c), c.Labels ?? {});
                    for (const k of [...names, ...ids]) {
                        if (guarded) kept.add(k);
                        if (['running', 'paused', 'restarting'].includes(c.State)) inUse.add(k);
                    }
                }
                const removed: string[] = [];
                for (const n of sortBy((networks ?? []).filter((x) => !BUILTIN_NETWORKS.has(String(x.Name))), (x) => String(x.Name))) {
                    if ([String(n.Name), String(n.Id)].some((k) => inUse.has(k) || kept.has(k))) continue;
                    try {
                        await h.client.request('DELETE', `/networks/${n.Id}`);
                        removed.push(String(n.Name));
                    } catch (err) {
                        if (!(err instanceof DockerError) || err.status !== 404) this.options.logger?.warn(`docker: prune skipped network ${n.Name}: ${message(err)}`);
                    }
                }
                return { removed };
            },
            (r) => ({ removed: r.removed.length }),
        );
    }
}
