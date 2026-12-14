import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';

// Our own agents: never the process-wide one, which an environment proxy setting (NODE_USE_ENV_PROXY) may route through a proxy
const httpAgent = new http.Agent({ keepAlive: false });
const httpsAgent = new https.Agent({ keepAlive: false });

/** What a feed fetch answers. */
export interface FeedResponse {
    ok: boolean;
    status: number;
    contentType?: string;
    text(): Promise<string>;
}

export interface SafeFetchOptions {
    signal?: AbortSignal;
    headers: Record<string, string>;
    /** Largest body in bytes (default 8 MB). */
    maxBytes?: number;
    /** Redirects followed (default 5), each one checked again. */
    maxRedirects?: number;
    /** Allows loopback, private and other special addresses (tests, a development feed on localhost). */
    allowPrivate?: boolean;
    /** Decides which addresses are allowed instead of the default (public unicast only); for tests. */
    allowAddress?: (address: string) => boolean;
}

/** `10.1.2.3` to its four bytes, or undefined. */
function v4Bytes(ip: string): number[] | undefined {
    const parts = ip.split('.');
    if (parts.length !== 4) return undefined;
    const bytes = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
    return bytes.every((b) => b >= 0 && b <= 255) ? bytes : undefined;
}

/** An IPv6 address as its 16 bytes (handles `::` and a trailing dotted IPv4), or undefined. */
function v6Bytes(ip: string): number[] | undefined {
    let text = ip.split('%')[0].toLowerCase();
    const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
    if (dotted) {
        const b = v4Bytes(dotted[1]);
        if (!b) return undefined;
        text = text.slice(0, -dotted[1].length) + ((b[0] << 8) | b[1]).toString(16) + ':' + ((b[2] << 8) | b[3]).toString(16);
    }
    const halves = text.split('::');
    if (halves.length > 2) return undefined;
    const groups = (part: string) => (part === '' ? [] : part.split(':'));
    const head = groups(halves[0]);
    const tail = halves.length === 2 ? groups(halves[1]) : [];
    const missing = 8 - head.length - tail.length;
    if (halves.length === 1 ? head.length !== 8 : missing < 1) return undefined;
    const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
    const bytes: number[] = [];
    for (const g of all) {
        if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
        const n = parseInt(g, 16);
        bytes.push(n >> 8, n & 255);
    }
    return bytes.length === 16 ? bytes : undefined;
}

/** True for an IPv4 address that is not a public unicast one. */
function privateV4(b: number[]): boolean {
    const [a, c] = b;
    return (
        a === 0 || // this network, unspecified
        a === 10 ||
        (a === 100 && c >= 64 && c <= 127) || // carrier-grade NAT
        a === 127 ||
        (a === 169 && c === 254) || // link-local, cloud metadata
        (a === 172 && c >= 16 && c <= 31) ||
        (a === 192 && c === 0 && (b[2] === 0 || b[2] === 2)) || // 192.0.0.0/24 (protocol assignments), 192.0.2.0/24 (documentation)
        (a === 192 && c === 168) ||
        (a === 198 && (c === 18 || c === 19)) || // benchmarking
        (a === 198 && c === 51 && b[2] === 100) ||
        (a === 203 && c === 0 && b[2] === 113) ||
        a >= 224 // multicast, reserved, broadcast
    );
}

/**
 * True when `ip` is a public unicast address a feed may be fetched from. Loopback, private, link-local, carrier-grade NAT,
 * unique-local, multicast, unspecified and documentation addresses are not, in IPv4 and IPv6, also as IPv4-mapped
 * (`::ffff:127.0.0.1`), IPv4-compatible and NAT64 (`64:ff9b::/96`) forms.
 */
export function isPublicAddress(ip: string): boolean {
    const v = net.isIP(ip.replace(/^\[|\]$/g, ''));
    const text = ip.replace(/^\[|\]$/g, '');
    if (v === 4) {
        const b = v4Bytes(text);
        return !!b && !privateV4(b);
    }
    if (v === 6) {
        const b = v6Bytes(text);
        if (!b) return false;
        const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
        const eq = (from: number, ...values: number[]) => values.every((x, n) => b[from + n] === x);
        const v4 = (...bytes: number[]) => !privateV4(bytes);
        if (zero(0, 16)) return false; // ::
        if (zero(0, 15) && b[15] === 1) return false; // ::1
        // 100::/64 (discard-only) and 2001:db8::/32 (documentation)
        if (eq(0, 0x01, 0x00) && zero(2, 8)) return false;
        if (eq(0, 0x20, 0x01, 0x0d, 0xb8)) return false;
        // Forms that carry an IPv4 address are judged by it
        if (zero(0, 12)) return v4(...b.slice(12)); // ::a.b.c.d (IPv4-compatible)
        if (zero(0, 10) && eq(10, 0xff, 0xff)) return v4(...b.slice(12)); // ::ffff:a.b.c.d (IPv4-mapped)
        if (zero(0, 8) && eq(8, 0xff, 0xff, 0x00, 0x00)) return v4(...b.slice(12)); // ::ffff:0:a.b.c.d (IPv4-translated)
        if (eq(0, 0x00, 0x64, 0xff, 0x9b) && zero(4, 12)) return v4(...b.slice(12)); // 64:ff9b::/96 (NAT64)
        // 64:ff9b:1::/48 (local-use NAT64, RFC 6052: the address sits in bits 48-63 and 72-87)
        if (eq(0, 0x00, 0x64, 0xff, 0x9b, 0x00, 0x01)) return v4(b[6], b[7], b[9], b[10]);
        // 6to4: 2002:AABB:CCDD::/48
        if (eq(0, 0x20, 0x02)) return v4(...b.slice(2, 6));
        // Teredo 2001::/32: the server (bytes 4-7) and the client (bytes 12-15, inverted) must both be public
        if (eq(0, 0x20, 0x01, 0x00, 0x00)) return v4(...b.slice(4, 8)) && v4(...b.slice(12, 16).map((x) => x ^ 0xff));
        if ((b[0] & 0xfe) === 0xfc) return false; // fc00::/7 unique local
        if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return false; // fe80::/10 link-local
        if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return false; // fec0::/10 site-local (deprecated)
        if (b[0] === 0xff) return false; // multicast
        return true;
    }
    return false;
}

