/**
 * The response cache (contract 12.1): a middleware for public GET and HEAD routes. It never stores or serves a request that carries
 * `Authorization`, `Cookie`, `X-Api-Key` or a resolved principal; such a request passes through untouched and gets no `X-Cache` header.
 */
import type { ICliCache } from '../cache/cli-cache';
import { cliEtag, cliNotModified } from './cache';

export interface CliResponseCacheRequest {
    method: string;
    headers: Record<string, string | string[] | undefined>;
    originalUrl?: string;
    url?: string;
    /** The host name without the port (Express: `req.hostname`, which follows `trustProxy`); else the `Host` header is used. */
    hostname?: string;
}
export interface CliResponseCacheResponse {
    statusCode: number;
    getHeader(name: string): unknown;
    getHeaders?(): Record<string, unknown>;
    setHeader(name: string, value: string | number | string[]): unknown;
    removeHeader?(name: string): unknown;
    write(chunk: unknown, ...rest: unknown[]): boolean;
    end(chunk?: unknown, ...rest: unknown[]): unknown;
}

export interface CliResponseCacheOptions<Req extends CliResponseCacheRequest = CliResponseCacheRequest> {
    /** Seconds an entry lives. */
    ttl: number;
    /** Tags of the entries (besides `http`): a list or a function of the request. */
    tags?: string[] | ((req: Req) => string[]);
    /** Request headers that make the answer differ (default `accept-language`; `accept-encoding` is never part of the key). */
    vary?: string[];
    cache: ICliCache;
    /**
     * The query parameters the route knows: a request with another parameter passes through uncached (contract 20.2). Without it, a path holds
     * at most `maxVariants` entries.
     */
    query?: string[];
    /** Most entries one path holds in this process when `query` is not given (default 200); beyond that answers are not stored. */
    maxVariants?: number;
    /** Asked when an answer is about to be stored: false keeps it out (a later guard ran on the request). */
    shouldStore?(req: Req): boolean;
    /** Largest body stored and buffered (default 1 MB); a larger answer is passed through as it comes and not stored. */
    maxEntryBytes?: number;
    /** Set when the request is from a signed-in caller (a resolved principal): then it is never cached. Default: looks at `req.qcliServerAuth`. */
    hasPrincipal?(req: Req): boolean;
    /**
     * The route sits behind a guard that already authenticated and counted the request (the public-api plugin's `guard`): `Authorization`,
     * `X-Api-Key` and a resolved principal no longer keep it out. `Cookie` still does. The answer must not depend on who asks.
     */
    afterGuard?: boolean;
    /** Makes the entry one caller's own: the text (a token id) is the last part of the key (`|<scope>`). Absent: one entry for everyone. */
    scope?(req: Req): string | undefined;
}

/** The stored response: what the handler gave, every header but the ones recomputed. */
interface StoredResponse {
    status: number;
    headers: Record<string, string | string[]>;
    body: string;
    encoding: 'utf8' | 'base64';
    storedAt: number;
}

/** Headers a hit does not replay: never stored (`set-cookie`), or recomputed. */
const NOT_REPLAYED = new Set(['set-cookie', 'date', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'x-cache', 'age']);

const NEVER_HEADERS = ['authorization', 'cookie', 'x-api-key'];

const single = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v.join(',') : v);

/** True when the request must pass through: another method, or credentials of any kind. */
export function cliResponseUncacheable(req: CliResponseCacheRequest, hasPrincipal?: boolean, afterGuard = false): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return true;
    if (afterGuard) return req.headers.cookie !== undefined;
    if (hasPrincipal) return true;
    return NEVER_HEADERS.some((h) => req.headers[h] !== undefined);
}

/**
 * `http:GET:<host>:<path>?<query>|<vary values>[|<scope>]` (contract 20.2): `host` lower case; every query name and value and every vary value is
 * percent-encoded (so `&`, `=`, `|` and `?` inside a value cannot collide with the separators); parameters sorted by encoded name, then value.
 */
