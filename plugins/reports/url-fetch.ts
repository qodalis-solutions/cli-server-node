/**
 * Downloads a text from an https URL for `reports import --url` and the `url` definition source: https only, no local or
 * private addresses (the host name and every address it resolves to are checked, and the connection is pinned to a
 * checked address), no redirects, 15 seconds, 1 MB.
 */
import { request } from 'https';
import { lookup as dnsLookup } from 'dns/promises';
import { isIP } from 'net';

export const URL_TIMEOUT_MS = 15_000;
export const URL_MAX_BYTES = 1_000_000;

const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i;

/** True for loopback, private, link-local, carrier-grade NAT, multicast and unspecified addresses (v4 and v6, v4-mapped included). */
export function isPrivateAddress(address: string): boolean {
    let a = address.replace(/^\[|\]$/g, '').toLowerCase();
    const zone = a.indexOf('%');
    if (zone >= 0) a = a.slice(0, zone);
    const family = isIP(a);
    if (family === 4) {
        const [p, q] = a.split('.').map(Number);
        return p === 0 || p === 10 || p === 127 || (p === 100 && q >= 64 && q <= 127) || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 192 && q === 0 && Number(a.split('.')[2]) === 0) || p >= 224;
    }
    if (family === 6) {
        const mapped = /^(?:0{0,4}:){0,5}(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(a) ?? /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
        if (mapped) return isPrivateAddress(mapped[1]);
        const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
        if (hex) {
            const hi = parseInt(hex[1], 16);
            const lo = parseInt(hex[2], 16);
            return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
        }
        return a === '::' || a === '::1' || /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a) || /^ff[0-9a-f]{2}:/.test(a);
    }
    return false;
}

export type AddressLookup = (host: string) => Promise<Array<{ address: string; family: number }>>;
const defaultLookup: AddressLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/** Parses and checks a URL (https, no private host name); the message names the rule that failed. */
export function checkUrl(text: string): URL {
    let u: URL;
    try {
        u = new URL(text);
    } catch {
        throw new Error(`not a URL: ${text}`);
    }
    if (u.protocol !== 'https:') throw new Error('the URL must be an https URL');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (PRIVATE_HOST.test(host) || isPrivateAddress(host)) throw new Error('the URL may not point to a local or private address');
    return u;
}

/** Resolves the host and returns an address every one of whose answers is public; throws when one is not. */
export async function resolvePublicAddress(u: URL, lookup: AddressLookup = defaultLookup): Promise<{ address: string; family: number }> {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host)) return { address: host, family: isIP(host) };
    const answers = await lookup(host);
    if (answers.length === 0) throw new Error(`the host ${host} does not resolve`);
    for (const a of answers) if (isPrivateAddress(a.address)) throw new Error('the URL may not point to a local or private address');
    return answers[0];
}

export interface FetchedText {
    status: number;
    body: string;
}

/** What the `url` source and the import command download with; tests inject their own. */
export type TextFetcher = (url: URL, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<FetchedText>;

/** The default fetcher: https.request pinned to an address that passed the checks. */
export function createHttpsFetcher(lookup: AddressLookup = defaultLookup): TextFetcher {
    return async (u, init) => {
        const target = await resolvePublicAddress(u, lookup);
        return await new Promise<FetchedText>((resolve, reject) => {
            const req = request(
                u,
                {
                    method: 'GET',
                    headers: init.headers,
                    signal: init.signal,
                    lookup: (_host, options, cb) => {
                        const done = cb as unknown as (err: Error | null, address: unknown, family?: number) => void;
                        if ((options as { all?: boolean }).all) done(null, [{ address: target.address, family: target.family }]);
                        else done(null, target.address, target.family);
                    },
                },
                (res) => {
                    const chunks: Buffer[] = [];
                    let size = 0;
                    res.on('data', (chunk: Buffer) => {
                        size += chunk.length;
                        if (size > URL_MAX_BYTES) {
                            req.destroy(new Error('the answer is larger than 1 MB'));
                            return;
                        }
                        chunks.push(chunk);
                    });
                    res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
                    res.on('error', reject);
                },
            );
            req.on('error', reject);
            req.end();
        });
    };
}

/** Downloads `url`: checks, fetches with the limits, and returns the text (a non-2xx answer, a redirect, a timeout or an oversized answer throws). */
export async function fetchPublicText(url: string, options: { headers?: Record<string, string>; fetcher?: TextFetcher } = {}): Promise<string> {
    const u = checkUrl(url);
    const fetcher = options.fetcher ?? createHttpsFetcher();
    const signal = AbortSignal.timeout(URL_TIMEOUT_MS);
    let res: FetchedText;
    try {
        res = await fetcher(u, { headers: { accept: 'application/json', ...(options.headers ?? {}) }, signal });
    } catch (err) {
        if (signal.aborted) throw new Error('the request timed out after 15 seconds');
        throw err;
    }
    if (res.status >= 300 && res.status < 400) throw new Error(`the URL redirects (${res.status}); redirects are not followed`);
    if (res.status < 200 || res.status >= 300) throw new Error(`the URL answered ${res.status}`);
    if (Buffer.byteLength(res.body) > URL_MAX_BYTES) throw new Error('the answer is larger than 1 MB');
    return res.body;
}

/** The URL as it is shown (no query, no fragment, no credentials). */
export function displayUrl(text: string): string {
    try {
        const u = new URL(text);
        return `${u.protocol}//${u.host}${u.pathname}`;
    } catch {
        return text.split('?')[0];
    }
}
