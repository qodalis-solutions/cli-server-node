/**
 * Compression of the Console's static files (its pages, assets and the modules' `extension.js` / `extension.css`), never of API
 * responses. Brotli (quality 6) or gzip (level 6) by `Accept-Encoding`, the compressed bytes kept in memory while the file is unchanged.
 */
import { brotliCompress, constants as zlibConstants, gzip } from 'zlib';
import { open, type FileHandle } from 'fs/promises';
import { statSync, type Stats } from 'fs';
import { extname, join, resolve, sep } from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import { qdNotModified, qdWeakEtag } from './cache';

/** A file is compressed from this size (bytes) up. */
export const QD_STATIC_MIN_SIZE = 1024;
/** A file larger than this (bytes) is never compressed. */
export const QD_STATIC_MAX_SIZE = 8 * 1024 * 1024;
/** The bound of the in-memory cache of compressed bytes (default). */
export const QD_STATIC_CACHE_BYTES = 64 * 1024 * 1024;

export type QdStaticEncoding = 'br' | 'gzip';

/** The extensions that are compressed, with the `Content-Type` sent for them when the caller sets none. */
const COMPRESSIBLE: Record<string, string> = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.wasm': 'application/wasm',
};

/** True for a file of a compressible extension and at least {@link QD_STATIC_MIN_SIZE} bytes. */
export function qdIsCompressible(file: string, size: number): boolean {
    return size >= QD_STATIC_MIN_SIZE && extname(file).toLowerCase() in COMPRESSIBLE;
}

/**
 * The encoding to answer with: `br` when accepted, else `gzip`, else undefined (identity). `q=0` means not accepted; `*` accepts
 * what it is not told otherwise about.
 */
export function qdNegotiateEncoding(acceptEncoding: string | string[] | undefined): QdStaticEncoding | undefined {
    if (!acceptEncoding) return undefined;
    const quality = new Map<string, number>();
    for (const part of (Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : acceptEncoding).split(',')) {
        const [name, ...params] = part.trim().toLowerCase().split(';');
        if (!name) continue;
        let q = 1;
        for (const p of params) {
            const m = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(p);
            if (m) q = Number(m[1]);
        }
        quality.set(name.trim(), Number.isFinite(q) ? q : 0);
    }
    const accepted = (name: string): boolean => (quality.get(name) ?? quality.get('*') ?? 0) > 0;
    if (accepted('br')) return 'br';
    if (accepted('gzip') || accepted('x-gzip')) return 'gzip';
    return undefined;
}

interface Entry {
    size: number;
    mtimeMs: number;
    bytes?: Buffer;
    pending?: Promise<Buffer | undefined>;
}

/** An in-memory cache of compressed files: keyed by path and encoding, valid while size and mtime are unchanged, least recently used out first. */
export class QdStaticCompressionCache {
    private readonly entries = new Map<string, Entry>();
    private total = 0;

    constructor(readonly maxBytes: number = QD_STATIC_CACHE_BYTES) {}

    /** The bytes held. */
    get bytes(): number {
        return this.total;
    }

    /** The entries held (finished ones). */
    get count(): number {
        let n = 0;
        for (const e of this.entries.values()) if (e.bytes) n++;
        return n;
    }

    clear(): void {
        this.entries.clear();
        this.total = 0;
    }

