import { createHash } from 'crypto';
import { Readable } from 'stream';
import { IFileStorageProvider } from './i-file-storage-provider';
import { FileEntry, FileRoot, SearchHit, SearchOptions, SearchResult, WriteCondition } from './models';
import { FileExistsError, FileNotFoundError, IsADirectoryError, WriteConflictError } from './errors';

/** Joins a folder path and a name with one `/`. */
export function joinPath(folder: string, name: string): string {
    return folder.endsWith('/') ? folder + name : `${folder}/${name}`;
}

/** The default etag: hex SHA-256 of `"<size>:<modified ISO>"`, first 32 characters. */
export function defaultEtag(size: number, modified: string): string {
    return createHash('sha256').update(`${size}:${modified}`).digest('hex').slice(0, 32);
}

/** The per-path locks, by the object they belong to. */
const locks = new WeakMap<object, Map<string, Promise<unknown>>>();

/** Runs `fn` after every earlier call for the same `(owner, key)` finished (a per-path lock of this process). */
export async function withPathLock<T>(owner: object, key: string, fn: () => Promise<T>): Promise<T> {
    let map = locks.get(owner);
    if (!map) locks.set(owner, (map = new Map()));
    const previous = map.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const chain = previous.then(() => mine);
    map.set(key, chain);
    await previous.catch(() => undefined);
    try {
        return await fn();
    } finally {
        release();
        if (map.get(key) === chain) map.delete(key);
    }
}

/** Reads a stream into a buffer of at most `max` bytes (the rest is dropped). */
async function bufferOf(stream: Readable, max: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        for await (const chunk of stream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            chunks.push(buf);
            total += buf.length;
            if (total >= max) break;
        }
    } finally {
        stream.destroy();
    }
    const all = Buffer.concat(chunks);
    return all.length > max ? all.subarray(0, max) : all;
}

/** A stream that skips `start` bytes of `source` and ends after `end - start + 1` bytes. */
function sliceStream(source: Readable, start: number, end: number): Readable {
    let position = 0;
    async function* generate(): AsyncGenerator<Buffer> {
        try {
            for await (const chunk of source) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                const from = Math.max(start - position, 0);
                const to = Math.min(end - position + 1, buf.length);
                position += buf.length;
                if (to > from) yield buf.subarray(from, to);
                if (position > end) return;
            }
        } finally {
            source.destroy();
        }
    }
    return Readable.from(generate(), { objectMode: false });
}

/** The default breadth-first `search` over `list`: never follows an entry marked `symlink`, stops at the limits. */
export async function defaultSearch(provider: IFileStorageProvider, root: string, q: string, options: SearchOptions): Promise<SearchResult> {
    const needle = q.trim().toLowerCase();
    const items: SearchHit[] = [];
    const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : Number.POSITIVE_INFINITY;
    let visited = 0;
    let truncated = false;
    const queue: string[] = [root];
    while (queue.length > 0 && !truncated) {
        const folder = queue.shift()!;
        let entries: FileEntry[];
        try {
            entries = await provider.list(folder);
        } catch (err) {
            // the root must exist; a folder that vanished or cannot be read below it is skipped
            if (folder === root) throw err;
            continue;
        }
        for (const entry of entries) {
            if (visited >= options.maxVisited || Date.now() > deadline) {
                truncated = true;
                break;
            }
            visited++;
            const path = joinPath(folder, entry.name);
            if (needle === '' || entry.name.toLowerCase().includes(needle)) {
                if (items.length >= options.limit) {
                    truncated = true;
                    break;
                }
                items.push({ ...entry, path });
            }
            if (entry.type === 'directory' && !entry.symlink) queue.push(path);
        }
    }
    return { items, truncated };
}

/** The members of {@link IFileStorageProvider} that may be missing, each with its native version or the default. */
export interface StorageOps {
    roots(): Promise<FileRoot[]>;
    etag(path: string): Promise<string>;
    readRange(path: string, start: number, end: number): Promise<Readable>;
    readBytes(path: string, max: number): Promise<Buffer>;
    writeFileIf(path: string, content: Buffer, condition: WriteCondition): Promise<{ etag: string }>;
    writeStream(path: string, content: Readable, size: number): Promise<void>;
    search(root: string, q: string, options: SearchOptions): Promise<SearchResult>;
}

/**
 * The one place of the defaults for the optional members: `storageOps(provider).etag(path)` calls the provider's `etag` when it
 * has one, else computes the default from `stat`. A third-party provider with only the original members works through it.
 */
export function storageOps(provider: IFileStorageProvider): StorageOps {
    return {
        roots: async () => {
            if (typeof provider.roots === 'function') return provider.roots();
            // read-only storages (`readOnlyFileStorage`) answer writable: false themselves
            return [{ path: '/', name: '/', writable: true }];
        },
        etag: async (path) => {
            if (typeof provider.etag === 'function') return provider.etag(path);
            const stat = await provider.stat(path);
            if (stat.type === 'directory') throw new IsADirectoryError(path);
            // a storage that fills `FileStat.etag` without an `etag` member is still asked the same thing everywhere
            return stat.etag ?? defaultEtag(stat.size, stat.modified);
        },
        readRange: async (path, start, end) => {
            if (typeof provider.readRange === 'function') return provider.readRange(path, start, end);
            return sliceStream(await provider.getDownloadStream(path), start, end);
        },
        readBytes: async (path, max) => {
            if (typeof provider.readBytes === 'function') return provider.readBytes(path, max);
            return bufferOf(await provider.getDownloadStream(path), max);
        },
        writeFileIf: async (path, content, condition) => {
            if (typeof provider.writeFileIf === 'function') return provider.writeFileIf(path, content, condition);
            return withPathLock(provider, path, async () => {
                const ops = storageOps(provider);
                let current: string | null = null;
                try {
                    current = await ops.etag(path);
                } catch (err) {
                    if (!(err instanceof FileNotFoundError) && (err as Error)?.name !== 'FileNotFoundError') throw err;
                }
                if (condition.ifNoneMatch === '*' && current !== null) throw new FileExistsError(path);
                if (condition.ifMatch !== undefined && (current === null || current !== condition.ifMatch)) throw new WriteConflictError(path, current);
                await provider.writeFile(path, content);
                return { etag: await ops.etag(path) };
            });
        },
        writeStream: async (path, content, size) => {
            if (typeof provider.writeStream === 'function') return provider.writeStream(path, content, size);
            // A storage that cannot stream: the bytes are held for this one write
            await provider.uploadFile(path, await bufferOf(content, Number.MAX_SAFE_INTEGER));
        },
        search: async (root, q, options) => {
            if (typeof provider.search === 'function') return provider.search(root, q, options);
            return defaultSearch(provider, root, q, options);
        },
    };
}
