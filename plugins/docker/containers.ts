/**
 * Creating and editing containers (section 13 of the contract): the ContainerSpec a person writes, its validation, the
 * rules of the `bindMounts` and `allowPrivileged` settings, the mapping to the Engine API's create body, the spec of an
 * existing container (image defaults left out, secrets masked) and the comparison that tells an edit the engine can do in
 * place from one that recreates the container. Pure functions: the service does the engine calls.
 */
import { realpathSync } from 'fs';
import { isIP, isIPv4, isIPv6 } from 'net';
import { LOG_DRIVERS } from './compose-rules';
import { DockerError } from './engine';
import { MASK, maskEnv, normalizeImageRef } from './shapes';

export type PortType = 'tcp' | 'udp' | 'sctp';

export interface PortSpec {
    private: number;
    public?: number;
    ip?: string;
    type?: PortType;
}

export interface MountSpec {
    type: 'volume' | 'bind' | 'tmpfs';
    source?: string;
    destination: string;
    readOnly?: boolean;
    tmpfsSizeBytes?: number;
}

export interface NetworkSpec {
    name: string;
    aliases?: string[];
    ipv4Address?: string;
    ipv6Address?: string;
}

export interface UlimitSpec {
    name: string;
    soft: number;
    hard: number;
}

export interface HealthcheckSpec {
    test: string[];
    intervalSeconds?: number;
    timeoutSeconds?: number;
    startPeriodSeconds?: number;
    retries?: number;
}

export interface DeviceSpec {
    host: string;
    container?: string;
    permissions?: string;
}

export type RestartPolicy = 'no' | 'always' | 'unless-stopped' | 'on-failure';

/** The configuration a person writes (section 13). Every field but `image` is optional. */
export interface ContainerSpec {
    name?: string;
    image: string;
    command?: string[];
    entrypoint?: string[];
    workdir?: string;
    user?: string;
    hostname?: string;
    domainname?: string;
    env?: string[];
    labels?: Record<string, string>;
    tty?: boolean;
    openStdin?: boolean;
    ports?: PortSpec[];
    publishAll?: boolean;
    mounts?: MountSpec[];
    networkMode?: string;
    networks?: NetworkSpec[];
    dns?: string[];
    dnsSearch?: string[];
    dnsOptions?: string[];
    extraHosts?: string[];
    restartPolicy?: RestartPolicy;
    maxRetries?: number;
    memoryBytes?: number;
    memoryReservationBytes?: number;
    memorySwapBytes?: number;
    cpus?: number;
    cpuShares?: number;
    cpusetCpus?: string;
    pidsLimit?: number;
    shmSizeBytes?: number;
    ulimits?: UlimitSpec[];
    healthcheck?: HealthcheckSpec;
    stopSignal?: string;
    stopTimeoutSeconds?: number;
    init?: boolean;
    readOnlyRootfs?: boolean;
    autoRemove?: boolean;
    logDriver?: string;
    logOptions?: Record<string, string>;
    sysctls?: Record<string, string>;
    capAdd?: string[];
    capDrop?: string[];
    privileged?: boolean;
    devices?: DeviceSpec[];
    securityOpt?: string[];
    pidMode?: string;
    ipcMode?: string;
    usernsMode?: string;
    cgroupnsMode?: string;
    platform?: string;
}

/** The fields an edit can apply in place with the engine's update call (everything else recreates the container). */
export const IN_PLACE_FIELDS: ReadonlySet<string> = new Set(['restartPolicy', 'maxRetries', 'memoryBytes', 'memoryReservationBytes', 'memorySwapBytes', 'cpus', 'cpuShares', 'cpusetCpus', 'pidsLimit']);

export const MIN_MEMORY_BYTES = 6291456;
const COMPOSE_LABEL_PREFIX = 'com.docker.compose.';
/** Dropped when a stack's container is recreated by hand: the next `docker compose up` then recreates it from its file. */
const COMPOSE_CONFIG_HASH = 'com.docker.compose.config-hash';
const DEFAULT_SHM = 67108864;
const SPEC_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const NETWORK_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

const bad = (text: string): never => {
    throw new DockerError(400, text);
};
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function text(v: unknown, field: string, max = 4096): string {
    if (typeof v !== 'string') return bad(`${field} must be a string`);
    if (v.length > max) return bad(`${field} is too long (${max} characters at most)`);
    return v;
}

function flag(v: unknown, field: string): boolean {
    if (typeof v !== 'boolean') return bad(`${field} must be true or false`);
    return v;
}

function whole(v: unknown, field: string, min: number, max: number): number {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return bad(`${field} must be a whole number from ${min} to ${max}`);
    return v;
}

function list(v: unknown, field: string, max: number, item: (x: unknown, at: string) => string = (x, at) => text(x, at, 4096)): string[] {
    if (!Array.isArray(v)) return bad(`${field} must be an array of strings`);
    if (v.length > max) return bad(`${field} has too many entries (${max} at most)`);
    return v.map((x, i) => item(x, `${field}[${i}]`));
}

function objects(v: unknown, field: string, max: number): Array<Record<string, unknown>> {
    if (!Array.isArray(v)) return bad(`${field} must be an array`);
    if (v.length > max) return bad(`${field} has too many entries (${max} at most)`);
    return v.map((x, i) => (isObject(x) ? x : bad(`${field}[${i}] must be an object`)));
}

function only(o: Record<string, unknown>, allowed: string[], at: string): void {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`unknown field ${at}.${k}`);
}

function stringMap(v: unknown, field: string, max: number): Record<string, string> {
    if (!isObject(v)) return bad(`${field} must be an object of strings`);
    const keys = Object.keys(v);
    if (keys.length > max) return bad(`${field} has too many entries (${max} at most)`);
    const out: Record<string, string> = {};
    for (const k of keys) {
        if (!k || k.length > 255) bad(`${field} has an invalid key`);
        if (typeof v[k] !== 'string') bad(`${field} must be an object of strings`);
        out[k] = text(v[k], `${field}.${k}`, 4096);
    }
    return out;
}

const ip = (v: unknown, field: string): string => {
    const value = text(v, field, 64);
    return isIP(value) ? value : bad(`${field} must be an IP address`);
};

const NETWORK_BUILTIN_MODES = ['bridge', 'default', 'none', 'host'];

/** Whether a network mode names no network the container is attached to (`host`, `none`, `container:<x>`). */
export const isSpecialMode = (mode: string | undefined): boolean => mode === 'host' || mode === 'none' || (mode?.startsWith('container:') ?? false);

type Check = (v: unknown) => unknown;

