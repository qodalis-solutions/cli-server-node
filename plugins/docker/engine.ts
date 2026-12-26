/**
 * A small client of the Docker Engine API over plain HTTP: unix sockets, TCP and TLS. It speaks the unversioned
 * paths (the engine uses its own latest API), buffers answers with a timeout, streams the long ones (logs, pulls,
 * events, exec) and hijacks the connection for an interactive exec.
 */
import http from 'http';
import https from 'https';
import { readFileSync } from 'fs';
import type { Duplex } from 'stream';

/** An error with the HTTP status a route answers with. */
export class DockerError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
        this.name = 'DockerError';
    }
}

/** A host's connection settings (the default host's `endpoint`/`tls*` settings, or an entry of `hosts`). */
export interface DockerHostConfig {
    endpoint: string;
    tlsCa?: string;
    tlsCert?: string;
    tlsKey?: string;
    tlsVerify?: boolean;
}

/** An endpoint split into how to connect. */
export interface ParsedEndpoint {
    /** The socket path of a `unix://` endpoint. */
    socketPath?: string;
    host?: string;
    port?: number;
    /** `https` when TLS is on. */
    protocol: 'http' | 'https';
    /** The endpoint as shown: no credentials, no paths of keys. */
    display: string;
}

/** Parses `unix:///var/run/docker.sock`, `tcp://host:2375`, `http(s)://host:port`, or a bare socket path. */
export function parseEndpoint(config: DockerHostConfig): ParsedEndpoint {
    const raw = String(config.endpoint ?? '').trim();
    if (!raw) throw new Error('the endpoint is empty');
    if (raw.startsWith('/')) return { socketPath: raw, protocol: 'http', display: `unix://${raw}` };
    if (raw.startsWith('unix://')) {
        const path = raw.slice('unix://'.length);
        if (!path.startsWith('/')) throw new Error(`invalid unix endpoint: ${raw}`);
        return { socketPath: path, protocol: 'http', display: `unix://${path}` };
    }
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error(`invalid endpoint: ${raw}`);
    }
    if (!['tcp:', 'http:', 'https:'].includes(url.protocol)) throw new Error(`unsupported endpoint scheme: ${url.protocol.replace(':', '')}`);
    if (!url.hostname) throw new Error(`invalid endpoint: ${raw}`);
    const defaultPort = url.protocol === 'https:' ? 2376 : 2375;
    const port = url.port ? Number(url.port) : defaultPort;
    const tls = url.protocol === 'https:' || !!config.tlsCert || !!config.tlsCa || port === 2376;
    const hostname = url.hostname.includes(':') ? `[${url.hostname.replace(/^\[|\]$/g, '')}]` : url.hostname;
    return {
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port,
        protocol: tls ? 'https' : 'http',
        display: `${url.protocol === 'tcp:' ? 'tcp' : url.protocol.replace(':', '')}://${hostname}:${port}`,
    };
}

export type EngineQuery = Record<string, string | number | boolean | undefined>;

export interface EngineRequestOptions {
    query?: EngineQuery;
    body?: unknown;
    /** Whole-request timeout; for streams the time to the response headers. */
    timeoutMs?: number;
    /** Statuses that are answers, not errors (default 2xx and 304 where `allow304`). */
    allow304?: boolean;
    /** More request headers (`X-Registry-Auth` of a pull). */
    headers?: Record<string, string>;
}

export interface EngineResponse {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
}

function queryString(query?: EngineQuery): string {
    if (!query) return '';
    const parts: string[] = [];
    for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    return parts.length ? `?${parts.join('&')}` : '';
}

/** Whether a Node network error is one the host could not be reached with (502), not the engine's answer. */
function networkMessage(err: unknown): string {
    const e = err as NodeJS.ErrnoException;
    if (e?.code === 'ECONNREFUSED') return 'connection refused';
    if (e?.code === 'ENOENT') return 'the socket does not exist';
    if (e?.code === 'EACCES') return 'permission denied';
    if (e?.code === 'ENOTFOUND') return 'host not found';
    if (e?.code === 'ETIMEDOUT' || e?.code === 'ESOCKETTIMEDOUT') return 'timed out';
    return e?.message || String(err);
}

/** Codes of errors that mean the host could not be reached at all (the connection), as against a request that went wrong on a connection that works. */
const CONNECT_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOENT', 'EACCES', 'EPERM', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']);

