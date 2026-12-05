/** The shapes the Docker plugin answers with (section 4 of the contract) and the mapping from the Engine API's JSON. */

export interface PortMapping {
    ip?: string;
    private: number;
    public?: number;
    type: string;
}

export interface DockerContainer {
    id: string;
    shortId: string;
    name: string;
    image: string;
    imageId: string;
    state: string;
    status: string;
    health: 'healthy' | 'unhealthy' | 'starting' | null;
    createdAt: string | null;
    ports: PortMapping[];
    stack: string | null;
    service: string | null;
    labels: Record<string, string>;
    protected: boolean;
}

export interface DockerContainerDetail extends DockerContainer {
    command: string[];
    env: string[];
    mounts: Array<{ type: string; source: string; destination: string; rw: boolean }>;
    networks: Array<{ name: string; ip: string; gateway: string; mac: string }>;
    restartPolicy: string;
    startedAt: string | null;
    finishedAt: string | null;
    exitCode: number;
    restartCount: number;
    platform: string;
}

export interface DockerLogLine {
    stream: 'stdout' | 'stderr';
    time?: string;
    text: string;
}

export interface DockerStats {
    id: string;
    name: string;
    cpuPercent: number;
    memoryBytes: number;
    memoryLimitBytes: number;
    memoryPercent: number;
    netRxBytes: number;
    netTxBytes: number;
    blockReadBytes: number;
    blockWriteBytes: number;
    pids: number;
}

export interface DockerImage {
    id: string;
    shortId: string;
    tags: string[];
    sizeBytes: number;
    createdAt: string | null;
    containers: number;
    dangling: boolean;
}

export interface DockerStack {
    name: string;
    state: 'running' | 'partial' | 'stopped' | 'down';
    containers: number;
    running: number;
    services: string[];
    workingDir: string;
    configFiles: string[];
    /** The compose file found by the rule (a label under the composeRoots, else a file of a root's sub-folder), or null. */
    composeFile: string | null;
    /** Whether the plugin may edit and deploy the stack; `reason` says why not (section 14.3). */
    editable: boolean;
    reason?: string;
}

/** A line of the merged logs of a stack (`GET /stacks/:name/logs`). */
export interface DockerStackLogLine {
    container: string;
    service: string | null;
    stream: 'stdout' | 'stderr';
    time?: string;
    text: string;
}

export interface DockerVolume {
    name: string;
    driver: string;
    mountpoint: string;
    createdAt: string | null;
    labels: Record<string, string>;
    stack: string | null;
    inUse: boolean;
}

export interface DockerNetwork {
    id: string;
    shortId: string;
    name: string;
    driver: string;
    scope: string;
    internal: boolean;
    createdAt: string | null;
    subnets: string[];
    containers: number;
    stack: string | null;
    builtin: boolean;
}

export interface DockerOperation {
    id: string;
    kind: 'pull' | 'stack-pull' | 'stack-up' | 'container-create' | 'container-update';
    title: string;
    state: 'running' | 'done' | 'failed';
    startedAt: string;
    finishedAt?: string;
    progress: { current: number; total: number } | null;
    message?: string;
    error?: string;
    /** The last 200 lines of the CLI's output of a `stack-up` (empty for the other kinds). */
    log: string[];
    user?: string;
    host: string;
    /** The container a `container-create` / `container-update` ends with (also after a failed start or a restored edit). */
    result?: { container: DockerContainer };
}

export interface DockerEvent {
    time: string | null;
    type: string;
    action: string;
    id: string;
    name: string;
    attributes: Record<string, string>;
}

export const MASK = '••••••';
const SECRET_NAME = /password|passwd|secret|token|key|credential|auth/i;
export const COMPOSE_PROJECT = 'com.docker.compose.project';
export const COMPOSE_SERVICE = 'com.docker.compose.service';
export const COMPOSE_CONFIG_FILES = 'com.docker.compose.project.config_files';
export const COMPOSE_WORKING_DIR = 'com.docker.compose.project.working_dir';
export const BUILTIN_NETWORKS = new Set(['bridge', 'host', 'none']);

/** ISO 8601 UTC in whole seconds from the engine's unix seconds or RFC 3339 text; null for its zero time. */
export function isoSeconds(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'string' && value.startsWith('0001-01-01')) return null;
    const date = typeof value === 'number' ? new Date(value * 1000) : new Date(String(value));
    if (isNaN(date.getTime()) || date.getTime() <= 0) return null;
    return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export const shortId = (id: string): string => String(id ?? '').replace(/^sha256:/, '').slice(0, 12);