/** The fields, in the order of the contract: the order of the spec read and of the checks. */
const FIELDS: Record<keyof ContainerSpec, Check> = {
    name: (v) => (typeof v === 'string' && SPEC_NAME.test(v) ? v : bad('name must start with a letter or digit and contain only letters, digits, _ . - (128 characters at most)')),
    image: (v) => (typeof v === 'string' && v.length >= 1 && v.length <= 255 && !/\s/.test(v) ? v : bad('image must be an image name without spaces (1 to 255 characters), for example nginx:1.27')),
    command: (v) => list(v, 'command', 256, (x, at) => text(x, at, 65536)),
    entrypoint: (v) => list(v, 'entrypoint', 256, (x, at) => text(x, at, 65536)),
    workdir: (v) => {
        const value = text(v, 'workdir');
        return value.startsWith('/') ? value : bad('workdir must be an absolute path');
    },
    user: (v) => (typeof v === 'string' && /^[A-Za-z0-9_.$-]+(:[A-Za-z0-9_.$-]+)?$/.test(v) && v.length <= 128 ? v : bad('user must be user or user:group')),
    hostname: (v) => (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/.test(v) ? v : bad('hostname must be a host name')),
    domainname: (v) => (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/.test(v) ? v : bad('domainname must be a domain name')),
    env: (v) =>
        list(v, 'env', 200, (x, at) => {
            const entry = text(x, at, 65536);
            const eq = entry.indexOf('=');
            if (eq < 1) return bad(`${at} must be NAME=value`);
            if (!ENV_NAME.test(entry.slice(0, eq))) return bad(`env name ${entry.slice(0, eq)} is invalid`);
            return entry;
        }),
    labels: (v) => {
        const labels = stringMap(v, 'labels', 100);
        if (Object.keys(labels).some((k) => k.startsWith(COMPOSE_LABEL_PREFIX))) bad('labels com.docker.compose.* are reserved');
        return labels;
    },
    tty: (v) => flag(v, 'tty'),
    openStdin: (v) => flag(v, 'openStdin'),
    ports: (v) =>
        objects(v, 'ports', 100).map((p, i): PortSpec => {
            const at = `ports[${i}]`;
            only(p, ['private', 'public', 'ip', 'type'], at);
            if (p.private === undefined) bad(`${at}.private is required`);
            const out: PortSpec = { private: whole(p.private, `${at}.private`, 1, 65535) };
            if (p.public !== undefined && p.public !== null) out.public = whole(p.public, `${at}.public`, 0, 65535);
            if (p.ip !== undefined && p.ip !== null) out.ip = ip(p.ip, `${at}.ip`);
            if (p.type !== undefined && p.type !== null) out.type = p.type === 'tcp' || p.type === 'udp' || p.type === 'sctp' ? p.type : bad(`${at}.type must be tcp, udp or sctp`);
            return out;
        }),
    publishAll: (v) => flag(v, 'publishAll'),
    mounts: (v) => {
        const mounts = objects(v, 'mounts', 50).map((m, i): MountSpec => {
            const at = `mounts[${i}]`;
            only(m, ['type', 'source', 'destination', 'readOnly', 'tmpfsSizeBytes'], at);
            if (m.type !== 'volume' && m.type !== 'bind' && m.type !== 'tmpfs') bad(`${at}.type must be volume, bind or tmpfs`);
            const out: MountSpec = { type: m.type as MountSpec['type'], destination: text(m.destination, `${at}.destination`) };
            if (!out.destination.startsWith('/')) bad(`${at}.destination must be an absolute path`);
            const hasSource = m.source !== undefined && m.source !== null;
            if (out.type === 'tmpfs' && hasSource) bad(`${at}: tmpfs mounts take no source`);
            if (out.type === 'bind') {
                if (!hasSource) bad(`${at}.source is required for a bind mount`);
                out.source = text(m.source, `${at}.source`);
                if (!out.source.startsWith('/')) bad(`${at}.source must be an absolute path`);
            }
            if (out.type === 'volume' && hasSource) {
                out.source = text(m.source, `${at}.source`, 255);
                if (!VOLUME_NAME.test(out.source)) bad(`${at}.source must be a volume name`);
            }
            if (m.readOnly !== undefined && m.readOnly !== null) out.readOnly = flag(m.readOnly, `${at}.readOnly`);
            if (m.tmpfsSizeBytes !== undefined && m.tmpfsSizeBytes !== null) {
                if (out.type !== 'tmpfs') bad(`${at}.tmpfsSizeBytes only applies to tmpfs mounts`);
                out.tmpfsSizeBytes = whole(m.tmpfsSizeBytes, `${at}.tmpfsSizeBytes`, 0, Number.MAX_SAFE_INTEGER);
            }
            return out;
        });
        const seen = new Set<string>();
        for (const m of mounts) {
            if (seen.has(m.destination)) bad(`more than one mount has destination ${m.destination}`);
            seen.add(m.destination);
        }
        return mounts;
    },
    networkMode: (v) => {
        const mode = text(v, 'networkMode', 300);
        if (NETWORK_BUILTIN_MODES.includes(mode) || NETWORK_NAME.test(mode) || /^container:[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(mode)) return mode;
        return bad('networkMode must be bridge, none, host, container:<container> or a network name');
    },
    networks: (v) => {
        const networks = objects(v, 'networks', 20).map((n, i): NetworkSpec => {
            const at = `networks[${i}]`;
            only(n, ['name', 'aliases', 'ipv4Address', 'ipv6Address'], at);
            if (typeof n.name !== 'string' || !NETWORK_NAME.test(n.name)) bad(`${at}.name must be a network name`);
            const out: NetworkSpec = { name: n.name as string };
            if (n.aliases !== undefined && n.aliases !== null) out.aliases = list(n.aliases, `${at}.aliases`, 50, (x, a) => (typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(x) ? x : bad(`${a} must be a network alias`)));
            if (n.ipv4Address !== undefined && n.ipv4Address !== null) out.ipv4Address = isIPv4(text(n.ipv4Address, `${at}.ipv4Address`, 64)) ? (n.ipv4Address as string) : bad(`${at}.ipv4Address must be an IPv4 address`);
            if (n.ipv6Address !== undefined && n.ipv6Address !== null) out.ipv6Address = isIPv6(text(n.ipv6Address, `${at}.ipv6Address`, 64)) ? (n.ipv6Address as string) : bad(`${at}.ipv6Address must be an IPv6 address`);
            return out;
        });
        const names = new Set<string>();
        for (const n of networks) {
            if (names.has(n.name)) bad(`network ${n.name} is listed twice`);
            names.add(n.name);
        }
        return networks;
    },
    dns: (v) => list(v, 'dns', 20, (x, at) => ip(x, at)),
    dnsSearch: (v) => list(v, 'dnsSearch', 20, (x, at) => text(x, at, 255)),
    dnsOptions: (v) => list(v, 'dnsOptions', 20, (x, at) => text(x, at, 255)),
    extraHosts: (v) =>
        list(v, 'extraHosts', 100, (x, at) => {
            const entry = text(x, at, 512);
            const colon = entry.indexOf(':');
            return colon > 0 && colon < entry.length - 1 && !/\s/.test(entry) ? entry : bad(`${at} must be host:ip`);
        }),
    restartPolicy: (v) => (v === 'no' || v === 'always' || v === 'unless-stopped' || v === 'on-failure' ? v : bad('restartPolicy must be no, always, unless-stopped or on-failure')),
    maxRetries: (v) => whole(v, 'maxRetries', 0, 100),
    memoryBytes: (v) => {
        const n = whole(v, 'memoryBytes', 0, Number.MAX_SAFE_INTEGER);
        return n !== 0 && n < MIN_MEMORY_BYTES ? bad('memory must be at least 6 MB') : n;
    },
    memoryReservationBytes: (v) => whole(v, 'memoryReservationBytes', 0, Number.MAX_SAFE_INTEGER),
    memorySwapBytes: (v) => whole(v, 'memorySwapBytes', -1, Number.MAX_SAFE_INTEGER),
    cpus: (v) => (typeof v === 'number' && Number.isFinite(v) && (v === 0 || (v >= 0.01 && v <= 1024)) ? v : bad('cpus must be 0 (no limit) or a number from 0.01 to 1024')),
    cpuShares: (v) => whole(v, 'cpuShares', 0, 262144),
    cpusetCpus: (v) => (typeof v === 'string' && /^[0-9]+([,-][0-9]+)*$/.test(v) ? v : bad('cpusetCpus must be a list of CPUs such as 0-2 or 0,3')),
    pidsLimit: (v) => whole(v, 'pidsLimit', -1, Number.MAX_SAFE_INTEGER),
    shmSizeBytes: (v) => whole(v, 'shmSizeBytes', 0, Number.MAX_SAFE_INTEGER),
    ulimits: (v) =>
        objects(v, 'ulimits', 50).map((u, i): UlimitSpec => {
            const at = `ulimits[${i}]`;
            only(u, ['name', 'soft', 'hard'], at);
            if (typeof u.name !== 'string' || !/^[a-z]{2,16}$/.test(u.name)) bad(`${at}.name must be a ulimit name such as nofile`);
            return { name: u.name as string, soft: whole(u.soft, `${at}.soft`, -1, Number.MAX_SAFE_INTEGER), hard: whole(u.hard, `${at}.hard`, -1, Number.MAX_SAFE_INTEGER) };
        }),
    healthcheck: (v) => {
        if (!isObject(v)) return bad('healthcheck must be an object');
        only(v, ['test', 'intervalSeconds', 'timeoutSeconds', 'startPeriodSeconds', 'retries'], 'healthcheck');
        const test = list(v.test, 'healthcheck.test', 256, (x, at) => text(x, at, 65536));
        const kind = test[0];
        if (kind !== 'NONE' && kind !== 'CMD' && kind !== 'CMD-SHELL') bad('healthcheck.test must start with NONE, CMD or CMD-SHELL');
        if (kind === 'NONE' && test.length !== 1) bad('healthcheck.test NONE takes no arguments');
        if (kind === 'CMD' && test.length < 2) bad('healthcheck.test CMD needs a command');
        if (kind === 'CMD-SHELL' && test.length !== 2) bad('healthcheck.test CMD-SHELL takes one command line');
        const out: HealthcheckSpec = { test };
        for (const key of ['intervalSeconds', 'timeoutSeconds', 'startPeriodSeconds'] as const) {
            if (v[key] === undefined || v[key] === null) continue;
            const n = v[key];
            if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 86400) bad(`healthcheck.${key} must be a number of seconds from 0 to 86400`);
            out[key] = n as number;
        }
        if (v.retries !== undefined && v.retries !== null) out.retries = whole(v.retries, 'healthcheck.retries', 0, 1000);
        return out;
    },
    stopSignal: (v) => (typeof v === 'string' && /^([0-9]{1,3}|(SIG)?[A-Z0-9+-]{1,32})$/.test(v) ? v : bad('stopSignal must be a signal name such as SIGTERM or a number')),
    stopTimeoutSeconds: (v) => whole(v, 'stopTimeoutSeconds', 0, 2147483647),
    init: (v) => flag(v, 'init'),
    readOnlyRootfs: (v) => flag(v, 'readOnlyRootfs'),
    autoRemove: (v) => flag(v, 'autoRemove'),
    logDriver: (v) => (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v) ? v : bad('logDriver must be a log driver name')),
    logOptions: (v) => stringMap(v, 'logOptions', 50),
    sysctls: (v) => stringMap(v, 'sysctls', 50),
    capAdd: (v) => list(v, 'capAdd', 64, (x, at) => (typeof x === 'string' && /^[A-Za-z_]{1,40}$/.test(x) ? x : bad(`${at} must be a capability name such as NET_ADMIN`))),
    capDrop: (v) => list(v, 'capDrop', 64, (x, at) => (typeof x === 'string' && /^[A-Za-z_]{1,40}$/.test(x) ? x : bad(`${at} must be a capability name such as NET_ADMIN`))),
    privileged: (v) => flag(v, 'privileged'),
    devices: (v) =>
        objects(v, 'devices', 50).map((d, i): DeviceSpec => {
            const at = `devices[${i}]`;
            only(d, ['host', 'container', 'permissions'], at);
            const out: DeviceSpec = { host: text(d.host, `${at}.host`) };
            if (!out.host.startsWith('/')) bad(`${at}.host must be an absolute path`);
            if (d.container !== undefined && d.container !== null) {
                out.container = text(d.container, `${at}.container`);
                if (!out.container.startsWith('/')) bad(`${at}.container must be an absolute path`);
            }
            if (d.permissions !== undefined && d.permissions !== null) out.permissions = typeof d.permissions === 'string' && /^[rwm]{1,3}$/.test(d.permissions) ? d.permissions : bad(`${at}.permissions must be some of r, w and m`);
            return out;
        }),
    securityOpt: (v) => list(v, 'securityOpt', 50, (x, at) => text(x, at, 1024)),
    pidMode: (v) => text(v, 'pidMode', 255),
    ipcMode: (v) => text(v, 'ipcMode', 255),
    usernsMode: (v) => text(v, 'usernsMode', 255),
    cgroupnsMode: (v) => text(v, 'cgroupnsMode', 255),
    platform: (v) => (typeof v === 'string' && /^[a-z0-9]+(\/[a-z0-9_.-]+){1,2}$/.test(v) ? v : bad('platform must be like linux/arm64')),
};

