/** HTTP caching helpers (contract section 12): validators, `Cache-Control` values and conditional answers. */
import { createHash } from 'crypto';

/** `"` + base64url of the first 16 bytes of the SHA-256 of the body + `"`. */
export function cliEtag(body: string | Buffer): string {
    return `"${createHash('sha256').update(body).digest().subarray(0, 16).toString('base64url')}"`;
}

/** `W/"<version>"`. */
export function cliWeakEtag(version: string | number): string {
    return `W/"${version}"`;
}

export const CliCacheControl = {
    /** For public content: a minute, then a revalidation in the background for five. */
    publicShort: 'public, max-age=60, stale-while-revalidate=300',
    /** Every use revalidates (a 304 is cheap). */
    revalidate: 'private, max-age=0, must-revalidate',
    noStore: 'private, no-store',
    immutable: 'public, max-age=31536000, immutable',
} as const;

export interface CliValidators {
    etag?: string;
    /** A Date, epoch milliseconds or an HTTP date. */
    lastModified?: Date | number | string;
}

type Headers = Record<string, string | string[] | undefined>;

const header = (headers: Headers, name: string): string | undefined => {
    const v = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(v) ? v.join(',') : v;
};

const stripWeak = (tag: string): string => (tag.startsWith('W/') ? tag.slice(2) : tag);

const toSeconds = (value: Date | number | string | undefined): number | undefined => {
    if (value === undefined) return undefined;
    const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
};

/**
 * True when the request's validators say the client has the current representation: `If-None-Match` matches (weak comparison, a list, or
 * `*`); `If-Modified-Since` is looked at only without `If-None-Match`, in whole seconds.
 */
export function cliNotModified(requestHeaders: Headers, validators: CliValidators): boolean {
    const none = header(requestHeaders, 'if-none-match');
    if (none !== undefined) {
        const given = none.trim();
        if (given === '*') return true;
        if (!validators.etag) return false;
        const mine = stripWeak(validators.etag);
        return given.split(',').some((t) => stripWeak(t.trim()) === mine);
    }
    const since = header(requestHeaders, 'if-modified-since');
    if (since !== undefined && validators.lastModified !== undefined) {
        const asked = toSeconds(since);
        const modified = toSeconds(validators.lastModified);
        return asked !== undefined && modified !== undefined && modified <= asked;
    }
    return false;
}

/** The part of an Express request and response the helpers use. */
export interface CliHttpRequestLike {
    method: string;
    headers: Headers;
}
export interface CliHttpResponseLike {
    setHeader(name: string, value: string): unknown;
    status(code: number): unknown;
    end(): unknown;
}

export interface CliSendCachedOptions extends CliValidators {
    cacheControl: string;
    vary?: string;
}

/**
 * Sets `ETag`, `Last-Modified`, `Cache-Control` and `Vary`; answers 304 without a body to a matching conditional GET or HEAD, else calls `send`.
 * Answers true when it sent the 304.
 */
export async function cliSendCached(req: CliHttpRequestLike, res: CliHttpResponseLike, options: CliSendCachedOptions, send: () => unknown): Promise<boolean> {
    if (options.etag) res.setHeader('ETag', options.etag);
    if (options.lastModified !== undefined) {
        const seconds = toSeconds(options.lastModified);
        if (seconds !== undefined) res.setHeader('Last-Modified', new Date(seconds * 1000).toUTCString());
    }
    res.setHeader('Cache-Control', options.cacheControl);
    if (options.vary) res.setHeader('Vary', options.vary);
    if ((req.method === 'GET' || req.method === 'HEAD') && cliNotModified(req.headers, options)) {
        res.status(304);
        res.end();
        return true;
    }
    await send();
    return false;
}
