/**
 * The compose allow-lists (third review): a list of forbidden compose fields never ends, so a file is checked against the keys
 * that are allowed; anything else needs `allowPrivileged`. These checks read the JSON `compose config --format json` printed and
 * need no engine; the rules that need the engine (container modes, volumes, names) stay in the service.
 */
import { DockerError } from './engine';

export const TOP_LEVEL_KEYS = new Set(['name', 'services', 'networks', 'volumes', 'secrets', 'configs']);

export const SERVICE_KEYS = new Set([
    'annotations', 'attach', 'build', 'blkio_config', 'cap_drop', 'command', 'configs', 'container_name', 'cpu_count', 'cpu_percent', 'cpu_period', 'cpu_quota',
    'cpu_rt_period', 'cpu_rt_runtime', 'cpu_shares', 'cpus', 'cpuset', 'depends_on', 'deploy', 'dns', 'dns_opt', 'dns_search', 'domainname', 'entrypoint',
    'environment', 'expose', 'external_links', 'extra_hosts', 'healthcheck', 'hostname', 'image', 'init', 'ipc', 'labels', 'links', 'logging',
    'mac_address', 'mem_limit', 'mem_reservation', 'mem_swappiness', 'memswap_limit', 'network_mode', 'networks', 'oom_score_adj', 'pid', 'pids_limit', 'platform',
    'ports', 'post_start', 'pre_stop', 'pull_policy', 'read_only', 'restart', 'scale', 'secrets', 'shm_size', 'stdin_open', 'stop_grace_period', 'stop_signal',
    'sysctls', 'tmpfs', 'tty', 'ulimits', 'user', 'volumes', 'volumes_from', 'working_dir', 'profiles', 'env_file', 'label_file',
]);

/** The log drivers that are free: their options are free too. */
export const LOG_DRIVERS = new Set(['json-file', 'local', 'journald', 'none']);

export const DEPLOY_KEYS = new Set(['resources', 'replicas', 'restart_policy', 'labels', 'mode', 'update_config', 'rollback_config', 'placement']);

export const BUILD_KEYS = new Set(['context', 'dockerfile', 'dockerfile_inline', 'args', 'target', 'labels', 'tags', 'shm_size', 'extra_hosts', 'platforms', 'pull', 'no_cache', 'additional_contexts']);

const NETWORK_KEYS = new Set(['name', 'external', 'labels', 'attachable', 'internal', 'enable_ipv6', 'ipam', 'driver']);
const IPAM_CONFIG_KEYS = new Set(['subnet', 'gateway', 'ip_range']);
const VOLUME_KEYS = new Set(['name', 'external', 'labels', 'driver']);

/** `x-…` entries are compose's own extension fields: they are inert, so they are not checked. */
const extension = (key: string): boolean => key.startsWith('x-');

/** An absent value: compose prints `null` for fields it has no value for. */
const absent = (value: unknown): boolean => value === null || value === undefined;

/** The first line of a compose message, at most 300 characters (a parse error quotes as little of a file as possible). */
export function firstLine(text: string, max = 300): string {
    const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
    return line.slice(0, max);
}