/** A `lookup` that resolves the name and refuses a name with any non-public address (also what the connection then uses). */
function checkedLookup(allowed: (address: string) => boolean): net.LookupFunction {
    return (hostname, options, callback) => {
        dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
            if (err) return (callback as any)(err);
            const list = addresses as dns.LookupAddress[];
            if (list.some((a) => !allowed(a.address))) {
                return (callback as any)(new Error('the feed host resolves to a private or special address'));
            }
            if ((options as { all?: boolean }).all) return (callback as any)(null, list);
            return (callback as any)(null, list[0].address, list[0].family);
        });
    };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Fetches a feed over http(s) for the importer: names are resolved with every address checked (the connection uses the
 * checked ones, so a name cannot change its answer between the check and the connect), IP literals are checked, redirects
 * are followed by hand (at most 5) and checked at every hop, and the body is read as a stream with a byte cap.
 */
export async function safeFetch(url: string, options: SafeFetchOptions): Promise<FeedResponse> {
    const maxRedirects = options.maxRedirects ?? 5;
    let current = url;
    for (let hop = 0; hop <= maxRedirects; hop++) {
        const res = await once(current, options);
        const location = res.headers.location;
        if (REDIRECTS.has(res.status) && typeof location === 'string') {
            res.body.destroy();
            if (hop === maxRedirects) throw new Error(`the feed redirects more than ${maxRedirects} times`);
            current = new URL(location, current).toString();
            continue;
        }
        const contentType = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : undefined;
        return {
            ok: res.status >= 200 && res.status < 300,
            status: res.status,
            contentType,
            text: () => readCapped(res.body, options.maxBytes ?? 8 * 1024 * 1024),
        };
    }
    throw new Error('the feed redirects too many times');
}

function once(url: string, options: SafeFetchOptions): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: http.IncomingMessage }> {
    return new Promise((resolve, reject) => {
        let target: URL;
        try {
            target = new URL(url);
        } catch {
            reject(new Error('the feed URL is not valid'));
            return;
        }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') {
            reject(new Error('the feed URL must be http or https'));
            return;
        }
        const host = target.hostname.replace(/^\[|\]$/g, '');
        const allowed = options.allowAddress ?? (options.allowPrivate ? () => true : isPublicAddress);
        if (net.isIP(host) && !allowed(host)) {
            reject(new Error('the feed host is a private or special address'));
            return;
        }
        const lib = target.protocol === 'https:' ? https : http;
        const req = lib.request(
            target,
            { method: 'GET', headers: options.headers, lookup: checkedLookup(allowed), signal: options.signal, agent: target.protocol === 'https:' ? httpsAgent : httpAgent },
            (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res }),
        );
        req.on('error', reject);
        req.end();
    });
}

function readCapped(stream: http.IncomingMessage, max: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        stream.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > max) {
                stream.destroy();
                reject(new Error(`the feed is larger than ${Math.round(max / 1024 / 1024)} MB`));
                return;
            }
            chunks.push(chunk);
        });
        stream.on('end', () => resolve(decodeXml(Buffer.concat(chunks))));
        stream.on('error', reject);
    });
}

/**
 * Decodes a feed by its XML declaration (`<?xml version="1.0" encoding="ISO-8859-1"?>`) or its byte order mark; UTF-8 when
 * neither says otherwise or the label is unknown.
 */
export function decodeXml(buffer: Buffer): string {
    let label = 'utf-8';
    let body = buffer;
    if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) body = buffer.subarray(3);
    else if (buffer[0] === 0xff && buffer[1] === 0xfe) label = 'utf-16le';
    else if (buffer[0] === 0xfe && buffer[1] === 0xff) label = 'utf-16be';
    else {
        // The declaration is ASCII in every ASCII-compatible encoding
        const head = buffer.subarray(0, 200).toString('latin1');
        const declared = /^\s*<\?xml[^>]*?encoding\s*=\s*["']([A-Za-z0-9._:-]+)["']/.exec(head);
        if (declared) label = declared[1].toLowerCase();
    }
    try {
        return new TextDecoder(label).decode(body);
    } catch {
        return new TextDecoder('utf-8').decode(body);
    }
}