export const SPEC_FIELD_NAMES = Object.keys(FIELDS) as Array<keyof ContainerSpec>;

/** Checks a spec; returns it with only the fields it sets (`null` counts as missing). 400 with the text of the first problem. */
export function validateSpec(raw: unknown): ContainerSpec {
    if (!isObject(raw)) return bad('spec must be an object');
    for (const key of Object.keys(raw)) if (!(key in FIELDS)) bad(`unknown field ${key}`);
    if (raw.image === undefined || raw.image === null) bad('image is required');
    const out: Record<string, unknown> = {};
    for (const key of SPEC_FIELD_NAMES) {
        const value = raw[key];
        if (value === undefined || value === null) continue;
        out[key] = FIELDS[key](value);
    }
    const spec = out as unknown as ContainerSpec;
    if (spec.maxRetries !== undefined && spec.restartPolicy !== 'on-failure') bad('maxRetries only applies to restartPolicy on-failure');
    if (spec.networks?.length) {
        if (isSpecialMode(spec.networkMode)) bad(`networks cannot be set with network mode ${spec.networkMode}`);
        const mode = spec.networkMode;
        if (mode && !NETWORK_BUILTIN_MODES.includes(mode) && !spec.networks.some((n) => n.name === mode)) bad(`networkMode ${mode} must be one of the networks`);
    }
    return spec;
}

// ---------------------------------------------------------------------------------------------------------------
// The rules of the settings
// ---------------------------------------------------------------------------------------------------------------

/** `/a/./b//c/` -> `/a/b/c`, `..` resolved; null for a path that is not absolute or climbs above the root. */
export function normalizeHostPath(path: string): string | null {
    if (!path.startsWith('/')) return null;
    const parts: string[] = [];
    for (const part of path.split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') {
            if (!parts.length) return null;
            parts.pop();
            continue;
        }
        parts.push(part);
    }
    return `/${parts.join('/')}`;
}

export const isUnder = (path: string, root: string): boolean => root === '/' || path === root || path.startsWith(`${root}/`);

/** Whether a bind source is one of the allowed folders or lies under one (compared as text after normalizing). */
export function bindAllowed(source: string, allowed: string[]): boolean {
    const path = normalizeHostPath(source);
    if (path === null) return false;
    return allowed.some((root) => {
        const r = normalizeHostPath(root.trim());
        return r !== null && isUnder(path, r);
    });
}