/** `2.23.3` / `v5.7.1` / `Docker Compose version v2.24.0` -> [major, minor]; null when it has no version. */
export function composeVersionOf(text: string | undefined): [number, number] | null {
    const m = /(\d+)\.(\d+)/.exec(text ?? '');
    return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Whether a compose version is older than 2.24 (the first with `config --no-env-resolution`); an unknown version is not. */
export function composeTooOld(text: string | undefined): boolean {
    const v = composeVersionOf(text);
    return v !== null && (v[0] < 2 || (v[0] === 2 && v[1] < 24));
}

const needs = (at: string, key: string): never => {
    throw new DockerError(400, `${at}${key} needs the allowPrivileged setting`);
};

/** The top-level keys of the file: anything but `name`, `services`, `networks`, `volumes`, `secrets` and `configs` is 400 `<key> is not supported`. */
export function checkTopLevelKeys(config: any, allowPrivileged: boolean): void {
    if (allowPrivileged) return;
    for (const key of Object.keys(config ?? {})) {
        if (!TOP_LEVEL_KEYS.has(key) && !extension(key)) throw new DockerError(400, `${key} is not supported`);
    }
}

/** The keys of one service (and of its `deploy` and hooks): every key outside the allowed ones is 400 `service <s>: <key> needs the allowPrivileged setting`. */
export function checkServiceKeys(service: string, def: any, allowPrivileged: boolean): void {
    if (allowPrivileged) return;
    const at = `service ${service}: `;
    for (const [key, value] of Object.entries(def ?? {})) {
        if (extension(key)) continue;
        if (!SERVICE_KEYS.has(key)) {
            if (absent(value)) continue;
            needs(at, key);
        }
    }
    const deploy = def?.deploy;
    if (deploy && typeof deploy === 'object') {
        for (const [key, value] of Object.entries(deploy)) {
            if (!DEPLOY_KEYS.has(key) && !absent(value) && !extension(key)) needs(at, `deploy.${key}`);
        }
        if (deploy.mode !== undefined && deploy.mode !== null && deploy.mode !== 'replicated' && deploy.mode !== 'global') needs(at, 'deploy.mode');
        const resources = deploy.resources;
        if (resources && typeof resources === 'object') {
            for (const [key, value] of Object.entries(resources)) if (key !== 'limits' && key !== 'reservations' && !absent(value)) needs(at, `deploy.resources.${key}`);
            const devices = resources.reservations?.devices;
            if (Array.isArray(devices) && devices.length) needs(at, 'deploy.resources.reservations.devices');
        }
    }
    const driver = def?.logging?.driver;
    if (typeof driver === 'string' && driver && !LOG_DRIVERS.has(driver)) throw new DockerError(400, `${at}logging driver ${driver} needs the allowPrivileged setting`);
    const annotations = def?.annotations;
    const keys = Array.isArray(annotations) ? annotations.map((a) => String(a).split('=')[0]) : annotations && typeof annotations === 'object' ? Object.keys(annotations) : [];
    const risky = keys.find((k) => k.startsWith('run.oci.') || k.startsWith('io.containerd.'));
    if (risky) throw new DockerError(400, `${at}annotation ${risky} needs the allowPrivileged setting`);
    for (const hook of ['post_start', 'pre_stop']) {
        const list = def?.[hook];
        if (Array.isArray(list) && list.some((h) => h?.privileged === true)) needs(at, hook);
    }
}

const registryCache = (entry: unknown): boolean => {
    if (typeof entry === 'string') {
        const type = /(?:^|,)type=([^,]+)/.exec(entry);
        return type === null || type[1] === 'registry';
    }
    if (entry && typeof entry === 'object') return (entry as any).type === undefined || (entry as any).type === 'registry';
    return false;
};

/** `build`: only the allowed keys (`cache_from` and `cache_to` only of the registry type); the rest is 400 `service <s>: build.<key> is not allowed`. */
export function checkBuildKeys(service: string, build: any): void {
    if (!build || typeof build !== 'object') return;
    const at = `service ${service}: `;
    const refuse = (key: string): never => {
        throw new DockerError(400, `${at}build.${key} is not allowed`);
    };
    for (const [key, value] of Object.entries(build)) {
        if (key === 'cache_from' || key === 'cache_to') {
            const entries = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
            if (!entries.every(registryCache)) refuse(key);
            continue;
        }
        if (!BUILD_KEYS.has(key) && !absent(value) && !extension(key)) refuse(key);
    }
}

/** Top-level `networks`: the allowed keys; `driver_opts` or a driver other than `bridge` is 400 `network <name>: driver options need the allowPrivileged setting`. */
export function checkNetworkEntries(networks: any, allowPrivileged: boolean): void {
    if (allowPrivileged || !networks || typeof networks !== 'object') return;
    for (const [name, def] of Object.entries(networks as Record<string, any>)) {
        if (!def || typeof def !== 'object') continue;
        const drivers = (): never => {
            throw new DockerError(400, `network ${name}: driver options need the allowPrivileged setting`);
        };
        if (def.driver_opts !== undefined && def.driver_opts !== null && Object.keys(def.driver_opts).length) drivers();
        if (typeof def.driver === 'string' && def.driver && def.driver !== 'bridge') drivers();
        for (const [key, value] of Object.entries(def)) {
            if (key === 'driver_opts' || NETWORK_KEYS.has(key) || absent(value) || extension(key)) continue;
            throw new DockerError(400, `network ${name}: ${key} needs the allowPrivileged setting`);
        }
        const ipam = def.ipam;
        if (ipam && typeof ipam === 'object') {
            for (const [key, value] of Object.entries(ipam)) {
                if (key === 'config' || absent(value) || (typeof value === 'object' && !Object.keys(value as object).length)) continue;
                throw new DockerError(400, `network ${name}: ipam needs the allowPrivileged setting`);
            }
            for (const entry of Array.isArray(ipam.config) ? ipam.config : []) {
                for (const [key, value] of Object.entries(entry ?? {})) if (!IPAM_CONFIG_KEYS.has(key) && !absent(value)) throw new DockerError(400, `network ${name}: ipam needs the allowPrivileged setting`);
            }
        }
    }
}

/** Top-level `volumes`: `name`, `external`, `labels` and `driver` local without `driver_opts` (anything else needs `allowPrivileged`). */
export function checkVolumeEntries(volumes: any, allowPrivileged: boolean): void {
    if (allowPrivileged || !volumes || typeof volumes !== 'object') return;
    for (const [name, def] of Object.entries(volumes as Record<string, any>)) {
        if (!def || typeof def !== 'object') continue;
        const opts = def.driver_opts;
        if ((opts && typeof opts === 'object' && Object.keys(opts).length) || (typeof def.driver === 'string' && def.driver && def.driver !== 'local')) {
            throw new DockerError(400, `volume ${name}: driver options need the allowPrivileged setting`);
        }
        for (const [key, value] of Object.entries(def)) {
            if (key === 'driver_opts' || VOLUME_KEYS.has(key) || absent(value) || extension(key)) continue;
            throw new DockerError(400, `volume ${name}: ${key} needs the allowPrivileged setting`);
        }
    }
}
