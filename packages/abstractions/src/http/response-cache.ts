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
}
export interface CliResponseCacheResponse {
    statusCode: number;
    getHeader(name: string): unknown;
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
    /** Largest body stored (default 1 MB). */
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

/** The stored response. */
interface StoredResponse {
    status: number;
    contentType?: string;
    body: string;
    encoding: 'utf8' | 'base64';
    etag: string;
    cacheControl?: string;
    vary?: string;
    storedAt: number;
}

const NEVER_HEADERS = ['authorization', 'cookie', 'x-api-key'];

const single = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v.join(',') : v);

/** True when the request must pass through: another method, or credentials of any kind. */
export function cliResponseUncacheable(req: CliResponseCacheRequest, hasPrincipal?: boolean, afterGuard = false): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return true;
    if (afterGuard) return req.headers.cookie !== undefined;
    if (hasPrincipal) return true;
    return NEVER_HEADERS.some((h) => req.headers[h] !== undefined);
}

/** `http:GET:<path>?<query sorted by name then value>|<the values of the vary headers, lower case, joined with |>`. */
export function cliResponseCacheKey(input: { path: string; query?: string; headers?: Record<string, string | undefined>; vary?: string[]; scope?: string }): string {
    const params = [...new URLSearchParams(input.query ?? '').entries()].sort(([an, av], [bn, bv]) => (an < bn ? -1 : an > bn ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
    const query = params.map(([k, v]) => `${k}=${v}`).join('&');
    const vary = (input.vary ?? ['accept-language']).filter((h) => h.toLowerCase() !== 'accept-encoding');
    const values = vary.map((h) => (input.headers?.[h.toLowerCase()] ?? '').toLowerCase());
    return `http:GET:${input.path}?${query}|${values.join('|')}${input.scope ? `|${input.scope}` : ''}`;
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
    return (req: Req, res: CliResponseCacheResponse & { status(code: number): unknown }, next: (err?: unknown) => void): void => {
        const principal = options.hasPrincipal ? options.hasPrincipal(req) : !!(req as unknown as { qcliServerAuth?: unknown }).qcliServerAuth;
        if (cliResponseUncacheable(req, principal, options.afterGuard)) return next();
        const url = new URL(req.originalUrl ?? req.url ?? '/', 'http://localhost');
        const key = cliResponseCacheKey({ path: url.pathname, query: url.search.slice(1), headers: Object.fromEntries(vary.map((h) => [h, single(req.headers[h])])), vary, scope: options.scope?.(req) });
        void options.cache
            .get<StoredResponse>(key)
            .catch(() => undefined)
            .then((hit) => {
                if (hit) return serve(req, res, hit);
                // The tags are read now: later the router has put the request's url back
                return capture(req, res, next, key, typeof options.tags === 'function' ? options.tags(req) : options.tags ?? []);
            })
            .catch(next);
    };

    function serve(req: Req, res: CliResponseCacheResponse & { status(code: number): unknown }, hit: StoredResponse): void {
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('Age', String(Math.max(0, Math.floor((Date.now() - hit.storedAt) / 1000))));
        res.setHeader('ETag', hit.etag);
        if (hit.cacheControl) res.setHeader('Cache-Control', hit.cacheControl);
        if (hit.vary) res.setHeader('Vary', hit.vary);
        if (cliNotModified(req.headers, { etag: hit.etag })) {
            res.statusCode = 304;
            res.end();
            return;
        }
        res.statusCode = hit.status;
        if (hit.contentType) res.setHeader('Content-Type', hit.contentType);
        const body = Buffer.from(hit.body, hit.encoding);
        res.setHeader('Content-Length', body.length);
        if (req.method === 'HEAD') res.end();
        else res.end(body);
    }

    function capture(req: Req, res: CliResponseCacheResponse & { status(code: number): unknown }, next: (err?: unknown) => void, key: string, tags: string[]): void {
        const chunks: Buffer[] = [];
        const origWrite = res.write.bind(res);
        const origEnd = res.end.bind(res);
        const take = (chunk: unknown, encoding?: unknown): void => {
            if (chunk === undefined || chunk === null || typeof chunk === 'function') return;
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8'));
        };
        res.setHeader('X-Cache', 'MISS');
        res.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
            take(chunk, encoding);
            const done = typeof encoding === 'function' ? encoding : cb;
            if (typeof done === 'function') (done as () => void)();
            return true;
        }) as typeof res.write;
        res.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
            take(chunk, encoding);
            res.write = origWrite as typeof res.write;
            res.end = origEnd as typeof res.end;
            const body = Buffer.concat(chunks);
            const header = (name: string): string | undefined => {
                const v = res.getHeader(name);
                return v === undefined ? undefined : Array.isArray(v) ? v.join(', ') : String(v);
            };
            const storable = req.method === 'GET' && cliResponseNotStoredReason({ status: res.statusCode, headers: { 'set-cookie': header('set-cookie'), 'cache-control': header('cache-control') }, bytes: body.length }, maxBytes) === undefined;
            // A miss answers with the validator a hit will have
            if (res.statusCode === 200) res.setHeader('ETag', cliEtag(body));
            if (storable) {
                const utf8 = Buffer.from(body.toString('utf8'), 'utf8').equals(body);
                const stored: StoredResponse = {
                    status: res.statusCode,
                    contentType: header('content-type'),
                    body: utf8 ? body.toString('utf8') : body.toString('base64'),
                    encoding: utf8 ? 'utf8' : 'base64',
                    etag: cliEtag(body),
                    cacheControl: header('cache-control'),
                    vary: header('vary'),
                    storedAt: Date.now(),
                };
                void options.cache.set(key, stored, { ttl: options.ttl, tags: [...tags, 'http'] }).catch(() => undefined);
            }
            if (res.getHeader('content-length') === undefined) res.setHeader('Content-Length', body.length);
            return req.method === 'HEAD' ? origEnd() : origEnd(body);
        }) as typeof res.end;
        next();
    }
}