/** The real path of an existing path, or null. */
function realOf(path: string): string | null {
    try {
        return realpathSync(path);
    } catch {
        return null;
    }
}

/**
 * Compose bind sources and files, on the server's disk: the stack's own folder (when `ownFolder` is given) and `bindMounts` are
 * the allowed roots. An existing source is resolved with its real path (links followed) and must still lie under one; a source
 * that does not exist is allowed only under `bindMounts` (as text), never under the stack folder. The stack folder itself is
 * never a source (`folder`) unless a `bindMounts` root covers it.
 */
export function composeSourceVerdict(source: string, bindMounts: string[], ownFolder?: string): 'ok' | 'outside' | 'folder' {
    const text = normalizeHostPath(source);
    if (text === null) return 'outside';
    const roots = bindMounts.map((r) => normalizeHostPath(r.trim())).filter((r): r is string => r !== null);
    const real = realOf(source);
    if (real === null) return roots.some((r) => isUnder(text, r)) ? 'ok' : 'outside';
    const realRoots = roots.flatMap((r) => [r, realOf(r)]).filter((r): r is string => r !== null);
    const byMounts = realRoots.some((r) => isUnder(real, r));
    if (ownFolder !== undefined && isUnder(text, ownFolder) && isUnder(real, ownFolder)) return real === ownFolder && !byMounts ? 'folder' : 'ok';
    return byMounts ? 'ok' : 'outside';
}

export const composeSourceAllowed = (source: string, bindMounts: string[], ownFolder?: string): boolean => composeSourceVerdict(source, bindMounts, ownFolder) === 'ok';

/** The first bind of a list that lies strictly inside a read-write bind of the same list (so a container could swap a folder another bind uses), as `[inner, outer]`. */
export function nestedBind(binds: Array<{ source: string; readOnly: boolean }>): [string, string] | undefined {
    const paths = binds.map((b) => ({ ...b, path: normalizeHostPath(b.source) ?? b.source }));
    for (const inner of paths) {
        const outer = paths.find((o) => !o.readOnly && o.path !== inner.path && isUnder(inner.path, o.path));
        if (outer) return [inner.source, outer.source];
    }
    return undefined;
}

const bindKey = (m: MountSpec): string => `${normalizeHostPath(m.source ?? '') ?? m.source}\u0000${m.destination}`;

/**
 * The `bindMounts` rule. A bind mount the container already has (same source and destination, not widened from read-only
 * to read-write) is kept without the setting.
 */
export function checkBindMounts(spec: ContainerSpec, allowed: string[], current?: ContainerSpec): void {
    const had = new Map((current?.mounts ?? []).filter((m) => m.type === 'bind').map((m) => [bindKey(m), m]));
    for (const m of spec.mounts ?? []) {
        if (m.type !== 'bind') continue;
        const existing = had.get(bindKey(m));
        if (existing && (m.readOnly === true || existing.readOnly !== true)) continue;
        if (!allowed.some((a) => a.trim())) bad('bind mounts are not allowed (see the bindMounts setting)');
        if (!bindAllowed(m.source!, allowed)) bad(`bind mount ${m.source} is outside the allowed folders`);
    }
    // no bind lies inside the source of a read-write bind of the same container (it could swap that folder)
    const nested = nestedBind((spec.mounts ?? []).filter((m) => m.type === 'bind').map((m) => ({ source: m.source!, readOnly: m.readOnly === true })));
    if (nested) bad(`bind mount ${nested[0]} lies inside the read-write bind ${nested[1]}`);
}

/** The fields of a spec that `allowPrivileged` gates, as set (an empty list when it sets none). */
export function privilegedFields(spec: ContainerSpec): string[] {
    const fields: string[] = [];
    if (spec.privileged === true) fields.push('privileged');
    if (spec.capAdd?.length) fields.push('capAdd');
    if (spec.devices?.length) fields.push('devices');
    if (spec.securityOpt?.length) fields.push('securityOpt');
    for (const f of ['networkMode', 'pidMode', 'ipcMode', 'usernsMode', 'cgroupnsMode'] as const) if (spec[f] === 'host' || (f === 'networkMode' && hostNetworkNamed(spec))) fields.push(f);
    return fields;
}

/** Whether the spec puts the container on the host network: `networkMode` host, or a network named `host` (the engine makes that the mode). */
export const hostNetworkNamed = (spec: ContainerSpec | undefined): boolean => spec?.networkMode === 'host' || (spec?.networks ?? []).some((n) => n.name === 'host');

/** Whether a container (its inspect answer) is privileged or uses a host network, pid, ipc, userns or cgroupns mode. */
export function usesHostPower(inspect: any): boolean {
    const h = inspect?.HostConfig ?? {};
    return h.Privileged === true || ['NetworkMode', 'PidMode', 'IpcMode', 'UsernsMode', 'CgroupnsMode'].some((k) => h[k] === 'host');
}

/** Whether a container (its inspect answer) has any power `allowPrivileged` gates: privileged, added capabilities, devices, security options or a host namespace. */
export function hasGatedPowers(inspect: any): boolean {
    const h = inspect?.HostConfig ?? {};
    const filled = (v: unknown): boolean => Array.isArray(v) && v.length > 0;
    return (
        usesHostPower(inspect) ||
        filled(h.CapAdd) || filled(h.Devices) || filled(h.SecurityOpt) ||
        // what a spec cannot express
        filled(h.DeviceCgroupRules) || filled(h.DeviceRequests) || filled(h.GroupAdd) ||
        h.UTSMode === 'host' ||
        (typeof h.Runtime === 'string' && h.Runtime !== '' && h.Runtime !== 'runc') ||
        (typeof h.CgroupParent === 'string' && h.CgroupParent !== '')
    );
}

/** Whether a container has a bind mount (its inspect answer) that `bindMounts` would not allow. */
export const hasBindOutside = (inspect: any, allowed: string[]): boolean => ((inspect?.Mounts ?? []) as any[]).some((m) => m?.Type === 'bind' && !bindAllowed(String(m.Source ?? ''), allowed));

/** `container:<x>` -> `<x>`. */
export const containerModeRef = (mode: string | undefined): string | undefined => (mode?.startsWith('container:') ? mode.slice('container:'.length) : undefined);

const devKey = (d: DeviceSpec): string => `${d.host}\u0000${d.container ?? d.host}\u0000${d.permissions ?? 'rwm'}`;

/**
 * The `allowPrivileged` rule: the fields that give the container power over the host. An edit keeps a value the container
 * already has; only what it adds is checked.
 */
export function checkPrivileged(spec: ContainerSpec, allowed: boolean, current?: ContainerSpec): void {
    if (allowed) return;
    const refuse = (field: string): never => bad(`${field} needs the allowPrivileged setting`);
    if (spec.privileged === true && current?.privileged !== true) refuse('privileged');
    if (spec.capAdd?.some((c) => !(current?.capAdd ?? []).map((x) => x.toUpperCase()).includes(c.toUpperCase()))) refuse('capAdd');
    if (spec.devices?.some((d) => !(current?.devices ?? []).some((x) => devKey(x) === devKey(d)))) refuse('devices');
    if (spec.securityOpt?.some((o) => !(current?.securityOpt ?? []).includes(o))) refuse('securityOpt');
    // a log driver other than the built-in local ones sends the container's output to a plugin or a remote endpoint
    if (spec.logDriver && !LOG_DRIVERS.has(spec.logDriver) && spec.logDriver !== current?.logDriver) bad(`logDriver ${spec.logDriver} needs the allowPrivileged setting`);
    for (const field of ['networkMode', 'pidMode', 'ipcMode', 'usernsMode', 'cgroupnsMode'] as const) {
        if (field === 'networkMode' ? hostNetworkNamed(spec) && !hostNetworkNamed(current) : spec[field] === 'host' && current?.[field] !== 'host') refuse(field);
    }
}

