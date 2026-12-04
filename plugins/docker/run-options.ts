/**
 * The options of `docker run`, `docker create` and `docker update` (section 13), read from the raw command line as the
 * Docker CLI spells them. Pure: it turns words into a (not yet validated) ContainerSpec; the service validates it.
 */
import { DockerError } from './engine';
import type { PullPolicy } from './service';
import type { ContainerSpec, MountSpec, PortSpec } from './containers';

const bad = (text: string): never => {
    throw new DockerError(400, text);
};

/** `512m`, `1g`, `100k`, `2048` -> bytes (1024-based, units b k m g); `-1` is allowed where the caller says so. */
export function parseSize(text: string, allowUnlimited = false): number {
    if (allowUnlimited && text === '-1') return -1;
    const m = /^(\d+(?:\.\d+)?)([bkmg]?)b?$/i.exec(text.trim());
    if (!m) return bad(`invalid size ${text} (use b, k, m or g, for example 512m)`);
    return Math.round(Number(m[1]) * ({ '': 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as Record<string, number>)[m[2].toLowerCase()]);
}

/** `500ms`, `30s`, `5m`, `1h` and Go's compound form (`1m30s`, `1h2m`) -> seconds. */
export function parseDuration(text: string): number {
    const value = text.trim();
    if (value === '0') return 0;
    const units = { ms: 0.001, s: 1, m: 60, h: 3600 } as Record<string, number>;
    const part = /(\d+(?:\.\d+)?)(ms|s|m|h)/y;
    let total = 0;
    let at = 0;
    while (at < value.length) {
        part.lastIndex = at;
        const m = part.exec(value);
        if (!m) return bad(`invalid duration ${text} (use ms, s, m or h, for example 30s or 1m30s)`);
        total += Number(m[1]) * units[m[2]];
        at = part.lastIndex;
    }
    return value ? total : bad(`invalid duration ${text} (use ms, s, m or h, for example 30s or 1m30s)`);
}

function count(text: string, name: string): number {
    return /^-?\d+$/.test(text.trim()) ? Number(text) : bad(`${name} must be a whole number`);
}

function decimal(text: string, name: string): number {
    const n = Number(text);
    return text.trim() !== '' && Number.isFinite(n) ? n : bad(`${name} must be a number`);
}

/** `[ip:][public:]private[/proto]`, the ip of IPv6 in brackets. */
export function parsePublish(text: string): PortSpec {
    let rest = text;
    let type: string | undefined;
    const slash = rest.lastIndexOf('/');
    if (slash >= 0) {
        type = rest.slice(slash + 1);
        rest = rest.slice(0, slash);
    }
    let ip: string | undefined;
    if (rest.startsWith('[')) {
        const end = rest.indexOf(']');
        if (end < 0 || rest[end + 1] !== ':') return bad(`invalid publish ${text}`);
        ip = rest.slice(1, end);
        rest = rest.slice(end + 2);
    }
    const parts = rest.split(':');
    if (parts.length > 3 || (ip !== undefined && parts.length > 2) || (ip === undefined && parts.length === 3 && !parts[0])) return bad(`invalid publish ${text}`);
    if (ip === undefined && parts.length === 3) ip = parts.shift();
    const port = (s: string): number => (/^\d+$/.test(s) ? Number(s) : bad(`invalid publish ${text}`));
    const privatePort = port(parts[parts.length - 1]);
    const out: PortSpec = { private: privatePort };
    if (parts.length === 2 && parts[0] !== '') out.public = port(parts[0]);
    if (ip) out.ip = ip;
    if (type) out.type = type as PortSpec['type'];
    return out;
}

/** `source:destination[:ro]` (a source starting with `/` is a bind, else a volume name) or just `destination` (anonymous volume). */
export function parseVolume(text: string): MountSpec {
    const parts = text.split(':');
    if (parts.length > 3) return bad(`invalid volume ${text}`);
    if (parts.length === 1) return { type: 'volume', destination: parts[0] };
    const [source, destination, options] = parts;
    if (!source) return bad(`invalid volume ${text}`);
    const mount: MountSpec = { type: source.startsWith('/') ? 'bind' : 'volume', source, destination };
    for (const o of options ? options.split(',') : []) {
        if (o === 'ro') mount.readOnly = true;
        else if (o !== 'rw') bad(`unknown volume option ${o}`);
    }
    return mount;
}

/** `type=bind,source=/a,target=/b,readonly` */
export function parseMount(text: string): MountSpec {
    const mount: Record<string, unknown> = { type: 'volume' };
    for (const part of text.split(',')) {
        const eq = part.indexOf('=');
        const key = eq < 0 ? part : part.slice(0, eq);
        const value = eq < 0 ? undefined : part.slice(eq + 1);
        if (key === 'type') mount.type = value;
        else if (key === 'source' || key === 'src') mount.source = value;
        else if (key === 'target' || key === 'destination' || key === 'dst') mount.destination = value;
        else if (key === 'readonly' || key === 'ro') mount.readOnly = value === undefined || value === 'true' || value === '1';
        else if (key === 'tmpfs-size') mount.tmpfsSizeBytes = parseSize(value ?? '');
        else return bad(`unknown mount option ${key}`);
    }
    return mount as unknown as MountSpec;
}

/** `restart` value: `no`, `always`, `unless-stopped`, `on-failure[:n]`. */
export function parseRestart(text: string): { restartPolicy: ContainerSpec['restartPolicy']; maxRetries?: number } {
    const [name, retries, extra] = text.split(':');
    if (!['no', 'always', 'unless-stopped', 'on-failure'].includes(name) || extra !== undefined) return bad(`invalid restart policy ${text}`);
    if (retries !== undefined && name !== 'on-failure') return bad('a retry count only applies to the on-failure restart policy');
    return { restartPolicy: name as ContainerSpec['restartPolicy'], ...(retries !== undefined ? { maxRetries: count(retries, 'the restart retry count') } : {}) };
}

function keyValue(text: string, what: string): [string, string] {
    const eq = text.indexOf('=');
    return eq < 0 ? [text, ''] : eq === 0 ? bad(`invalid ${what} ${text}`) : [text.slice(0, eq), text.slice(eq + 1)];
}

interface State {
    spec: Record<string, any>;
    networks: string[];
    aliases: string[];
    ipv4?: string;
    ipv6?: string;
    health: { cmd?: string; none?: boolean; interval?: number; timeout?: number; startPeriod?: number; retries?: number };
    pull?: PullPolicy;
    host?: string;
    positionals: string[];
}

type Value = string | boolean;
interface OptionDef {
    /** Long name without the dashes. */
    name: string;
    short?: string;
    /** A flag, one value, or a value that may repeat. */
    kind: 'bool' | 'value';
    /** Only `docker run` and `docker create` have it (the options of `docker update` are a few). */
    run?: boolean;
    apply(s: State, v: string): void;
}

const push = (s: State, key: string, value: unknown) => ((s.spec[key] ??= []) as unknown[]).push(value);
const set = (key: string, f: (v: string) => unknown = (v) => v) => (s: State, v: string) => void (s.spec[key] = f(v));
const flag = (key: string) => (s: State) => void (s.spec[key] = true);
const add = (key: string, f: (v: string) => unknown = (v) => v) => (s: State, v: string) => push(s, key, f(v));

const OPTIONS: OptionDef[] = [
    { name: 'host', kind: 'value', apply: (s, v) => void (s.host = v) },
    { name: 'name', kind: 'value', run: true, apply: set('name') },
    { name: 'publish', short: 'p', kind: 'value', run: true, apply: add('ports', parsePublish) },
    { name: 'publish-all', short: 'P', kind: 'bool', run: true, apply: flag('publishAll') },
    { name: 'env', short: 'e', kind: 'value', run: true, apply: add('env') },
    { name: 'env-file', kind: 'value', run: true, apply: () => bad('--env-file is not supported') },
    {
        name: 'label',
        short: 'l',
        kind: 'value',
        run: true,
        apply: (s, v) => {
            const [key, value] = keyValue(v, 'label');
            (s.spec.labels ??= {})[key] = value;
        },
    },
    { name: 'volume', short: 'v', kind: 'value', run: true, apply: add('mounts', parseVolume) },
    { name: 'mount', kind: 'value', run: true, apply: add('mounts', parseMount) },
    {
        name: 'tmpfs',
        kind: 'value',
        run: true,
        apply: (s, v) => {
            const colon = v.indexOf(':');
            const mount: MountSpec = { type: 'tmpfs', destination: colon < 0 ? v : v.slice(0, colon) };
            for (const o of colon < 0 ? [] : v.slice(colon + 1).split(',')) {
                const [key, value] = keyValue(o, 'tmpfs option');
                if (key !== 'size') bad(`unknown tmpfs option ${key}`);
                mount.tmpfsSizeBytes = parseSize(value);
            }
            push(s, 'mounts', mount);
        },
    },
    { name: 'network', kind: 'value', run: true, apply: (s, v) => void s.networks.push(v) },
    { name: 'network-alias', kind: 'value', run: true, apply: (s, v) => void s.aliases.push(v) },
    { name: 'ip', kind: 'value', run: true, apply: (s, v) => void (s.ipv4 = v) },
    { name: 'ip6', kind: 'value', run: true, apply: (s, v) => void (s.ipv6 = v) },
    { name: 'dns', kind: 'value', run: true, apply: add('dns') },
    { name: 'dns-search', kind: 'value', run: true, apply: add('dnsSearch') },
    { name: 'dns-option', kind: 'value', run: true, apply: add('dnsOptions') },
    { name: 'add-host', kind: 'value', run: true, apply: add('extraHosts') },
    { name: 'restart', kind: 'value', apply: (s, v) => void Object.assign(s.spec, parseRestart(v)) },
    { name: 'memory', short: 'm', kind: 'value', apply: set('memoryBytes', (v) => parseSize(v)) },
    { name: 'memory-reservation', kind: 'value', apply: set('memoryReservationBytes', (v) => parseSize(v)) },
    { name: 'memory-swap', kind: 'value', apply: set('memorySwapBytes', (v) => parseSize(v, true)) },
    { name: 'cpus', kind: 'value', apply: set('cpus', (v) => decimal(v, '--cpus')) },
    { name: 'cpu-shares', kind: 'value', apply: set('cpuShares', (v) => count(v, '--cpu-shares')) },
    { name: 'cpuset-cpus', kind: 'value', apply: set('cpusetCpus') },
    { name: 'pids-limit', kind: 'value', apply: set('pidsLimit', (v) => count(v, '--pids-limit')) },
    { name: 'shm-size', kind: 'value', run: true, apply: set('shmSizeBytes', (v) => parseSize(v)) },
    {
        name: 'ulimit',
        kind: 'value',
        run: true,
        apply: (s, v) => {
            const [name, limit] = keyValue(v, 'ulimit');
            const [soft, hard = soft] = limit.split(':');
            push(s, 'ulimits', { name, soft: count(soft, '--ulimit'), hard: count(hard, '--ulimit') });
        },
    },
    { name: 'health-cmd', kind: 'value', run: true, apply: (s, v) => void (s.health.cmd = v) },
    { name: 'health-interval', kind: 'value', run: true, apply: (s, v) => void (s.health.interval = parseDuration(v)) },
    { name: 'health-timeout', kind: 'value', run: true, apply: (s, v) => void (s.health.timeout = parseDuration(v)) },
    { name: 'health-start-period', kind: 'value', run: true, apply: (s, v) => void (s.health.startPeriod = parseDuration(v)) },
    { name: 'health-retries', kind: 'value', run: true, apply: (s, v) => void (s.health.retries = count(v, '--health-retries')) },
    { name: 'no-healthcheck', kind: 'bool', run: true, apply: (s) => void (s.health.none = true) },
    { name: 'stop-signal', kind: 'value', run: true, apply: set('stopSignal') },
    { name: 'stop-timeout', kind: 'value', run: true, apply: set('stopTimeoutSeconds', (v) => count(v, '--stop-timeout')) },
    { name: 'init', kind: 'bool', run: true, apply: flag('init') },
    { name: 'read-only', kind: 'bool', run: true, apply: flag('readOnlyRootfs') },
    { name: 'rm', kind: 'bool', run: true, apply: flag('autoRemove') },
    { name: 'log-driver', kind: 'value', run: true, apply: set('logDriver') },
    {
        name: 'log-opt',
        kind: 'value',
        run: true,
        apply: (s, v) => {
            const [key, value] = keyValue(v, 'log option');
            (s.spec.logOptions ??= {})[key] = value;
        },
    },
    {
        name: 'sysctl',
        kind: 'value',
        run: true,
        apply: (s, v) => {
            const [key, value] = keyValue(v, 'sysctl');
            (s.spec.sysctls ??= {})[key] = value;
        },
    },
    { name: 'cap-add', kind: 'value', run: true, apply: add('capAdd') },
    { name: 'cap-drop', kind: 'value', run: true, apply: add('capDrop') },
    { name: 'privileged', kind: 'bool', run: true, apply: flag('privileged') },
    {
        name: 'device',
        kind: 'value',
        run: true,
        apply: (s, v) => {
            const [host, container, permissions, extra] = v.split(':');
            if (!host || extra !== undefined) bad(`invalid device ${v}`);
            push(s, 'devices', { host, ...(container ? { container } : {}), ...(permissions ? { permissions } : {}) });
        },
    },
    { name: 'security-opt', kind: 'value', run: true, apply: add('securityOpt') },
    { name: 'pid', kind: 'value', run: true, apply: set('pidMode') },
    { name: 'ipc', kind: 'value', run: true, apply: set('ipcMode') },
    { name: 'userns', kind: 'value', run: true, apply: set('usernsMode') },
    { name: 'cgroupns', kind: 'value', run: true, apply: set('cgroupnsMode') },
    { name: 'platform', kind: 'value', run: true, apply: set('platform') },
    { name: 'workdir', short: 'w', kind: 'value', run: true, apply: set('workdir') },
    { name: 'user', short: 'u', kind: 'value', run: true, apply: set('user') },
    { name: 'hostname', short: 'h', kind: 'value', run: true, apply: set('hostname') },
    { name: 'domainname', kind: 'value', run: true, apply: set('domainname') },
    { name: 'entrypoint', kind: 'value', run: true, apply: set('entrypoint', (v) => [v]) },
    { name: 'tty', short: 't', kind: 'bool', run: true, apply: flag('tty') },
    { name: 'interactive', short: 'i', kind: 'bool', run: true, apply: flag('openStdin') },
    { name: 'detach', short: 'd', kind: 'bool', run: true, apply: () => undefined },
    {
        name: 'pull',
        kind: 'value',
        run: true,
        apply: (s, v) => {
            if (v !== 'missing' && v !== 'always' && v !== 'never') bad('--pull must be missing, always or never');
            s.pull = v as PullPolicy;
        },
    },
];

/** The long names of the options of `docker run` and `docker create` (for the command's parameter list). */
export const RUN_OPTION_NAMES: Array<{ name: string; short?: string; kind: 'bool' | 'value' }> = OPTIONS.filter((o) => o.run || o.name === 'host' || o.name === 'restart' || o.name === 'memory').map((o) => ({ name: o.name, short: o.short, kind: o.kind }));

const byLong = new Map(OPTIONS.map((o) => [o.name, o]));
const byShort = new Map(OPTIONS.filter((o) => o.short).map((o) => [o.short!, o]));

export interface ParsedLine {
    host?: string;
    spec: Partial<ContainerSpec>;
    pull?: PullPolicy;
    /** Words that are not options: for `run` and `create` the image and the command; for `update` the containers. */
    positionals: string[];
    /** Whether any option was given. */
    options: number;
}

/**
 * Reads the words after the sub-command. `run` and `create` stop reading options at the first word that is not one (the
 * image: everything after it is the command, as in Docker); `update` reads options anywhere and returns the other words.
 * `allowed` limits the options (`update` has a few).
 */
export function parseOptions(words: string[], mode: 'run' | 'update'): ParsedLine {
    const s: State = { spec: {}, networks: [], aliases: [], health: {}, positionals: [] };
    let options = 0;
    const usable = (o: OptionDef | undefined, typed: string): OptionDef => {
        if (!o || (mode === 'update' && o.run)) return bad(`unknown option ${typed}`);
        return o;
    };
    let i = 0;
    for (; i < words.length; i++) {
        const w = words[i];
        if (w === '--') {
            i++;
            break;
        }
        if (w.startsWith('--')) {
            const eq = w.indexOf('=');
            const typed = eq < 0 ? w : w.slice(0, eq);
            const def = usable(byLong.get(typed.slice(2)), typed);
            let value: string;
            if (def.kind === 'bool') {
                const given = eq < 0 ? 'true' : w.slice(eq + 1);
                if (given === 'false') continue;
                if (given !== 'true') bad(`option ${typed} takes no value`);
                value = '';
            } else if (eq >= 0) {
                value = w.slice(eq + 1);
            } else {
                if (i + 1 >= words.length) return bad(`option ${typed} needs a value`);
                value = words[++i];
            }
            def.apply(s, value);
            options++;
            continue;
        }
        if (w.startsWith('-') && w.length > 1) {
            for (let k = 1; k < w.length; k++) {
                const typed = `-${w[k]}`;
                const def = usable(byShort.get(w[k]), typed);
                if (def.kind === 'bool') {
                    def.apply(s, '');
                    options++;
                    continue;
                }
                let value = w.slice(k + 1).replace(/^=/, '');
                if (!value) {
                    if (i + 1 >= words.length) return bad(`option ${typed} needs a value`);
                    value = words[++i];
                }
                def.apply(s, value);
                options++;
                break;
            }
            continue;
        }
        if (mode === 'run') break; // the image
        s.positionals.push(w);
    }
    const rest = words.slice(i);
    const positionals = mode === 'run' ? rest : [...s.positionals, ...rest];
    const spec = s.spec;

    // networks: the first one is the mode or the first network
    if (s.networks.length) {
        const [first] = s.networks;
        if (first === 'host' || first === 'none' || first.startsWith('container:')) {
            spec.networkMode = first;
            if (s.networks.length > 1) spec.networks = s.networks.slice(1).map((name) => ({ name })); // refused by the spec check
        } else if (s.networks.length === 1 && (first === 'bridge' || first === 'default')) {
            spec.networkMode = first;
        } else {
            spec.networks = s.networks.map((name) => ({ name }));
        }
    }
    if (s.aliases.length || s.ipv4 || s.ipv6) {
        const first = spec.networks?.[0];
        if (!first) bad('--network-alias, --ip and --ip6 need a network (--network <name>)');
        if (s.aliases.length) first.aliases = s.aliases;
        if (s.ipv4) first.ipv4Address = s.ipv4;
        if (s.ipv6) first.ipv6Address = s.ipv6;
    }
    // health check
    const h = s.health;
    if (h.none) {
        if (h.cmd !== undefined || h.interval !== undefined || h.timeout !== undefined || h.startPeriod !== undefined || h.retries !== undefined) bad('--no-healthcheck cannot be combined with the other --health options');
        spec.healthcheck = { test: ['NONE'] };
    } else if (h.cmd !== undefined || h.interval !== undefined || h.timeout !== undefined || h.startPeriod !== undefined || h.retries !== undefined) {
        if (h.cmd === undefined) bad('the --health options need --health-cmd');
        spec.healthcheck = {
            test: ['CMD-SHELL', h.cmd],
            ...(h.interval !== undefined ? { intervalSeconds: h.interval } : {}),
            ...(h.timeout !== undefined ? { timeoutSeconds: h.timeout } : {}),
            ...(h.startPeriod !== undefined ? { startPeriodSeconds: h.startPeriod } : {}),
            ...(h.retries !== undefined ? { retries: h.retries } : {}),
        };
    }
    return { ...(s.host ? { host: s.host } : {}), spec: spec as Partial<ContainerSpec>, ...(s.pull ? { pull: s.pull } : {}), positionals, options };
}

/**
 * The words after `docker [--host x] <verb>` of a raw command line, plus the host given before the verb. Without the verb
 * in the line the whole list is returned as it is.
 */
export function wordsAfterVerb(tokens: string[], verb: string): { host?: string; words: string[] } {
    let host: string | undefined;
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === verb) return { host, words: tokens.slice(i + 1) };
        const m = /^--host(?:=(.*))?$/.exec(t);
        if (m) {
            host = m[1] ?? tokens[i + 1];
            if (m[1] === undefined) i++;
        }
    }
    return { host, words: tokens.slice(1) };
}