/** Whether an error counts as "cannot reach Docker" in the health list (contract 38): a failed connection does, a timeout or abort after the socket connected does not. */
function connectionFailed(err: unknown, connected: boolean): boolean {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code && (CONNECT_ERROR_CODES.has(code) || code.startsWith('ERR_TLS') || code.startsWith('CERT_') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')) return true;
    return !connected && (code === 'ETIMEDOUT' || code === 'ECONNRESET');
}

/** Tells whether the socket of a request ever connected (a timeout before it did is a connect timeout). */
function watchConnect(req: http.ClientRequest): () => boolean {
    let connected = false;
    req.on('socket', (socket) => {
        if (!socket.connecting) connected = true;
        else socket.once('connect', () => (connected = true));
    });
    return () => connected;
}

/** A connection to one Docker host. */
export class EngineClient {
    private readonly endpoint: ParsedEndpoint;
    private agent?: http.Agent;
    /** The health list watches the host (contract 37): `ok` when the engine answered (any status), `failing` when it could not be reached. */
    reach?: { ok(): void; failing(error: unknown): void };

    constructor(
        /** The host's name, used in the messages. */
        readonly name: string,
        private readonly config: DockerHostConfig,
        private readonly defaultTimeoutMs = 15_000,
    ) {
        this.endpoint = parseEndpoint(config);
    }

    get display(): string {
        return this.endpoint.display;
    }

    /** How a docker CLI reaches this host (the compose CLI is started with it). */
    get connection(): { unixPath?: string; tcp?: string; tls: boolean; tlsVerify: boolean; tlsCa?: string; tlsCert?: string; tlsKey?: string } {
        const e = this.endpoint;
        return {
            unixPath: e.socketPath,
            tcp: e.socketPath ? undefined : `tcp://${e.host!.includes(':') ? `[${e.host}]` : e.host}:${e.port}`,
            tls: e.protocol === 'https',
            tlsVerify: this.config.tlsVerify !== false,
            tlsCa: this.config.tlsCa,
            tlsCert: this.config.tlsCert,
            tlsKey: this.config.tlsKey,
        };
    }

    /** Whether the host is a unix socket (the compose file can then be read from the server's disk). */
    get isUnixSocket(): boolean {
        return !!this.endpoint.socketPath;
    }

    private options(method: string, path: string, query?: EngineQuery, headers: Record<string, string> = {}): http.RequestOptions {
        const base: https.RequestOptions = { method, path: `${path}${queryString(query)}`, headers };
        if (this.endpoint.socketPath) return { ...base, socketPath: this.endpoint.socketPath };
        const options: https.RequestOptions = { ...base, host: this.endpoint.host, port: this.endpoint.port };
        if (this.endpoint.protocol === 'https') {
            // The files are read here, in their own try: the error of a missing file names a path, which no text may show
            try {
                if (this.config.tlsCa) options.ca = readFileSync(this.config.tlsCa);
                if (this.config.tlsCert) options.cert = readFileSync(this.config.tlsCert);
                if (this.config.tlsKey) options.key = readFileSync(this.config.tlsKey);
            } catch {
                throw new DockerError(502, `cannot read the TLS files of ${this.name}`);
            }
            if (this.config.tlsVerify === false) options.rejectUnauthorized = false;
        }
        return options;
    }

    private lib(): typeof http | typeof https {
        return this.endpoint.protocol === 'https' ? https : http;
    }

    private unreachable(err: unknown): DockerError {
        if (err instanceof DockerError) return err;
        return new DockerError(502, `cannot reach Docker at ${this.name}: ${networkMessage(err)}`);
    }

    /** The engine's own error as a {@link DockerError}: its status and `message`. */
    private async refusal(res: http.IncomingMessage): Promise<DockerError> {
        const chunks: Buffer[] = [];
        for await (const chunk of res) chunks.push(chunk as Buffer);
        const text = Buffer.concat(chunks).toString('utf8').trim();
        let message = text;
        try {
            const parsed = JSON.parse(text) as { message?: string };
            if (parsed && typeof parsed.message === 'string') message = parsed.message;
        } catch {
            // plain text
        }
        return new DockerError(res.statusCode ?? 502, message || res.statusMessage || `the engine answered ${res.statusCode}`);
    }

    private prepare(method: string, path: string, opts: EngineRequestOptions): { req: http.ClientRequest; send: () => void } {
        const headers: Record<string, string> = { ...(opts.headers ?? {}) };
        let payload: Buffer | undefined;
        if (opts.body !== undefined) {
            payload = Buffer.from(JSON.stringify(opts.body));
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = String(payload.length);
        } else if (method === 'POST') {
            headers['Content-Length'] = '0';
        }
        const req = this.lib().request({ ...this.options(method, path, opts.query, headers), agent: false });
        return { req, send: () => req.end(payload) };
    }

    /** A request whose whole answer is buffered; errors become {@link DockerError}. */
    request(method: string, path: string, opts: EngineRequestOptions = {}): Promise<EngineResponse> {
        const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
        return new Promise<EngineResponse>((resolve, reject) => {
            let prepared: ReturnType<EngineClient['prepare']>;
            try {
                prepared = this.prepare(method, path, opts);
            } catch (err) {
                reject(this.unreachable(err));
                return;
            }
            const { req, send } = prepared;
            let settled = false;
            const connected = watchConnect(req);
            const fail = (err: unknown) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                req.destroy();
                const unreachable = this.unreachable(err);
                // Only a failed connection says the host cannot be reached; a timeout or an abort on a connection that works does not (contract 38)
                if (connectionFailed(err, connected())) this.reach?.failing(unreachable.message);
                reject(unreachable);
            };
            const timer = setTimeout(() => fail(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), timeoutMs);
            req.on('error', fail);
            req.on('response', (res) => {
                this.reach?.ok();
                const status = res.statusCode ?? 0;
                if (status >= 400 || (status === 304 && !opts.allow304)) {
                    this.refusal(res).then(
                        (err) => {
                            if (settled) return;
                            settled = true;
                            clearTimeout(timer);
                            reject(err);
                        },
                        fail,
                    );
                    return;
                }
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('error', fail);
                res.on('end', () => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    resolve({ status, headers: res.headers, body: Buffer.concat(chunks) });
                });
            });
            send();
        });
    }

    async json<T = any>(method: string, path: string, opts: EngineRequestOptions = {}): Promise<T> {
        const res = await this.request(method, path, opts);
        if (res.body.length === 0) return undefined as T;
        try {
            return JSON.parse(res.body.toString('utf8')) as T;
        } catch {
            throw new DockerError(502, `cannot reach Docker at ${this.name}: the engine sent an answer that is not JSON`);
        }
    }

    /**
     * A streamed answer (logs, pulls, events, exec output): resolves at the response headers with the response to
     * read; `signal` aborts it. A refusal of the engine rejects with its status and message.
     */
    stream(method: string, path: string, opts: EngineRequestOptions & { signal?: AbortSignal } = {}): Promise<http.IncomingMessage> {
        const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
        return new Promise((resolve, reject) => {
            let prepared: ReturnType<EngineClient['prepare']>;
            try {
                prepared = this.prepare(method, path, opts);
            } catch (err) {
                reject(this.unreachable(err));
                return;
            }
            const { req, send } = prepared;
            let settled = false;
            const connected = watchConnect(req);
            const fail = (err: unknown) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                req.destroy();
                const unreachable = this.unreachable(err);
                // Only a failed connection says the host cannot be reached; a timeout or an abort on a connection that works does not (contract 38)
                if (connectionFailed(err, connected())) this.reach?.failing(unreachable.message);
                reject(unreachable);
            };
            const timer = setTimeout(() => fail(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), timeoutMs);
            opts.signal?.addEventListener('abort', () => fail(new Error('aborted')), { once: true });
            req.on('error', fail);
            req.on('response', (res) => {
                if (settled) return;
                clearTimeout(timer);
                this.reach?.ok();
                const status = res.statusCode ?? 0;
                if (status >= 400) {
                    settled = true;
                    this.refusal(res).then(reject, reject);
                    return;
                }
                settled = true;
                opts.signal?.addEventListener('abort', () => res.destroy(), { once: true });
                resolve(res);
            });
            send();
        });
    }

    /** Hijacks the connection of a POST (an interactive exec): resolves with the raw duplex after the `101`. */
    upgrade(path: string, body: unknown, timeoutMs = this.defaultTimeoutMs): Promise<{ socket: Duplex; head: Buffer }> {
        return new Promise((resolve, reject) => {
            const payload = Buffer.from(JSON.stringify(body));
            let req: http.ClientRequest;
            try {
                req = this.lib().request({
                    ...this.options('POST', path, undefined, {
                        'Content-Type': 'application/json',
                        'Content-Length': String(payload.length),
                        Connection: 'Upgrade',
                        Upgrade: 'tcp',
                    }),
                    agent: false,
                });
            } catch (err) {
                reject(this.unreachable(err));
                return;
            }
            let settled = false;
            const connected = watchConnect(req);
            const fail = (err: unknown) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                req.destroy();
                const unreachable = this.unreachable(err);
                // Only a failed connection says the host cannot be reached; a timeout or an abort on a connection that works does not (contract 38)
                if (connectionFailed(err, connected())) this.reach?.failing(unreachable.message);
                reject(unreachable);
            };
            const timer = setTimeout(() => fail(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), timeoutMs);
            req.on('error', fail);
            req.on('upgrade', (_res, socket, head) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve({ socket, head });
            });
            req.on('response', (res) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                this.refusal(res).then(reject, reject);
            });
            req.end(payload);
        });
    }
}