// ---------------------------------------------------------------------------------------------------------------
// The mapping to the Engine API
// ---------------------------------------------------------------------------------------------------------------

export interface EngineCreate {
    name?: string;
    platform?: string;
    config: Record<string, unknown>;
    hostConfig: Record<string, unknown>;
    /** `NetworkingConfig` for the first network. */
    networking?: { EndpointsConfig: Record<string, unknown> };
    /** The networks connected after the create, before the start. */
    extraNetworks: NetworkSpec[];
}

/** The keys of the engine's `Config` and `HostConfig` a spec expresses (a recreate replaces them, the rest is kept). */
export const CONFIG_KEYS = ['Image', 'Cmd', 'Entrypoint', 'WorkingDir', 'User', 'Hostname', 'Domainname', 'Env', 'Labels', 'Tty', 'OpenStdin', 'AttachStdin', 'ExposedPorts', 'Healthcheck', 'StopSignal', 'StopTimeout'];
export const HOST_CONFIG_KEYS = [
    'PortBindings', 'PublishAllPorts', 'Mounts', 'Binds', 'Tmpfs', 'NetworkMode', 'Dns', 'DnsSearch', 'DnsOptions', 'ExtraHosts', 'RestartPolicy', 'Memory', 'MemoryReservation', 'MemorySwap', 'NanoCpus', 'CpuShares', 'CpusetCpus',
    'PidsLimit', 'ShmSize', 'Ulimits', 'Init', 'ReadonlyRootfs', 'AutoRemove', 'LogConfig', 'Sysctls', 'CapAdd', 'CapDrop', 'Privileged', 'Devices', 'SecurityOpt', 'PidMode', 'IpcMode', 'UsernsMode', 'CgroupnsMode',
];

/** Seconds (fractions allowed) as nanoseconds, rounded down (the product is trimmed first: 0.29 * 1e9 is 289999999.99999994). */
const ns = (seconds: number): number => Math.floor(Number((seconds * 1e9).toFixed(3)));

/** The network a container is created on and the ones connected after: the mode when it names a network, else the first. */
export function networkPlan(spec: ContainerSpec): { mode?: string; first?: NetworkSpec; extra: NetworkSpec[] } {
    const networks = spec.networks ?? [];
    if (!networks.length) return { mode: spec.networkMode, extra: [] };
    const named = spec.networkMode && !NETWORK_BUILTIN_MODES.includes(spec.networkMode) ? networks.find((n) => n.name === spec.networkMode) : undefined;
    const first = named ?? networks[0];
    return { mode: first.name, first, extra: networks.filter((n) => n !== first) };
}

const endpoint = (n: NetworkSpec): Record<string, unknown> => ({
    ...(n.aliases?.length ? { Aliases: n.aliases } : {}),
    ...(n.ipv4Address || n.ipv6Address ? { IPAMConfig: { ...(n.ipv4Address ? { IPv4Address: n.ipv4Address } : {}), ...(n.ipv6Address ? { IPv6Address: n.ipv6Address } : {}) } } : {}),
});

/** The body of the connect call of an extra network. */
export const connectBody = (containerId: string, n: NetworkSpec): Record<string, unknown> => ({ Container: containerId, EndpointConfig: endpoint(n) });

/** `0`, `""`, `false`, `[]` and `{}` mean what leaving the field out means (a pids limit of 0 or -1, a swap of 0 too): they are dropped. */
function withoutDefaults(spec: ContainerSpec): ContainerSpec {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(spec)) {
        const unset = value === false || value === '' || value === 0 || (Array.isArray(value) && value.length === 0) || (isObject(value) && Object.keys(value).length === 0) || (key === 'pidsLimit' && value === -1);
        if (!unset || key === 'image') out[key] = value;
    }
    return out as unknown as ContainerSpec;
}

/** A spec as the engine's create call takes it (section 13, "Engine mapping"): only the fields the spec sets are sent. */
export function mapSpec(given: ContainerSpec): EngineCreate {
    const spec = withoutDefaults(given);
    const config: Record<string, unknown> = { Image: normalizeImageRef(spec.image).ref };
    const set = (target: Record<string, unknown>, key: string, value: unknown) => {
        if (value !== undefined) target[key] = value;
    };
    set(config, 'Cmd', spec.command);
    set(config, 'Entrypoint', spec.entrypoint);
    set(config, 'WorkingDir', spec.workdir);
    set(config, 'User', spec.user);
    set(config, 'Hostname', spec.hostname);
    set(config, 'Domainname', spec.domainname);
    set(config, 'Env', spec.env);
    set(config, 'Labels', spec.labels);
    set(config, 'Tty', spec.tty);
    set(config, 'OpenStdin', spec.openStdin);
    config.AttachStdin = false;
    if (spec.ports?.length) config.ExposedPorts = Object.fromEntries(spec.ports.map((p) => [`${p.private}/${p.type ?? 'tcp'}`, {}]));
    if (spec.healthcheck) {
        const h = spec.healthcheck;
        config.Healthcheck = {
            Test: h.test,
            ...(h.intervalSeconds !== undefined ? { Interval: ns(h.intervalSeconds) } : {}),
            ...(h.timeoutSeconds !== undefined ? { Timeout: ns(h.timeoutSeconds) } : {}),
            ...(h.startPeriodSeconds !== undefined ? { StartPeriod: ns(h.startPeriodSeconds) } : {}),
            ...(h.retries !== undefined ? { Retries: h.retries } : {}),
        };
    }
    set(config, 'StopSignal', spec.stopSignal);
    set(config, 'StopTimeout', spec.stopTimeoutSeconds);

    const host: Record<string, unknown> = {};
    if (spec.ports?.length) {
        const bindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
        for (const p of spec.ports) (bindings[`${p.private}/${p.type ?? 'tcp'}`] ??= []).push({ HostIp: p.ip ?? '', HostPort: p.public ? String(p.public) : '' });
        host.PortBindings = bindings;
    }
    set(host, 'PublishAllPorts', spec.publishAll);
    if (spec.mounts?.length) {
        host.Mounts = spec.mounts.map((m) => ({
            Type: m.type,
            ...(m.type === 'bind' ? { Source: normalizeHostPath(m.source!) ?? m.source } : m.source ? { Source: m.source } : {}),
            Target: m.destination,
            ...(m.readOnly !== undefined ? { ReadOnly: m.readOnly } : {}),
            ...(m.type === 'tmpfs' && m.tmpfsSizeBytes !== undefined ? { TmpfsOptions: { SizeBytes: m.tmpfsSizeBytes } } : {}),
        }));
    }
    const plan = networkPlan(spec);
    set(host, 'NetworkMode', plan.mode);
    set(host, 'Dns', spec.dns);
    set(host, 'DnsSearch', spec.dnsSearch);
    set(host, 'DnsOptions', spec.dnsOptions);
    set(host, 'ExtraHosts', spec.extraHosts);
    if (spec.restartPolicy) host.RestartPolicy = { Name: spec.restartPolicy, ...(spec.restartPolicy === 'on-failure' ? { MaximumRetryCount: spec.maxRetries ?? 0 } : {}) };
    set(host, 'Memory', spec.memoryBytes);
    set(host, 'MemoryReservation', spec.memoryReservationBytes);
    set(host, 'MemorySwap', spec.memorySwapBytes);
    if (spec.cpus !== undefined) host.NanoCpus = Math.round(spec.cpus * 1e9);
    set(host, 'CpuShares', spec.cpuShares);
    set(host, 'CpusetCpus', spec.cpusetCpus);
    set(host, 'PidsLimit', spec.pidsLimit);
    set(host, 'ShmSize', spec.shmSizeBytes);
    if (spec.ulimits) host.Ulimits = spec.ulimits.map((u) => ({ Name: u.name, Soft: u.soft, Hard: u.hard }));
    set(host, 'Init', spec.init);
    set(host, 'ReadonlyRootfs', spec.readOnlyRootfs);
    set(host, 'AutoRemove', spec.autoRemove);
    if (spec.logDriver || spec.logOptions) host.LogConfig = { Type: spec.logDriver ?? 'json-file', Config: spec.logOptions ?? {} };
    set(host, 'Sysctls', spec.sysctls);
    set(host, 'CapAdd', spec.capAdd);
    set(host, 'CapDrop', spec.capDrop);
    set(host, 'Privileged', spec.privileged);
    if (spec.devices) host.Devices = spec.devices.map((d) => ({ PathOnHost: d.host, PathInContainer: d.container ?? d.host, CgroupPermissions: d.permissions ?? 'rwm' }));
    set(host, 'SecurityOpt', spec.securityOpt);
    set(host, 'PidMode', spec.pidMode);
    set(host, 'IpcMode', spec.ipcMode);
    set(host, 'UsernsMode', spec.usernsMode);
    set(host, 'CgroupnsMode', spec.cgroupnsMode);

    return {
        ...(spec.name ? { name: spec.name } : {}),
        ...(spec.platform ? { platform: spec.platform } : {}),
        config,
        hostConfig: host,
        ...(plan.first ? { networking: { EndpointsConfig: { [plan.first.name]: endpoint(plan.first) } } } : {}),
        extraNetworks: plan.extra,
    };
}