export function cliResponseCacheKey(input: { host?: string; path: string; query?: string; headers?: Record<string, string | undefined>; vary?: string[]; scope?: string }): string {
    const params = [...new URLSearchParams(input.query ?? '').entries()].map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)] as const).sort(([an, av], [bn, bv]) => (an < bn ? -1 : an > bn ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
    const query = params.map(([k, v]) => `${k}=${v}`).join('&');
    const vary = (input.vary ?? ['accept-language']).filter((h) => h.toLowerCase() !== 'accept-encoding');
    const values = vary.map((h) => encodeURIComponent((input.headers?.[h.toLowerCase()] ?? '').toLowerCase()));
    return `http:GET:${(input.host ?? '').toLowerCase()}:${input.path}?${query}|${values.join('|')}${input.scope ? `|${input.scope}` : ''}`;
}

/**
 * Whether a response is stored: status 200, no `Set-Cookie`, a `Cache-Control` without `private`, `no-store` or `no-cache`, a body within the limit.
 * Answers the reason it is not, or undefined when it is.
 */
export function cliResponseNotStoredReason(response: { status: number; headers: Record<string, string | undefined>; bytes: number }, maxEntryBytes = 1_048_576): string | undefined {
    if (response.status !== 200) return 'status';
    if (response.headers['set-cookie'] !== undefined) return 'set-cookie';
    const control = (response.headers['cache-control'] ?? '').toLowerCase();
    if (/(^|[\s,])(private|no-store|no-cache)(?=[\s,=]|$)/.test(control)) return 'cache-control';
    if (response.bytes > maxEntryBytes) return 'size';
    return undefined;
}

export function cliResponseCache<Req extends CliResponseCacheRequest = CliResponseCacheRequest>(options: CliResponseCacheOptions<Req>) {
    const vary = (options.vary ?? ['accept-language']).map((h) => h.toLowerCase()).filter((h) => h !== 'accept-encoding');
    const maxBytes = options.maxEntryBytes ?? 1_048_576;
    const known = options.query ? new Set(options.query) : undefined;
    const maxVariants = options.maxVariants ?? 200;
    // path -> key -> time its entry ends (per process): bounds the variants of a path; at most 10,000 paths, the least recently used dropped
    const variants = new Map<string, Map<string, number>>();
    const MAX_PATHS = 10_000;

    const room = (path: string, key: string): boolean => {
        if (known) return true;
        const now = Date.now();
        let keys = variants.get(path);
        if (keys) {
            // Most recently used last: the table drops the path unused the longest, so a new path is always cached
            variants.delete(path);
            variants.set(path, keys);
        } else {
            if (variants.size >= MAX_PATHS) variants.delete(variants.keys().next().value as string);
            variants.set(path, (keys = new Map()));
        }
        if (keys.has(key)) return true;
        if (keys.size >= maxVariants) for (const [k, end] of keys) if (end <= now) keys.delete(k);
        return keys.size < maxVariants;
    };

    return (req: Req, res: CliResponseCacheResponse & { status(code: number): unknown }, next: (err?: unknown) => void): void => {
        const principal = options.hasPrincipal ? options.hasPrincipal(req) : !!(req as unknown as { qcliServerAuth?: unknown }).qcliServerAuth;
        if (cliResponseUncacheable(req, principal, options.afterGuard)) return next();
        const url = new URL(req.originalUrl ?? req.url ?? '/', 'http://localhost');
        if (known) for (const name of new Set(url.searchParams.keys())) if (!known.has(name)) return next();
        const host = req.hostname ?? (single(req.headers.host) ?? '').replace(/:\d+$/, '');
        const key = cliResponseCacheKey({ host, path: url.pathname, query: url.search.slice(1), headers: Object.fromEntries(vary.map((h) => [h, single(req.headers[h])])), vary, scope: options.scope?.(req) });
        void options.cache
            .get<StoredResponse>(key)
            .catch(() => undefined)
            .then((hit) => {
                if (hit) return serve(req, res, hit);
                // A HEAD request never makes an entry (it is answered from GET's), and a path over its variants stores nothing
                if (req.method !== 'GET' || !room(url.pathname, key)) return next();
                // The tags are read now: later the router has put the request's url back
                return capture(req, res, next, key, url.pathname, typeof options.tags === 'function' ? options.tags(req) : options.tags ?? []);
            })
            .catch(next);
    };

    function serve(req: Req, res: CliResponseCacheResponse & { status(code: number): unknown }, hit: StoredResponse): void {
        for (const [name, value] of Object.entries(hit.headers)) res.setHeader(name, value);
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('Age', String(Math.max(0, Math.floor((Date.now() - hit.storedAt) / 1000))));
        const etag = single(hit.headers.etag);
        if (etag && cliNotModified(req.headers, { etag })) {
            res.statusCode = 304;
            res.removeHeader?.('Content-Type');
            res.end();
            return;
        }
        res.statusCode = hit.status;
        const body = Buffer.from(hit.body, hit.encoding);
        res.setHeader('Content-Length', body.length);
        if (req.method === 'HEAD') res.end();
        else res.end(body);
    }

    function capture(req: Req, res: CliResponseCacheResponse & { status(code: number): unknown }, next: (err?: unknown) => void, key: string, path: string, tags: string[]): void {
        let chunks: Buffer[] = [];
        let size = 0;
        let passthrough = false;
        const origWrite = res.write.bind(res);
        const origEnd = res.end.bind(res);
        const toBuffer = (chunk: unknown, encoding?: unknown): Buffer | undefined => {
            if (chunk === undefined || chunk === null || typeof chunk === 'function') return undefined;
            return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8');
        };
        /** The answer is larger than the limit: what was held goes out and the rest is passed through as it comes. */
        const startPassthrough = (): void => {
            passthrough = true;
            res.write = origWrite as typeof res.write;
            for (const held of chunks) origWrite(held);
            chunks = [];
        };
        res.setHeader('X-Cache', 'MISS');
        res.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
            const buf = toBuffer(chunk, encoding);
            if (buf && size + buf.length > maxBytes) {
                startPassthrough();
                return origWrite(chunk, encoding, cb);
            }
            if (buf) {
                chunks.push(buf);
                size += buf.length;
            }
            const done = typeof encoding === 'function' ? encoding : cb;
            if (typeof done === 'function') (done as () => void)();
            return true;
        }) as typeof res.write;
        res.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
            const buf = toBuffer(chunk, encoding);
            res.write = origWrite as typeof res.write;
            res.end = origEnd as typeof res.end;
            if (passthrough || (buf && size + buf.length > maxBytes)) {
                if (!passthrough) startPassthrough();
                return origEnd(chunk, encoding, cb);
            }
            if (buf) chunks.push(buf);
            const body = Buffer.concat(chunks);
            const header = (name: string): string | undefined => {
                const v = res.getHeader(name);
                return v === undefined ? undefined : Array.isArray(v) ? v.join(', ') : String(v);
            };
            const storable = (options.shouldStore ? options.shouldStore(req) : true) && cliResponseNotStoredReason({ status: res.statusCode, headers: { 'set-cookie': header('set-cookie'), 'cache-control': header('cache-control') }, bytes: body.length }, maxBytes) === undefined;
            // The handler's own ETag stays; one is computed only when it set none
            if (res.statusCode === 200 && res.getHeader('etag') === undefined) res.setHeader('ETag', cliEtag(body));
            if (storable) {
                const headers: Record<string, string | string[]> = {};
                for (const [name, value] of Object.entries(res.getHeaders?.() ?? {})) {
                    // `Access-Control-*` is set per request (CORS): the next caller's origin is not this one's
                    if (NOT_REPLAYED.has(name.toLowerCase()) || name.toLowerCase().startsWith('access-control-') || value === undefined) continue;
                    headers[name.toLowerCase()] = Array.isArray(value) ? value.map(String) : String(value);
                }
                const utf8 = Buffer.from(body.toString('utf8'), 'utf8').equals(body);
                const stored: StoredResponse = { status: res.statusCode, headers, body: utf8 ? body.toString('utf8') : body.toString('base64'), encoding: utf8 ? 'utf8' : 'base64', storedAt: Date.now() };
                variants.get(path)?.set(key, Date.now() + options.ttl * 1000);
                void options.cache.set(key, stored, { ttl: options.ttl, tags }).catch(() => undefined);
            }
            if (res.getHeader('content-length') === undefined) res.setHeader('Content-Length', body.length);
            return origEnd(body, cb);
        }) as typeof res.end;
        next();
    }
}