    /** The compressed file; a file compressed by a request in flight is shared. Undefined when it cannot be served compressed (changed while read, unreadable). */
    get(file: string, encoding: QdStaticEncoding, stat: Pick<Stats, 'size' | 'mtimeMs'>): Promise<Buffer | undefined> {
        const key = `${file}\0${encoding}`;
        const held = this.entries.get(key);
        if (held && held.size === stat.size && held.mtimeMs === stat.mtimeMs) {
            if (held.bytes) {
                // most recently used: last
                this.entries.delete(key);
                this.entries.set(key, held);
                return Promise.resolve(held.bytes);
            }
            if (held.pending) return held.pending;
        }
        if (held) this.drop(key, held);
        const entry: Entry = { size: stat.size, mtimeMs: stat.mtimeMs };
        entry.pending = this.build(file, encoding, stat).then(
            (bytes) => {
                entry.pending = undefined;
                if (this.entries.get(key) !== entry) return bytes;
                if (!bytes || bytes.length > this.maxBytes) {
                    this.entries.delete(key);
                    return bytes;
                }
                entry.bytes = bytes;
                this.total += bytes.length;
                this.evict(key);
                return bytes;
            },
            () => {
                if (this.entries.get(key) === entry) this.entries.delete(key);
                return undefined;
            },
        );
        this.entries.set(key, entry);
        return entry.pending;
    }

    private drop(key: string, entry: Entry): void {
        this.entries.delete(key);
        if (entry.bytes) this.total -= entry.bytes.length;
    }

    private evict(keep: string): void {
        for (const [key, entry] of this.entries) {
            if (this.total <= this.maxBytes) return;
            if (key === keep || !entry.bytes) continue;
            this.drop(key, entry);
        }
    }

    private async build(file: string, encoding: QdStaticEncoding, stat: Pick<Stats, 'size' | 'mtimeMs'>): Promise<Buffer | undefined> {
        let handle: FileHandle | undefined;
        try {
            handle = await open(file, 'r');
            const now = await handle.stat();
            // changed since the caller looked: answer the file as it is, uncompressed
            if (now.size !== stat.size || now.mtimeMs !== stat.mtimeMs) return undefined;
            const raw = await handle.readFile();
            if (raw.length !== stat.size) return undefined;
            return await new Promise<Buffer>((done, fail) => {
                const cb = (err: Error | null, out: Buffer) => (err ? fail(err) : done(out));
                if (encoding === 'br') {
                    brotliCompress(
                        raw,
                        { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length } },
                        cb,
                    );
                } else gzip(raw, { level: 6 }, cb);
            });
        } catch {
            return undefined;
        } finally {
            await handle?.close().catch(() => undefined);
        }
    }
}

/** The cache the servers share. */
export const qdStaticCompressionCache = new QdStaticCompressionCache();

export interface QdServeCompressedOptions {
    /** The ETag of the file as sent uncompressed (`W/"…"`). Default: the weak tag from size and mtime, as `express.static` sends. */
    etag?: string;
    /** `Content-Type` of a compressed answer, when the caller has not set one. Default: by extension. */
    contentType?: string;
    /** Another cache (tests). */
    cache?: QdStaticCompressionCache;
}

/** The ETag of the compressed representation: the identity one with `-br` / `-gz` inside the quotes. */
export function qdCompressedEtag(identityEtag: string, encoding: QdStaticEncoding): string {
    const suffix = encoding === 'br' ? '-br' : '-gz';
    const end = identityEtag.lastIndexOf('"');
    return end < 0 ? `${identityEtag}${suffix}` : `${identityEtag.slice(0, end)}${suffix}${identityEtag.slice(end)}`;
}

/** The weak ETag `express.static` sends for a file. */
export function qdStaticEtag(stat: Pick<Stats, 'size' | 'mtimeMs'>): string {
    return qdWeakEtag(`${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}`);
}

function addVary(res: ServerResponse): void {
    const current = res.getHeader('Vary');
    const value = Array.isArray(current) ? current.join(', ') : current === undefined ? '' : String(current);
    if (value === '*' || /(^|,)\s*accept-encoding\s*(,|$)/i.test(value)) return;
    res.setHeader('Vary', value ? `${value}, Accept-Encoding` : 'Accept-Encoding');
}

/**
 * Answers a GET or HEAD for `file` compressed when it can, and returns true when it did (a 200 with the compressed body, or a 304 for its
 * ETag). Returns false, having set only `Vary: Accept-Encoding`, for everything else: the caller then sends the file as it always did (a
 * non-compressible file gets no header at all). Never throws.
 *
 * `stat` is the file's, taken by the caller. Files with a `Range` header, files below 1 KiB or above 8 MiB, other extensions and clients that do not accept
 * `br` or `gzip` are not compressed.
 */