/** The create body of a recreate: the container's own configuration with the fields the spec expresses replaced. */
export function recreateBody(inspect: any, mapped: EngineCreate): Record<string, unknown> {
    const drop = (source: Record<string, unknown> | undefined, keys: string[]) => Object.fromEntries(Object.entries(source ?? {}).filter(([k]) => !keys.includes(k)));
    // the compose labels of the old container stay (they are reserved in the spec, so the spec never carries them): a stack still knows its container; not the config hash
    const kept = Object.fromEntries(Object.entries((inspect?.Config?.Labels ?? {}) as Record<string, string>).filter(([k]) => k.startsWith(COMPOSE_LABEL_PREFIX) && k !== COMPOSE_CONFIG_HASH));
    return {
        ...drop(inspect?.Config, CONFIG_KEYS),
        ...mapped.config,
        ...(Object.keys(kept).length ? { Labels: { ...((mapped.config as Record<string, unknown>).Labels as Record<string, string> | undefined), ...kept } } : {}),
        HostConfig: { ...drop(inspect?.HostConfig, HOST_CONFIG_KEYS), ...mapped.hostConfig },
        ...(mapped.networking ? { NetworkingConfig: mapped.networking } : {}),
    };
}

/** The create body of a new container. */
export function createBody(mapped: EngineCreate): Record<string, unknown> {
    return { ...mapped.config, HostConfig: mapped.hostConfig, ...(mapped.networking ? { NetworkingConfig: mapped.networking } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------
// The spec of an existing container
// ---------------------------------------------------------------------------------------------------------------

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const nonEmpty = <T>(a: T[] | null | undefined): T[] | undefined => (Array.isArray(a) && a.length ? a : undefined);
const sizeOf = (option: string | undefined): number | undefined => {
    const m = /(?:^|,)size=(\d+)([kmg]?)b?(?:,|$)/i.exec(option ?? '');
    if (!m) return undefined;
    return Number(m[1]) * ({ '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as Record<string, number>)[m[2].toLowerCase()];
};

/**
 * The configuration of a container (`GET /containers/{id}/json`) as a spec: only the fields that differ from the image's
 * defaults (`imageConfig`, from `GET /images/{id}/json`) or the engine's defaults, the way a person would have written it.
 * Env values are the container's own (use {@link maskSpec} for what is shown).
 */
export function specFromInspect(inspect: any, imageConfig?: any): ContainerSpec {
    const c = inspect?.Config ?? {};
    const h = inspect?.HostConfig ?? {};
    const img = imageConfig ?? {};
    const spec: Record<string, unknown> = {};
    const name = String(inspect?.Name ?? '').replace(/^\//, '');
    if (name) spec.name = name;
    spec.image = String(c.Image ?? '');
    const arr = (a: unknown): string[] => (Array.isArray(a) ? (a as string[]) : []);
    if (!sameJson(arr(c.Cmd), arr(img.Cmd))) spec.command = arr(c.Cmd);
    const entry = arr(c.Entrypoint);
    if (!sameJson(entry, arr(img.Entrypoint))) spec.entrypoint = entry.length ? entry : [''];
    if (c.WorkingDir && c.WorkingDir !== (img.WorkingDir ?? '')) spec.workdir = c.WorkingDir;
    if (c.User && c.User !== (img.User ?? '')) spec.user = c.User;
    const id = String(inspect?.Id ?? '');
    // the engine refuses a host name together with the host's or another container's network
    const sharedNet = isSpecialMode(String(h.NetworkMode ?? '')) && String(h.NetworkMode) !== 'none';
    if (c.Hostname && c.Hostname !== id.slice(0, 12) && !sharedNet) spec.hostname = c.Hostname;
    if (c.Domainname && !sharedNet) spec.domainname = c.Domainname;
    const imageEnv = new Set(arr(img.Env));
    const env = arr(c.Env).filter((e) => !imageEnv.has(e));
    if (env.length) spec.env = env;
    const labels = Object.entries((c.Labels ?? {}) as Record<string, string>)
        .filter(([k, v]) => !k.startsWith(COMPOSE_LABEL_PREFIX) && (img.Labels ?? {})[k] !== v)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (labels.length) spec.labels = Object.fromEntries(labels);
    if (c.Tty === true) spec.tty = true;
    if (c.OpenStdin === true) spec.openStdin = true;

    const ports: PortSpec[] = [];
    for (const [key, bindings] of Object.entries((h.PortBindings ?? {}) as Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>)) {
        const [port, type = 'tcp'] = key.split('/');
        for (const b of bindings ?? [{}]) {
            const publicPort = Number(b.HostPort ?? 0);
            ports.push({
                private: Number(port),
                ...(publicPort > 0 ? { public: publicPort } : {}),
                ...(b.HostIp && b.HostIp !== '0.0.0.0' ? { ip: b.HostIp } : {}),
                ...(type !== 'tcp' ? { type: type as PortType } : {}),
            });
        }
    }
    if (ports.length) spec.ports = ports.sort((a, b) => a.private - b.private || (a.public ?? 0) - (b.public ?? 0) || (a.ip ?? '').localeCompare(b.ip ?? ''));
    if (h.PublishAllPorts === true) spec.publishAll = true;

    const tmpfsSizes = new Map<string, number | undefined>();
    for (const m of (h.Mounts ?? []) as any[]) if (m.Type === 'tmpfs') tmpfsSizes.set(String(m.Target), m.TmpfsOptions?.SizeBytes);
    for (const [dest, options] of Object.entries((h.Tmpfs ?? {}) as Record<string, string>)) if (!tmpfsSizes.has(dest)) tmpfsSizes.set(dest, sizeOf(options));
    const mounts: MountSpec[] = ((inspect?.Mounts ?? []) as any[]).map((m) => {
        const type = m.Type === 'bind' || m.Type === 'tmpfs' ? m.Type : 'volume';
        const size = tmpfsSizes.get(String(m.Destination));
        return {
            type,
            ...(type === 'volume' && m.Name ? { source: String(m.Name) } : type === 'bind' ? { source: String(m.Source ?? '') } : {}),
            destination: String(m.Destination),
            ...(m.RW === false ? { readOnly: true } : {}),
            ...(type === 'tmpfs' && size ? { tmpfsSizeBytes: size } : {}),
        } as MountSpec;
    });
    if (mounts.length) spec.mounts = mounts.sort((a, b) => (a.destination < b.destination ? -1 : a.destination > b.destination ? 1 : 0));

    const mode = String(h.NetworkMode ?? '');
    const attached = Object.entries((inspect?.NetworkSettings?.Networks ?? {}) as Record<string, any>);
    if (mode && mode !== 'default' && mode !== 'bridge') spec.networkMode = mode;
    if (!isSpecialMode(mode)) {
        const shortId = id.slice(0, 12);
        const nets: NetworkSpec[] = attached.map(([n, e]) => ({
            name: n,
            ...(nonEmpty((e.Aliases ?? []).filter((a: string) => a !== shortId)) ? { aliases: (e.Aliases as string[]).filter((a) => a !== shortId) } : {}),
            ...(e.IPAMConfig?.IPv4Address ? { ipv4Address: String(e.IPAMConfig.IPv4Address) } : {}),
            ...(e.IPAMConfig?.IPv6Address ? { ipv6Address: String(e.IPAMConfig.IPv6Address) } : {}),
        }));
        const first = mode && mode !== 'default' ? mode : 'bridge';
        nets.sort((a, b) => (a.name === first ? -1 : b.name === first ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const plain = nets.length === 1 && nets[0].name === first && !nets[0].aliases && !nets[0].ipv4Address && !nets[0].ipv6Address;
        if (nets.length && !plain) spec.networks = nets;
    }
    for (const [key, value] of [['dns', h.Dns], ['dnsSearch', h.DnsSearch], ['dnsOptions', h.DnsOptions], ['extraHosts', h.ExtraHosts]] as const) if (nonEmpty(value)) spec[key] = value;

    const policy = h.RestartPolicy ?? {};
    if (policy.Name && policy.Name !== 'no') {
        spec.restartPolicy = policy.Name;
        if (policy.Name === 'on-failure' && Number(policy.MaximumRetryCount) > 0) spec.maxRetries = Number(policy.MaximumRetryCount);
    }
    if (Number(h.Memory) > 0) spec.memoryBytes = Number(h.Memory);
    if (Number(h.MemoryReservation) > 0) spec.memoryReservationBytes = Number(h.MemoryReservation);
    // an unset swap limit is reported as twice the memory (or 0): not something a person wrote
    if (Number(h.MemorySwap) !== 0 && Number(h.MemorySwap) !== Number(h.Memory) * 2 && h.MemorySwap !== undefined && h.MemorySwap !== null) spec.memorySwapBytes = Number(h.MemorySwap);
    if (Number(h.NanoCpus) > 0) spec.cpus = Number(h.NanoCpus) / 1e9;
    if (Number(h.CpuShares) > 0) spec.cpuShares = Number(h.CpuShares);
    if (h.CpusetCpus) spec.cpusetCpus = String(h.CpusetCpus);
    if (Number(h.PidsLimit) > 0) spec.pidsLimit = Number(h.PidsLimit);
    if (Number(h.ShmSize) > 0 && Number(h.ShmSize) !== DEFAULT_SHM) spec.shmSizeBytes = Number(h.ShmSize);
    if (nonEmpty(h.Ulimits)) spec.ulimits = (h.Ulimits as any[]).map((u) => ({ name: String(u.Name), soft: Number(u.Soft), hard: Number(u.Hard) }));

    const hc = c.Healthcheck;
    if (hc && !sameJson(hc, img.Healthcheck)) {
        const sec = (v: unknown): number | undefined => (Number(v) > 0 ? Number(v) / 1e9 : undefined);
        spec.healthcheck = {
            test: arr(hc.Test),
            ...(sec(hc.Interval) !== undefined ? { intervalSeconds: sec(hc.Interval) } : {}),
            ...(sec(hc.Timeout) !== undefined ? { timeoutSeconds: sec(hc.Timeout) } : {}),
            ...(sec(hc.StartPeriod) !== undefined ? { startPeriodSeconds: sec(hc.StartPeriod) } : {}),
            ...(Number(hc.Retries) > 0 ? { retries: Number(hc.Retries) } : {}),
        };
    }
    if (c.StopSignal && c.StopSignal !== (img.StopSignal ?? '')) spec.stopSignal = c.StopSignal;
    if (c.StopTimeout !== undefined && c.StopTimeout !== null) spec.stopTimeoutSeconds = Number(c.StopTimeout);
    if (h.Init === true) spec.init = true;
    if (h.ReadonlyRootfs === true) spec.readOnlyRootfs = true;
    if (h.AutoRemove === true) spec.autoRemove = true;
    const log = h.LogConfig;
    if (log?.Type && (log.Type !== 'json-file' || Object.keys(log.Config ?? {}).length)) {
        spec.logDriver = String(log.Type);
        if (Object.keys(log.Config ?? {}).length) spec.logOptions = Object.fromEntries(Object.entries(log.Config as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    }
    if (h.Sysctls && Object.keys(h.Sysctls).length) spec.sysctls = h.Sysctls;
    if (nonEmpty(h.CapAdd)) spec.capAdd = h.CapAdd;
    if (nonEmpty(h.CapDrop)) spec.capDrop = h.CapDrop;
    if (h.Privileged === true) spec.privileged = true;
    if (nonEmpty(h.Devices)) {
        spec.devices = (h.Devices as any[]).map((d) => ({
            host: String(d.PathOnHost),
            ...(d.PathInContainer && d.PathInContainer !== d.PathOnHost ? { container: String(d.PathInContainer) } : {}),
            ...(d.CgroupPermissions && d.CgroupPermissions !== 'rwm' ? { permissions: String(d.CgroupPermissions) } : {}),
        }));
    }
    if (nonEmpty(h.SecurityOpt)) spec.securityOpt = h.SecurityOpt;
    if (h.PidMode) spec.pidMode = String(h.PidMode);
    if (h.IpcMode && !['private', 'shareable'].includes(String(h.IpcMode))) spec.ipcMode = String(h.IpcMode);
    if (h.UsernsMode) spec.usernsMode = String(h.UsernsMode);
    if (h.CgroupnsMode && h.CgroupnsMode !== 'private') spec.cgroupnsMode = String(h.CgroupnsMode);
    return orderSpec(spec);
}

/** The spec with its fields in the order of the contract. */
export function orderSpec(spec: Record<string, unknown>): ContainerSpec {
    const out: Record<string, unknown> = {};
    for (const key of SPEC_FIELD_NAMES) if (spec[key] !== undefined) out[key] = spec[key];
    return out as unknown as ContainerSpec;
}

/** The spec as shown: secret-like env values replaced by the mask. */
export function maskSpec(spec: ContainerSpec): ContainerSpec {
    return spec.env ? { ...spec, env: spec.env.map(maskEnv) } : spec;
}

/**
 * `NAME=••••••` sent back keeps the container's value; a name the container does not have is 400. Returns the spec with
 * the real values.
 */
export function resolveMasked(spec: ContainerSpec, currentEnv: string[]): ContainerSpec {
    if (!spec.env) return spec;
    const env = spec.env.map((entry) => {
        const eq = entry.indexOf('=');
        if (eq < 1 || entry.slice(eq + 1) !== MASK) return entry;
        const name = entry.slice(0, eq);
        const own = currentEnv.find((e) => e.startsWith(`${name}=`));
        return own ?? bad(`env ${name} has no value to keep`);
    });
    return { ...spec, env };
}

// ---------------------------------------------------------------------------------------------------------------
// Comparing specs
// ---------------------------------------------------------------------------------------------------------------

const stable = (value: unknown): string =>
    JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v));

const empty = (v: unknown): boolean => v === undefined || v === null || v === false || (Array.isArray(v) && v.length === 0) || (isObject(v) && Object.keys(v).length === 0);

/** The spec in a form where two ways of writing the same configuration are equal (defaults dropped, set-like lists sorted). */
export function canonicalSpec(spec: ContainerSpec): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const s: Record<string, unknown> = { ...spec };
    s.image = normalizeImageRef(spec.image).ref;
    delete s.platform;
    if (s.networkMode === 'bridge' || s.networkMode === 'default') delete s.networkMode;
    if (s.restartPolicy === 'no') delete s.restartPolicy;
    if (s.maxRetries === 0) delete s.maxRetries;
    for (const key of ['memoryBytes', 'memoryReservationBytes', 'memorySwapBytes', 'cpus', 'cpuShares', 'pidsLimit', 'shmSizeBytes']) if (!s[key] || (key === 'pidsLimit' && (s[key] as number) < 0)) delete s[key];
    if (s.shmSizeBytes === DEFAULT_SHM) delete s.shmSizeBytes;
    if (s.cpusetCpus === '') delete s.cpusetCpus;
    if (spec.env) s.env = [...spec.env].sort();
    for (const key of ['capAdd', 'capDrop', 'dns', 'dnsSearch', 'dnsOptions', 'extraHosts', 'securityOpt']) if (Array.isArray(s[key])) s[key] = [...(s[key] as string[])].sort();
    if (spec.capAdd) s.capAdd = [...spec.capAdd].map((c) => c.toUpperCase()).sort();
    if (spec.capDrop) s.capDrop = [...spec.capDrop].map((c) => c.toUpperCase()).sort();
    if (spec.ports) {
        s.ports = spec.ports
            .map((p) => ({ private: p.private, ...(p.public ? { public: p.public } : {}), ...(p.ip && p.ip !== '0.0.0.0' ? { ip: p.ip } : {}), ...(p.type && p.type !== 'tcp' ? { type: p.type } : {}) }))
            .sort((a, b) => stable(a).localeCompare(stable(b)));
    }
    if (spec.mounts) {
        s.mounts = spec.mounts
            .map((m) => ({ type: m.type, ...(m.source ? { source: m.type === 'bind' ? (normalizeHostPath(m.source) ?? m.source) : m.source } : {}), destination: m.destination, ...(m.readOnly ? { readOnly: true } : {}), ...(m.tmpfsSizeBytes ? { tmpfsSizeBytes: m.tmpfsSizeBytes } : {}) }))
            .sort((a, b) => (a.destination < b.destination ? -1 : 1));
    }
    if (spec.networks?.length) {
        const plan = networkPlan(spec);
        const nets = spec.networks
            .map((n) => ({ name: n.name, ...(n.aliases?.length ? { aliases: [...n.aliases].sort() } : {}), ...(n.ipv4Address ? { ipv4Address: n.ipv4Address } : {}), ...(n.ipv6Address ? { ipv6Address: n.ipv6Address } : {}) }))
            .sort((a, b) => (a.name === plan.first?.name ? -1 : b.name === plan.first?.name ? 1 : a.name < b.name ? -1 : 1));
        // one plain network is what the network mode says; the first network is the mode
        const plain = nets.length === 1 && Object.keys(nets[0]).length === 1;
        if (plan.mode === 'bridge') delete s.networkMode;
        else s.networkMode = plan.mode;
        if (plain) delete s.networks;
        else s.networks = nets;
    }
    if (spec.ulimits) s.ulimits = [...spec.ulimits].sort((a, b) => (a.name < b.name ? -1 : 1));
    if (spec.devices) s.devices = spec.devices.map((d) => ({ host: d.host, container: d.container ?? d.host, permissions: d.permissions ?? 'rwm' })).sort((a, b) => (a.host < b.host ? -1 : 1));
    if (spec.logDriver === 'json-file' && !Object.keys(spec.logOptions ?? {}).length) {
        delete s.logDriver;
        delete s.logOptions;
    }
    for (const [key, value] of Object.entries(s)) if (!empty(value) && !(key === 'cpus' && value === 0)) out[key] = value;
    return out;
}

/** The names of the fields whose value differs between two specs. */
export function changedFields(next: ContainerSpec, current: ContainerSpec): string[] {
    const a = canonicalSpec(next);
    const b = canonicalSpec(current);
    return Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).filter((k) => stable(a[k]) !== stable(b[k])).sort();
}

/**
 * Whether an edit that changes only {@link IN_PLACE_FIELDS} can be applied in place. Removing a limit cannot: the
 * engine's update reads 0 and '' as "unchanged" (only a pids limit has -1 and a restart policy a name for "none").
 */
export function removesLimit(next: ContainerSpec, current: ContainerSpec): boolean {
    for (const key of ['memoryBytes', 'memoryReservationBytes', 'memorySwapBytes', 'cpus', 'cpuShares', 'cpusetCpus'] as const) {
        if (current[key] && !next[key]) return true;
    }
    return false;
}

/** The body of the engine's update call for the in-place fields that differ. */
export function updateBody(next: ContainerSpec, current: ContainerSpec): Record<string, unknown> {
    const changed = new Set(changedFields(next, current));
    const body: Record<string, unknown> = {};
    if (changed.has('restartPolicy') || changed.has('maxRetries')) {
        const policy = next.restartPolicy ?? 'no';
        body.RestartPolicy = { Name: policy, MaximumRetryCount: policy === 'on-failure' ? (next.maxRetries ?? 0) : 0 };
    }
    if (changed.has('memoryBytes')) body.Memory = next.memoryBytes ?? 0;
    if (changed.has('memoryReservationBytes')) body.MemoryReservation = next.memoryReservationBytes ?? 0;
    if (changed.has('memorySwapBytes')) body.MemorySwap = next.memorySwapBytes ?? 0;
    if (changed.has('cpus')) body.NanoCpus = Math.round((next.cpus ?? 0) * 1e9);
    if (changed.has('cpuShares')) body.CpuShares = next.cpuShares ?? 0;
    if (changed.has('cpusetCpus')) body.CpusetCpus = next.cpusetCpus ?? '';
    if (changed.has('pidsLimit')) body.PidsLimit = next.pidsLimit && next.pidsLimit > 0 ? next.pidsLimit : -1;
    return body;
}