/** `NAME=value` with the value masked when the name looks secret. */
export function maskEnv(entry: string): string {
    const index = entry.indexOf('=');
    if (index < 0) return SECRET_NAME.test(entry) ? `${entry}=${MASK}` : entry;
    const name = entry.slice(0, index);
    return SECRET_NAME.test(name) ? `${name}=${MASK}` : entry;
}

/** A pattern of `hide` / `protect`: a name with `*` wildcards, or `label:<key>[=<value>]`. */
export function matchesPattern(pattern: string, name: string, labels: Record<string, string>): boolean {
    if (pattern.startsWith('label:')) {
        const spec = pattern.slice('label:'.length);
        const eq = spec.indexOf('=');
        const key = eq < 0 ? spec : spec.slice(0, eq);
        if (!key || !(key in labels)) return false;
        return eq < 0 || labels[key] === spec.slice(eq + 1);
    }
    if (!pattern) return false;
    const regex = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return regex.test(name);
}

/** The container's name: among `Names` the entry with a single `/` (legacy links add aliases such as `/other/alias`). */
export const containerName = (raw: any): string => {
    const names: string[] = Array.isArray(raw?.Names) ? raw.Names.map(String) : [];
    const own = names.find((n) => /^\/[^/]+$/.test(n)) ?? names[0] ?? raw?.Name;
    return String(own ?? '').replace(/^\//, '');
};

const healthOfStatus = (status: string): DockerContainer['health'] => {
    const m = /\((healthy|unhealthy|health: starting)\)/.exec(status);
    if (!m) return null;
    return m[1] === 'health: starting' ? 'starting' : (m[1] as 'healthy' | 'unhealthy');
};

const labelsOf = (raw: any): Record<string, string> => {
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries((raw?.Labels ?? {}) as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) labels[k] = String(v);
    return labels;
};

/** An item of `GET /containers/json`. */
export function mapContainer(raw: any, isProtected: boolean): DockerContainer {
    const labels = labelsOf(raw);
    const status = String(raw.Status ?? '');
    return {
        id: String(raw.Id),
        shortId: String(raw.Id).slice(0, 12),
        name: containerName(raw),
        image: String(raw.Image ?? ''),
        imageId: String(raw.ImageID ?? ''),
        state: String(raw.State ?? ''),
        status,
        health: healthOfStatus(status),
        createdAt: isoSeconds(raw.Created),
        ports: ((raw.Ports ?? []) as any[]).map((p) => ({
            ...(p.IP ? { ip: String(p.IP) } : {}),
            private: Number(p.PrivatePort),
            ...(p.PublicPort ? { public: Number(p.PublicPort) } : {}),
            type: String(p.Type ?? 'tcp'),
        })),
        stack: labels[COMPOSE_PROJECT] ?? null,
        service: labels[COMPOSE_SERVICE] ?? null,
        labels,
        protected: isProtected,
    };
}

/** The extra fields of a container's detail, from `GET /containers/{id}/json`. */
export function mapDetail(base: DockerContainer, raw: any): DockerContainerDetail {
    const state = raw.State ?? {};
    const policy = raw.HostConfig?.RestartPolicy ?? {};
    const policyName = String(policy.Name || 'no');
    return {
        ...base,
        command: [raw.Path, ...((raw.Args ?? []) as string[])].filter((x) => x !== undefined && x !== null).map(String),
        env: ((raw.Config?.Env ?? []) as string[]).map(maskEnv),
        mounts: ((raw.Mounts ?? []) as any[]).map((m) => ({
            type: String(m.Type ?? ''),
            source: String(m.Type === 'volume' && m.Name ? m.Name : (m.Source ?? '')),
            destination: String(m.Destination ?? ''),
            rw: m.RW !== false,
        })),
        networks: Object.entries((raw.NetworkSettings?.Networks ?? {}) as Record<string, any>)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([name, n]) => ({ name, ip: String(n.IPAddress ?? ''), gateway: String(n.Gateway ?? ''), mac: String(n.MacAddress ?? '') })),
        restartPolicy: policy.MaximumRetryCount > 0 ? `${policyName}:${policy.MaximumRetryCount}` : policyName,
        startedAt: isoSeconds(state.StartedAt),
        finishedAt: isoSeconds(state.FinishedAt),
        exitCode: Number(state.ExitCode ?? 0),
        restartCount: Number(raw.RestartCount ?? 0),
        platform: String(raw.Platform ?? ''),
    };
}