export async function qdServeCompressed(
    req: Pick<IncomingMessage, 'method' | 'headers'>,
    res: ServerResponse,
    file: string,
    stat: Pick<Stats, 'size' | 'mtimeMs'>,
    options: QdServeCompressedOptions = {},
): Promise<boolean> {
    try {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !qdIsCompressible(file, stat.size)) return false;
        addVary(res);
        if (req.headers.range !== undefined || stat.size > QD_STATIC_MAX_SIZE) return false;
        const encoding = qdNegotiateEncoding(req.headers['accept-encoding']);
        if (!encoding) return false;

        const etag = qdCompressedEtag(options.etag ?? qdStaticEtag(stat), encoding);
        const lastModified = new Date(Math.floor(stat.mtimeMs / 1000) * 1000);
        if (qdNotModified(req.headers, { etag, lastModified })) {
            res.setHeader('ETag', etag);
            res.statusCode = 304;
            res.end();
            return true;
        }
        const bytes = await (options.cache ?? qdStaticCompressionCache).get(file, encoding, stat);
        if (!bytes || res.headersSent) return false;
        res.statusCode = 200;
        res.setHeader('ETag', etag);
        res.setHeader('Last-Modified', lastModified.toUTCString());
        res.setHeader('Content-Encoding', encoding);
        res.setHeader('Content-Length', bytes.length);
        if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', options.contentType ?? COMPRESSIBLE[extname(file).toLowerCase()]);
        if (req.method === 'HEAD') res.end();
        else res.end(bytes);
        return true;
    } catch {
        return false;
    }
}

/** {@link qdServeCompressed} for a file on disk: takes its stat. False when the file is missing or not a regular file. */
export function qdServeCompressedFile(
    req: Pick<IncomingMessage, 'method' | 'headers'>,
    res: ServerResponse,
    file: string,
    options: QdServeCompressedOptions = {},
): Promise<boolean> {
    let stat: Stats;
    try {
        stat = statSync(file);
    } catch {
        return Promise.resolve(false);
    }
    return stat.isFile() ? qdServeCompressed(req, res, file, stat, options) : Promise.resolve(false);
}

export interface QdCompressedStaticOptions {
    /** Sets the headers a file needs (`Cache-Control` ...), called for a compressible file before it is answered. */
    setHeaders?: (res: ServerResponse, file: string) => void;
    cache?: QdStaticCompressionCache;
}

/**
 * Express middleware in front of `express.static(root)`: answers the compressible files of `root` compressed; everything else (and every
 * request it does not take) goes to `next`, so `express.static` sends it as before. Dotfiles and paths outside `root` are left to it.
 */
export function qdCompressedStatic(root: string, options: QdCompressedStaticOptions = {}) {
    const base = resolve(root);
    return (req: IncomingMessage & { path?: string }, res: ServerResponse, next: (err?: unknown) => void): void => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        let relative: string;
        try {
            relative = decodeURIComponent(req.path ?? (req.url ?? '/').split('?')[0]);
        } catch {
            return next();
        }
        if (relative.includes('\0') || relative.split(/[\\/]/).some((s) => s.startsWith('.'))) return next();
        if (relative.endsWith('/')) relative += 'index.html';
        const file = resolve(join(base, relative));
        if (!file.startsWith(base + sep)) return next();
        let stat: Stats;
        try {
            stat = statSync(file);
        } catch {
            return next();
        }
        if (!stat.isFile() || !qdIsCompressible(file, stat.size)) return next();
        options.setHeaders?.(res, file);
        void qdServeCompressed(req, res, file, stat, { cache: options.cache }).then((done) => {
            if (!done) next();
        });
    };
}