/** Splits a multiplexed stdout/stderr stream (or a TTY's raw one) into log lines. */
export function parseLogs(body: Buffer, tty: boolean, timestamps: boolean): DockerLogLine[] {
    const lines: DockerLogLine[] = [];
    const pending: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };
    const push = (stream: 'stdout' | 'stderr', text: string) => {
        const buffer = pending[stream] + text;
        const parts = buffer.split('\n');
        pending[stream] = parts.pop() ?? '';
        for (const part of parts) lines.push(logLine(stream, part.replace(/\r$/, ''), timestamps));
    };
    if (tty) {
        push('stdout', body.toString('utf8'));
    } else {
        let offset = 0;
        while (offset + 8 <= body.length) {
            const kind = body[offset];
            const size = body.readUInt32BE(offset + 4);
            const payload = body.subarray(offset + 8, offset + 8 + size);
            push(kind === 2 ? 'stderr' : 'stdout', payload.toString('utf8'));
            offset += 8 + size;
        }
    }
    for (const stream of ['stdout', 'stderr'] as const) if (pending[stream]) lines.push(logLine(stream, pending[stream], timestamps));
    return lines;
}

/** A log line longer than this is cut and ends with `…`. */
export const MAX_LOG_LINE = 16 * 1024;
const cut = (text: string): string => (text.length > MAX_LOG_LINE ? `${text.slice(0, MAX_LOG_LINE)}…` : text);

function logLine(stream: 'stdout' | 'stderr', line: string, timestamps: boolean): DockerLogLine {
    if (timestamps) {
        const space = line.indexOf(' ');
        if (space > 0 && /^\d{4}-\d{2}-\d{2}T/.test(line)) return { stream, time: line.slice(0, space), text: cut(line.slice(space + 1)) };
    }
    return { stream, text: cut(line) };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Stats from two engine samples (`stream=false`): CPU over the gap between them, memory without the page cache. */
export function mapStats(id: string, name: string, first: any, second: any): DockerStats {
    const cpuDelta = Number(second.cpu_stats?.cpu_usage?.total_usage ?? 0) - Number(first.cpu_stats?.cpu_usage?.total_usage ?? 0);
    const sysDelta = Number(second.cpu_stats?.system_cpu_usage ?? 0) - Number(first.cpu_stats?.system_cpu_usage ?? 0);
    const cpus = Number(second.cpu_stats?.online_cpus ?? second.cpu_stats?.cpu_usage?.percpu_usage?.length ?? 1) || 1;
    const cpuPercent = cpuDelta > 0 && sysDelta > 0 ? round2((cpuDelta / sysDelta) * cpus * 100) : 0;
    const mem = second.memory_stats ?? {};
    const cache = Number(mem.stats?.inactive_file ?? mem.stats?.total_inactive_file ?? mem.stats?.cache ?? 0);
    const memoryBytes = Math.max(0, Number(mem.usage ?? 0) - cache);
    const memoryLimitBytes = Number(mem.limit ?? 0);
    let netRx = 0;
    let netTx = 0;
    for (const n of Object.values((second.networks ?? {}) as Record<string, any>)) {
        netRx += Number(n.rx_bytes ?? 0);
        netTx += Number(n.tx_bytes ?? 0);
    }
    let blockRead = 0;
    let blockWrite = 0;
    for (const e of (second.blkio_stats?.io_service_bytes_recursive ?? []) as any[]) {
        const op = String(e.op ?? '').toLowerCase();
        if (op === 'read') blockRead += Number(e.value ?? 0);
        else if (op === 'write') blockWrite += Number(e.value ?? 0);
    }
    return {
        id,
        name,
        cpuPercent,
        memoryBytes,
        memoryLimitBytes,
        memoryPercent: memoryLimitBytes > 0 ? round2((memoryBytes / memoryLimitBytes) * 100) : 0,
        netRxBytes: netRx,
        netTxBytes: netTx,
        blockReadBytes: blockRead,
        blockWriteBytes: blockWrite,
        pids: Number(second.pids_stats?.current ?? 0),
    };
}

/** `nginx` -> `nginx:latest`; a registry port or a digest is not a tag. */
export function normalizeImageRef(image: string): { name: string; tag: string; ref: string } {
    const value = image.trim();
    const at = value.indexOf('@');
    if (at > 0) return { name: value.slice(0, at), tag: value.slice(at), ref: value };
    const slash = value.lastIndexOf('/');
    const colon = value.lastIndexOf(':');
    if (colon > slash) return { name: value.slice(0, colon), tag: value.slice(colon + 1), ref: value };
    return { name: value, tag: 'latest', ref: `${value}:latest` };
}
