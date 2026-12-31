import { Readable } from 'stream';
import {
    IFileStorageProvider,
    FileEntry,
    FileRoot,
    FileStat,
    FileUsage,
    FileUsageCaller,
    FileUsageProvider,
    FileUsageRegistry,
    FileNotFoundError,
    IsADirectoryError,
    NotADirectoryError,
    PermissionDeniedError,
    defaultEtag,
    getFileUsageRegistry,
    kindOfMime,
    mimeOf,
    storageOps,
    withPathLock,
    StorageOps,
    SearchHit,
} from '@qodalis/server-plugin-filesystem';
import { createLogger } from '../utils/logger';
import { FsApiError, describeError, isFsError } from './fs-errors';
import {
    DEFAULT_MAX_TEXT_BYTES,
    DEFAULT_MAX_UPLOAD_BYTES,
    DEFAULT_MAX_UPLOAD_FILES,
    DEFAULT_MAX_UPLOAD_TOTAL_BYTES,
    DEFAULT_MAX_VISITED,
    DEFAULT_MAX_ZIP_BYTES,
    DEFAULT_MAX_ZIP_ENTRIES,
    DEFAULT_SEARCH_TIMEOUT_MS,
    FileSystemApiOptions,
} from './filesystem-options';
import { assertValidName, baseNameOf, canonicalPath, isSameOrInside, joinPaths, normalizePath, numberedName, parentOf, splitRelativePath } from './paths';
import { ZipEntry, zipStream } from './zip-writer';

const logger = createLogger('FileSystem');

/** The values of `GET /ls`'s `sort`, `dir` and `kind`. */
export const LIST_SORTS = ['name', 'size', 'modified', 'type'] as const;
export const LIST_DIRS = ['asc', 'desc'] as const;
export const LIST_KINDS = ['all', 'file', 'directory', 'image', 'video', 'audio', 'font', 'document'] as const;

/** The limits of the zip format without ZIP64 (16-bit entry count, 32-bit sizes and offsets; 64 MiB of room for the headers). */
export const ZIP_MAX_ENTRIES = 65_535;
export const ZIP_MAX_BYTES = 4 * 1024 ** 3 - 64 * 1024 ** 2;

/** The most paths one `move`, `copy` or `rm` call takes. */
export const MAX_BATCH_ITEMS = 1000;
/** The most results of a `GET /search` page's source (hits kept before paging). */
export const MAX_SEARCH_HITS = 10_000;

export interface ListQuery {
    q?: string;
    sort?: (typeof LIST_SORTS)[number];
    dir?: (typeof LIST_DIRS)[number];
    kind?: (typeof LIST_KINDS)[number];
    /** Include names starting with `.`. */
    hidden?: boolean;
}

export type ConflictPolicy = 'fail' | 'replace' | 'rename';

/** The precondition of a write (values without quotes). */
export interface WritePrecondition {
    ifMatch?: string;
    /** `*`: only when the file does not exist. */
    ifNoneMatch?: string;
    /** No precondition at all (the MCP tools and flows; the HTTP route answers 428 instead). */
    unconditional?: boolean;
}

/** One item of a batch (`move`, `copy`, `rm`, `upload`): `from` is what the caller named, `path` the result path. */
export interface BatchItemResult {
    from: string;
    path?: string;
    size?: number;
    etag?: string;
    error?: string;
    code?: string;
    /** Set when the file usage providers failed (`usage_unknown`): the operation itself went through. */
    warning?: string;
    /** `in_use`: where the file is used. */
    usages?: Array<{ path: string; usages: FileUsage[] }>;
    deleted?: boolean;
}

/** The answer of a batch: 200 when at least one item worked, else the status of the first error. */
export interface BatchOutcome {
    status: number;
    results: BatchItemResult[];
}

export interface UploadFile {
    /** The file name of the part. */
    name: string;
    /** The path of the file below the folder, including its name (folder uploads). */
    relativePath?: string;
    /** Bytes of the file. */
    size: number;
    /** A new stream of the bytes (each call reads the file from the start). */
    stream(): Readable;
}

/** What `planZip` found. */
export interface ZipPlan {
    name: string;
    entries: ZipEntry[];
    totalBytes: number;
}

const enrich = (entry: FileEntry): FileEntry => {
    if (entry.type !== 'file') return entry;
    return { ...entry, mime: entry.mime ?? mimeOf(entry.name), etag: entry.etag ?? defaultEtag(entry.size, entry.modified) };
};

const dirsFirst = (a: FileEntry, b: FileEntry): number => (a.type === b.type ? 0 : a.type === 'directory' ? -1 : 1);
const byName = (a: string, b: string): number => {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};
const extensionOf = (name: string): string => {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

/** Reads and checks the `sort`, `dir`, `kind` and `hidden` query values of `GET /ls` (400 `invalid_request` for an unknown value). */
export function readListQuery(query: Record<string, unknown>): { list: ListQuery; explicit: boolean } {
    const text = (key: string): string | undefined => (typeof query[key] === 'string' && query[key] !== '' ? (query[key] as string) : undefined);
    const choose = <T extends string>(key: string, values: readonly T[]): T | undefined => {
        const value = text(key);
        if (value === undefined) return undefined;
        if (!(values as readonly string[]).includes(value)) throw new FsApiError(400, 'invalid_request', `${key} must be one of ${values.join(', ')}`, { field: key });
        return value as T;
    };
    const hiddenText = text('hidden');
    if (hiddenText !== undefined && hiddenText !== '0' && hiddenText !== '1') throw new FsApiError(400, 'invalid_request', 'hidden must be 0 or 1', { field: 'hidden' });
    const list: ListQuery = {
        q: text('q'),
        sort: choose('sort', LIST_SORTS),
        dir: choose('dir', LIST_DIRS),
        kind: choose('kind', LIST_KINDS),
        hidden: hiddenText === undefined ? undefined : hiddenText === '1',
    };
    return { list, explicit: list.sort !== undefined || list.dir !== undefined || list.kind !== undefined || list.hidden !== undefined };
}

/** Applies a {@link ListQuery}: filters, then orders (folders always first). */
export function applyListQuery(entries: FileEntry[], query: ListQuery, defaults: { hidden: boolean; order: boolean }): FileEntry[] {
    const kind = query.kind ?? 'all';
    const hidden = query.hidden ?? defaults.hidden;
    let result = entries.filter((e) => {
        if (!hidden && e.name.startsWith('.')) return false;
        if (kind === 'file') return e.type === 'file';
        if (kind === 'directory') return e.type === 'directory';
        if (kind === 'all' || e.type === 'directory') return true;
        return kind === kindOfMime(e.mime ?? mimeOf(e.name));
    });
    if (query.q && query.q.trim() !== '') {
        const needle = query.q.trim().toLowerCase();
        result = result.filter((e) => e.name.toLowerCase().includes(needle));
    }
    if (!defaults.order && query.sort === undefined && query.dir === undefined) return result;
    const sort = query.sort ?? 'name';
    const sign = query.dir === 'desc' ? -1 : 1;
    const key = (a: FileEntry, b: FileEntry): number => {
        switch (sort) {
            case 'size':
                return a.size - b.size;
            case 'modified':
                return a.modified < b.modified ? -1 : a.modified > b.modified ? 1 : 0;
            case 'type': {
                const x = extensionOf(a.name);
                const y = extensionOf(b.name);
                return x < y ? -1 : x > y ? 1 : 0;
            }
            default:
                return byName(a.name, b.name);
        }
    };
    return [...result].sort((a, b) => dirsFirst(a, b) || sign * key(a, b) || byName(a.name, b.name));
}

/**
 * The logic of the filesystem API, shared by the HTTP routes, the MCP `fs_*` tools and the server commands: path rules, conditional
 * writes, batches, search, zip plans and the file usage registry. `options` is read per call (the config provider changes it live).
 */
export class FileService {
    readonly ops: StorageOps;

    constructor(
        readonly provider: IFileStorageProvider,
        readonly options: FileSystemApiOptions = {},
        private readonly usage: FileUsageRegistry = getFileUsageRegistry(),
    ) {
        this.ops = storageOps(provider);
    }

    // ----- limits (live)
    get maxUploadBytes(): number {
        return this.options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
    }
    get maxTextBytes(): number {
        return this.options.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
    }
    get maxUploadFiles(): number {
        return this.options.maxUploadFiles ?? DEFAULT_MAX_UPLOAD_FILES;
    }
    get maxUploadTotalBytes(): number {
        return this.options.maxUploadTotalBytes ?? DEFAULT_MAX_UPLOAD_TOTAL_BYTES;
    }
    /** At most 65 535: the zip writer has no ZIP64, so a larger setting is cut to what the format holds. */
    get maxZipEntries(): number {
        return Math.min(this.options.maxZipEntries ?? DEFAULT_MAX_ZIP_ENTRIES, ZIP_MAX_ENTRIES);
    }
    /** At most 4 GiB less room for the headers: 32-bit offsets and sizes, no ZIP64. */
    get maxZipBytes(): number {
        return Math.min(this.options.maxZipBytes ?? DEFAULT_MAX_ZIP_BYTES, ZIP_MAX_BYTES);
    }
    get maxVisited(): number {
        return this.options.maxVisited ?? DEFAULT_MAX_VISITED;
    }
    get searchTimeoutMs(): number {
        return this.options.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
    }

    // ----- reading
    roots(): Promise<FileRoot[]> {
        return this.ops.roots();
    }

    /** The entries of a folder, with `mime` and `etag`, filtered and ordered by `query`. */
    async list(rawPath: string, query: ListQuery = {}, defaults = { hidden: true, order: false }): Promise<FileEntry[]> {
        const path = canonicalPath(rawPath);
        const entries = (await this.provider.list(path)).map(enrich);
        return applyListQuery(entries, query, defaults);
    }

    /** The metadata of a file or folder; files get `etag` and `mime`. */
    async stat(rawPath: string): Promise<FileStat> {
        const path = canonicalPath(rawPath);
        const stat = await this.provider.stat(path);
        if (stat.type !== 'file') return stat;
        return { ...stat, mime: stat.mime ?? mimeOf(stat.name), etag: stat.etag ?? (await this.ops.etag(path)) };
    }

    /** A file's stat, refusing a folder (400 `is_a_directory`). */
    async statFile(rawPath: string): Promise<FileStat> {
        const path = canonicalPath(rawPath);
        const stat = await this.stat(path);
        if (stat.type === 'directory') throw new IsADirectoryError(path);
        return stat;
    }

    /** A text file: 413 `too_large` over `maxTextBytes` (before reading it), 415 `not_text` when it is not valid UTF-8. */
    async cat(rawPath: string): Promise<{ content: string; etag: string }> {
        const path = canonicalPath(rawPath);
        const stat = await this.statFile(path);
        const max = this.maxTextBytes;
        if (stat.size > max) throw new FsApiError(413, 'too_large', `The file is ${stat.size} bytes: at most ${max} can be read as text`, { limit: max });
        const bytes = await this.ops.readBytes(path, max + 1);
        if (bytes.length > max) throw new FsApiError(413, 'too_large', `The file is larger than ${max} bytes`, { limit: max });
        try {
            return { content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), etag: stat.etag! };
        } catch {
            throw new FsApiError(415, 'not_text', 'The file is not valid UTF-8 text');
        }
    }

    /** The up to `max` first bytes of a file. */
    readBytes(path: string, max: number): Promise<Buffer> {
        return this.ops.readBytes(canonicalPath(path), max);
    }

    // ----- writing
    /** Every folder a write would create (the parents that do not exist yet) follows the name rules, as `mkdir` checks them. */
    private async assertNewParentNames(path: string): Promise<void> {
        const missing: string[] = [];
        let folder = parentOf(path);
        while (folder !== '/' && !(await this.provider.exists(folder))) {
            missing.push(baseNameOf(folder));
            folder = parentOf(folder);
        }
        for (const name of missing) assertValidName(name);
    }

    /** A write to a path whose parent folders are missing creates them (the names were checked by `assertNewParentNames`), on every storage. */
    private async ensureParents(path: string): Promise<void> {
        const parent = parentOf(path);
        if (parent !== '/' && !(await this.provider.exists(parent))) await this.provider.mkdir(parent, true);
    }

    /** Creates folders (and missing parents); the new (last) name follows the name rules. */
    async mkdir(rawPath: string): Promise<void> {
        // every segment: the ones that do not exist yet are created with the name given here
        for (const segment of normalizePath(rawPath).split('/').filter((x) => x !== '')) assertValidName(segment);
        const path = canonicalPath(rawPath);
        await this.provider.mkdir(path, true);
    }

    /**
     * Writes a file. `If-Match` (an etag): 412 `conflict` (with the current `etag`, `null` when the file is gone) when it differs;
     * `If-None-Match: *`: 409 `exists` when the file is there; neither (and not `unconditional`): 428 `precondition_required`.
     */
    async write(rawPath: string, content: Buffer, precondition: WritePrecondition): Promise<{ etag: string; size: number; modified: string }> {
        assertValidName(baseNameOf(rawPath));
        const path = canonicalPath(rawPath);
        await this.assertNewParentNames(path);
        const max = this.maxUploadBytes;
        if (content.length > max) throw new FsApiError(413, 'too_large', `File too large: the upload limit is ${max} bytes`, { limit: max });
        let etag: string;
        let existed = true;
        if (precondition.unconditional && precondition.ifMatch === undefined && precondition.ifNoneMatch === undefined) {
            existed = await this.provider.exists(path);
            await this.ensureParents(path);
            await this.provider.writeFile(path, content);
            etag = await this.ops.etag(path);
        } else {
            let ifMatch = precondition.ifMatch;
            if (ifMatch === undefined && precondition.ifNoneMatch === undefined) {
                throw new FsApiError(428, 'precondition_required', 'Send If-Match with the etag you read, or If-None-Match: * to create a file');
            }
            if (ifMatch === '*') {
                // "any existing file": the condition is the etag it has now
                ifMatch = await this.ops.etag(path).catch((err) => {
                    if (isFsError(err, FileNotFoundError)) return '';
                    throw err;
                });
            }
            if (precondition.ifNoneMatch !== undefined && precondition.ifNoneMatch !== '*') {
                throw new FsApiError(400, 'invalid_request', 'If-None-Match must be *', { field: 'If-None-Match' });
            }
            existed = ifMatch !== undefined;
            if (!existed) await this.ensureParents(path);
            etag = (await this.ops.writeFileIf(path, content, { ifMatch, ifNoneMatch: precondition.ifNoneMatch })).etag;
        }
        if (existed) await this.notify([path], 'onChanged', (p) => [p]);
        const stat = await this.provider.stat(path);
        return { etag, size: stat.size, modified: stat.modified };
    }

    // ----- rename, move, copy, remove
    /** A new name in the same folder (409 `exists`); a used file's links follow it. */
    async rename(path: string, name: unknown): Promise<{ path: string; warning?: string }> {
        assertValidName(name);
        const from = canonicalPath(path);
        const dest = joinPaths(parentOf(from), name);
        if (dest === from) return { path: dest };
        if (await this.provider.exists(dest)) throw new FsApiError(409, 'exists', `Path already exists: ${dest}`);
        const warning = await this.relocate(from, dest);
        return { path: dest, ...(warning ? { warning } : {}) };
    }

    /** Moves each of `from` into the folder `to` (per item results). */
    async move(from: unknown, to: unknown, overwrite = false): Promise<BatchOutcome> {
        const sources = this.readSources(from);
        const folder = await this.targetFolder(to);
        return this.batch(sources, async (source) => {
            const src = canonicalPath(source, 'from');
            const dest = joinPaths(folder, baseNameOf(src));
            if (src === '/') throw new FsApiError(400, 'invalid_target', 'The root cannot be moved');
            if (dest === src) return { path: dest };
            const stat = await this.provider.stat(src);
            if (stat.type === 'directory' && (await this.isInside(src, folder))) throw new FsApiError(400, 'invalid_target', 'A folder cannot be moved into itself');
            let overwriteWarning: string | undefined;
            if (await this.provider.exists(dest)) {
                if (!overwrite) throw new FsApiError(409, 'exists', `Path already exists: ${dest}`);
                await this.assertOverwritable(src, dest);
                overwriteWarning = await this.clearDestination(dest);
            }
            const warning = (await this.relocate(src, dest)) ?? overwriteWarning;
            return { path: dest, ...(warning ? { warning } : {}) };
        });
    }

    /** Copies each of `from` into the folder `to`; a name clash without `overwrite` gets ` (2)`, ` (3)` ... before the extension. */
    async copy(from: unknown, to: unknown, overwrite = false): Promise<BatchOutcome> {
        const sources = this.readSources(from);
        const folder = await this.targetFolder(to);
        return this.batch(sources, async (source) => {
            const src = canonicalPath(source, 'from');
            if (src === '/') throw new FsApiError(400, 'invalid_target', 'The root cannot be copied');
            const stat = await this.provider.stat(src);
            if (stat.type === 'directory' && (await this.isInside(src, folder))) throw new FsApiError(400, 'invalid_target', 'A folder cannot be copied into itself');
            const name = baseNameOf(src);
            let dest = joinPaths(folder, name);
            let warning: string | undefined;
            if (await this.provider.exists(dest)) {
                if (overwrite && dest !== src) {
                    await this.assertOverwritable(src, dest);
                    warning = await this.clearDestination(dest);
                } else {
                    for (let n = 2; ; n++) {
                        dest = joinPaths(folder, numberedName(name, n, stat.type === 'file'));
                        if (!(await this.provider.exists(dest))) break;
                        if (n > 10_000) throw new FsApiError(409, 'exists', 'No free name found');
                    }
                }
            }
            await this.provider.copy(src, dest);
            return { path: dest, ...(warning ? { warning } : {}) };
        });
    }

    /** The path as the storage really holds it (a storage that has links or case folding resolves them; others keep the path). */
    private async identityOf(path: string): Promise<string> {
        return this.provider.identityOf ? normalizePath(await this.provider.identityOf(path)) : path;
    }

    /** True when `inner` is `outer` or below it, also through links or case variants the storage resolves. */
    private async isInside(outer: string, inner: string): Promise<boolean> {
        return isSameOrInside(outer, inner) || isSameOrInside(await this.identityOf(outer), await this.identityOf(inner));
    }

    /**
     * Removes what an overwrite replaces. A file is replaced: a provider that uses it hears `onChanged`. A folder is deleted: the delete
     * guard runs (409 `in_use` when a used file is inside) and the providers hear `onRemoved`. Answers the `usage_unknown` warning.
     */
    private async clearDestination(dest: string): Promise<string | undefined> {
        const stat = await this.provider.stat(dest);
        if (stat.type === 'directory') return (await this.remove(dest, { recursive: true })).warning;
        await this.provider.remove(dest, true);
        return this.notify([dest], 'onChanged', (p) => [p]);
    }

    /** An overwrite deletes the destination first: refused (400 `invalid_target`) when that would delete the source itself. */
    private async assertOverwritable(src: string, dest: string): Promise<void> {
        if (await this.isInside(dest, src)) {
            throw new FsApiError(400, 'invalid_target', 'The destination is the source or contains it: overwriting would delete the source');
        }
    }

    /**
     * Deletes a file or folder. A used file, or a folder with a used file inside, is refused (409 `in_use` with the usages) unless
     * `force`. `recursive` defaults to true (what `DELETE /rm` always did).
     */
    async remove(path: string, options: { recursive?: boolean; force?: boolean; caller?: FileUsageCaller } = {}): Promise<{ path: string; warning?: string }> {
        const target = canonicalPath(path);
        if (target === '/') throw new FsApiError(400, 'invalid_target', 'The root cannot be deleted');
        const stat = await this.provider.stat(target);
        let warning: string | undefined;
        let used: Array<{ provider: FileUsageProvider; map: Map<string, FileUsage[]> }> = [];
        if (this.usage.size > 0) {
            const found = await this.usedUnder(target, stat.type === 'directory', options.caller);
            used = found.used;
            if (found.unknown) warning = 'usage_unknown';
            const listed = this.listUsages(used);
            if (!options.force && listed.length > 0) {
                throw new FsApiError(409, 'in_use', `The file is used: ${listed.map((u) => u.path).join(', ')}`, { usages: listed });
            }
        }
        await this.provider.remove(target, options.recursive ?? true);
        for (const { provider, map } of used) {
            for (const usedPath of map.keys()) {
                try {
                    await provider.onRemoved?.(usedPath);
                } catch (err) {
                    logger.warn('File usage provider %s failed on removal of %s: %s', provider.plugin, usedPath, (err as Error).message);
                    warning = 'usage_unknown';
                }
            }
        }
        return { path: target, ...(warning ? { warning } : {}) };
    }

    /** Deletes several (per item results; `usages` on an `in_use` item). */
    async removeMany(paths: unknown, options: { recursive?: boolean; force?: boolean; caller?: FileUsageCaller } = {}): Promise<BatchOutcome> {
        return this.batch(this.readSources(paths, 'paths'), async (path) => {
            const result = await this.remove(path, options);
            return { path: result.path, deleted: true, ...(result.warning ? { warning: result.warning } : {}) };
        });
    }

    // ----- upload
    /**
     * Stores the files of a multipart upload below the folder `path`: `conflict` decides what a name clash does (`fail`: that file
     * is an `exists` error, `replace`, `rename`: ` (2)`...). Each file's `relativePath` is checked segment by segment and its
     * folders are created. Per file results.
     */
    async upload(folder: string, files: UploadFile[], conflict: ConflictPolicy): Promise<BatchOutcome> {
        const base = canonicalPath(folder);
        const stat = await this.provider.stat(base);
        if (stat.type !== 'directory') throw new NotADirectoryError(base);
        const outcomes: BatchOutcome = { status: 200, results: [] };
        let firstError: number | undefined;
        for (const file of files) {
            const from = file.relativePath ?? file.name;
            try {
                outcomes.results.push(await this.storeUpload(base, file, conflict));
            } catch (err) {
                const d = describeError(err);
                firstError ??= d.status;
                if (d.status >= 500) logger.error('Upload of %s failed: %s', from, d.detail);
                outcomes.results.push({ from, error: d.message, code: d.code });
            }
        }
        if (outcomes.results.length > 0 && outcomes.results.every((r) => r.error)) outcomes.status = firstError ?? 400;
        return outcomes;
    }

    private async storeUpload(base: string, file: UploadFile, conflict: ConflictPolicy): Promise<BatchItemResult> {
        const from = file.relativePath ?? file.name;
        const segments = file.relativePath !== undefined ? splitRelativePath(file.relativePath) : [file.name];
        if (file.relativePath === undefined) assertValidName(file.name);
        const name = segments[segments.length - 1];
        const max = this.maxUploadBytes;
        if (file.size > max) throw new FsApiError(413, 'too_large', `File too large: the upload limit is ${max} bytes`, { limit: max });
        let folder = base;
        for (const segment of segments.slice(0, -1)) {
            folder = joinPaths(folder, segment);
        }
        if (folder !== base) await this.provider.mkdir(folder, true);
        let dest = joinPaths(folder, name);
        let replaced = false;
        if (await this.provider.exists(dest)) {
            if (conflict === 'fail') throw new FsApiError(409, 'exists', `Path already exists: ${dest}`);
            if (conflict === 'replace') {
                replaced = true;
            } else {
                for (let n = 2; ; n++) {
                    dest = joinPaths(folder, numberedName(name, n));
                    if (!(await this.provider.exists(dest))) break;
                    if (n > 10_000) throw new FsApiError(409, 'exists', 'No free name found');
                }
            }
        }
        await this.ops.writeStream(dest, file.stream(), file.size);
        const warning = replaced ? await this.notify([dest], 'onChanged', (p) => [p]) : undefined;
        return { from, path: dest, size: file.size, etag: await this.ops.etag(dest), ...(warning ? { warning } : {}) };
    }

    /** The upload of before: the file lands exactly at `path`, replacing what is there. */
    async uploadAt(rawPath: string, file: { size: number; stream(): Readable }): Promise<{ path: string; size: number }> {
        assertValidName(baseNameOf(rawPath));
        const path = canonicalPath(rawPath);
        await this.assertNewParentNames(path);
        const max = this.maxUploadBytes;
        if (file.size > max) throw new FsApiError(413, 'too_large', `File too large: the upload limit is ${max} bytes`, { limit: max });
        const existed = this.usage.size > 0 && (await this.provider.exists(path));
        await this.ensureParents(path);
        await this.ops.writeStream(path, file.stream(), file.size);
        if (existed) await this.notify([path], 'onChanged', (p) => [p]);
        return { path, size: file.size };
    }

    /**
     * `write` for a body too large to hold (a spooled file): the condition is checked under the per-path lock of this process, then
     * the stream is written. (Small bodies go through `write`, which uses a storage's native condition, e.g. S3's.)
     */
    async writeStreamed(rawPath: string, file: { size: number; stream(): Readable }, precondition: WritePrecondition): Promise<{ etag: string; size: number; modified: string }> {
        assertValidName(baseNameOf(rawPath));
        const path = canonicalPath(rawPath);
        await this.assertNewParentNames(path);
        const max = this.maxUploadBytes;
        if (file.size > max) throw new FsApiError(413, 'too_large', `File too large: the upload limit is ${max} bytes`, { limit: max });
        if (precondition.ifMatch === undefined && precondition.ifNoneMatch === undefined && !precondition.unconditional) {
            throw new FsApiError(428, 'precondition_required', 'Send If-Match with the etag you read, or If-None-Match: * to create a file');
        }
        if (precondition.ifNoneMatch !== undefined && precondition.ifNoneMatch !== '*') {
            throw new FsApiError(400, 'invalid_request', 'If-None-Match must be *', { field: 'If-None-Match' });
        }
        const existed = await withPathLock(this.provider, path, async () => {
            let current: string | null = null;
            try {
                current = await this.ops.etag(path);
            } catch (err) {
                if (!isFsError(err, FileNotFoundError)) throw err;
            }
            if (precondition.ifNoneMatch === '*' && current !== null) throw new FsApiError(409, 'exists', `Path already exists: ${path}`);
            if (precondition.ifMatch !== undefined && (current === null || (precondition.ifMatch !== '*' && precondition.ifMatch !== current))) {
                throw new FsApiError(412, 'conflict', 'The file changed since it was read', { etag: current });
            }
            if (current === null) await this.ensureParents(path);
            await this.ops.writeStream(path, file.stream(), file.size);
            return current !== null;
        });
        if (existed) await this.notify([path], 'onChanged', (p) => [p]);
        const stat = await this.provider.stat(path);
        return { etag: await this.ops.etag(path), size: stat.size, modified: stat.modified };
    }

    // ----- search
    /** Entries below `root` whose name contains `q`: stops at `maxVisited` entries or `searchTimeoutMs` (`truncated`). */
    async search(root: string, q: unknown): Promise<{ items: SearchHit[]; truncated: boolean }> {
        if (typeof q !== 'string' || q.trim() === '') throw new FsApiError(400, 'invalid_request', 'Missing required query parameter: q', { field: 'q' });
        const result = await this.ops.search(canonicalPath(root), q, { limit: MAX_SEARCH_HITS, maxVisited: this.maxVisited, timeoutMs: this.searchTimeoutMs });
        const items = result.items.map((hit) => ({ ...enrich(hit), path: hit.path }) as SearchHit);
        items.sort((a, b) => byName(a.path, b.path));
        return { items, truncated: result.truncated };
    }

    // ----- usage
    /** Where each path is used (a folder: what is used below it). */
    async usages(paths: unknown, caller?: FileUsageCaller): Promise<{ items: Array<{ path: string; usages: FileUsage[] }>; warning?: string }> {
        const requested = this.readSources(paths, 'paths').map((p) => canonicalPath(p));
        const items: Array<{ path: string; usages: FileUsage[] }> = [];
        let unknown = false;
        for (const path of requested) {
            const merged: FileUsage[] = [];
            if (this.usage.size > 0) {
                const stat = await this.provider.stat(path);
                const found = await this.usedUnder(path, stat.type === 'directory', caller);
                unknown ||= found.unknown;
                for (const { map } of found.used) for (const list of map.values()) for (const u of list) {
                    if (!merged.some((m) => m.plugin === u.plugin && m.label === u.label && m.link === u.link)) merged.push(u);
                }
            }
            items.push({ path, usages: merged });
        }
        return { items, ...(unknown ? { warning: 'usage_unknown' } : {}) };
    }

    // ----- zip
    /**
     * The entries of a zip of `paths`, stored relative to their common folder. Checked here, before any byte is sent: the limits
     * `maxZipEntries` and `maxZipBytes` (413 `too_large`). Symbolic links are skipped, never followed.
     */
    async planZip(paths: unknown, name?: unknown): Promise<ZipPlan> {
        const selected = [...new Set(this.readSources(paths, 'paths').map((p) => canonicalPath(p)))];
        if (selected.includes('/')) throw new FsApiError(400, 'invalid_target', 'The root cannot be zipped');
        let archive = 'files.zip';
        if (name !== undefined && name !== null && name !== '') {
            assertValidName(name);
            archive = name.toLowerCase().endsWith('.zip') ? name : `${name}.zip`;
        } else if (selected.length === 1) {
            archive = `${baseNameOf(selected[0])}.zip`;
        }
        const common = commonFolder(selected.map(parentOf));
        const maxEntries = this.maxZipEntries;
        const maxBytes = this.maxZipBytes;
        const entries: ZipEntry[] = [];
        const seen = new Set<string>();
        let totalBytes = 0;
        const tooLarge = (what: string, limit: number): never => {
            throw new FsApiError(413, 'too_large', `The zip would have too many ${what}: the limit is ${limit}`, { limit });
        };
        const add = (rawName: string, entry: FileEntry, path?: string): void => {
            const zipName = safeZipName(rawName);
            if (zipName === '' || zipName === '/' || seen.has(zipName)) return;
            seen.add(zipName);
            if (entries.length >= maxEntries) tooLarge('entries', maxEntries);
            if (entry.type === 'file') {
                totalBytes += entry.size;
                if (totalBytes > maxBytes) tooLarge('bytes', maxBytes);
            }
            const modified = entry.modified ? new Date(entry.modified) : new Date();
            entries.push({
                name: zipName,
                modified: Number.isNaN(modified.getTime()) ? new Date() : modified,
                size: entry.size,
                ...(entry.type === 'file' && path ? { open: () => this.provider.getDownloadStream(path) } : {}),
            });
        };
        const relative = (path: string): string => (common === '/' ? path.slice(1) : path.slice(common.length + 1));
        for (const path of selected) {
            const parentEntries = await this.provider.list(parentOf(path));
            const entry = parentEntries.find((e) => e.name === baseNameOf(path));
            if (!entry) throw new FileNotFoundError(path);
            if (entry.symlink) throw new FsApiError(400, 'invalid_target', 'Symbolic links are not zipped');
            if (entry.type === 'file') {
                add(relative(path), entry, path);
                continue;
            }
            add(`${relative(path)}/`, entry);
            const queue = [path];
            while (queue.length > 0) {
                const folder = queue.shift()!;
                for (const child of await this.provider.list(folder)) {
                    if (child.symlink) continue;
                    const childPath = joinPaths(folder, child.name);
                    if (child.type === 'directory') {
                        add(`${relative(childPath)}/`, child);
                        queue.push(childPath);
                    } else {
                        add(relative(childPath), child, childPath);
                    }
                }
            }
        }
        return { name: archive, entries, totalBytes };
    }

    /** The zip of a plan as a stream. */
    zip(plan: ZipPlan): Readable {
        return zipStream(plan.entries, plan.totalBytes + 1024);
    }

    // ----- internals
    private readSources(value: unknown, field = 'from'): string[] {
        if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BATCH_ITEMS || !value.every((v) => typeof v === 'string' && v !== '')) {
            throw new FsApiError(400, 'invalid_request', `${field} must be a list of 1 to ${MAX_BATCH_ITEMS} paths`, { field });
        }
        return value as string[];
    }

    private async targetFolder(to: unknown): Promise<string> {
        if (typeof to !== 'string' || to === '') throw new FsApiError(400, 'invalid_request', 'Missing required field: to', { field: 'to' });
        const folder = canonicalPath(to, 'to');
        const stat = await this.provider.stat(folder);
        if (stat.type !== 'directory') throw new NotADirectoryError(folder);
        return folder;
    }

    private async batch(items: string[], fn: (item: string) => Promise<Partial<BatchItemResult>>): Promise<BatchOutcome> {
        const results: BatchItemResult[] = [];
        let firstError: number | undefined;
        for (const from of items) {
            try {
                results.push({ from, ...(await fn(from)) });
            } catch (err) {
                const d = describeError(err);
                firstError ??= d.status;
                if (d.status >= 500) logger.error('Failed on %s: %s', from, d.detail);
                results.push({ from, error: d.message, code: d.code, ...(d.code === 'in_use' ? { usages: d.extra.usages as BatchItemResult['usages'] } : {}) });
            }
        }
        return { status: results.every((r) => r.error) ? (firstError ?? 400) : 200, results };
    }

    /** Moves `from` to `dest` and tells the usage providers (the files used below `from` follow). */
    private async relocate(from: string, dest: string): Promise<string | undefined> {
        const stat = await this.provider.stat(from);
        const found = this.usage.size > 0 ? await this.usedUnder(from, stat.type === 'directory') : { used: [], unknown: false };
        await this.provider.move(from, dest);
        let warning = found.unknown ? 'usage_unknown' : undefined;
        for (const { provider, map } of found.used) {
            for (const usedPath of map.keys()) {
                const target = usedPath === from ? dest : dest + usedPath.slice(from.length);
                try {
                    await provider.onMoved?.(usedPath, target);
                } catch (err) {
                    logger.warn('File usage provider %s failed on move of %s: %s', provider.plugin, usedPath, (err as Error).message);
                    warning = 'usage_unknown';
                }
            }
        }
        return warning;
    }

    /** Calls `hook` of every provider that reports usage for the paths; returns `usage_unknown` when one failed. */
    private async notify(paths: string[], hook: 'onChanged', args: (path: string) => [string]): Promise<string | undefined> {
        if (this.usage.size === 0) return undefined;
        let warning: string | undefined;
        for (const provider of this.usage.list()) {
            try {
                const map = await provider.usages(paths);
                for (const [path, list] of map) {
                    if (list.length > 0) await provider[hook]?.(...args(path));
                }
            } catch (err) {
                logger.warn('File usage provider %s failed: %s', provider.plugin, (err as Error).message);
                warning = 'usage_unknown';
            }
        }
        return warning;
    }

    /** The usages at `path` or (a folder) below it, per provider. A provider that throws is skipped: `unknown`. */
    private async usedUnder(path: string, isFolder: boolean, caller?: FileUsageCaller): Promise<{ used: Array<{ provider: FileUsageProvider; map: Map<string, FileUsage[]> }>; unknown: boolean }> {
        const used: Array<{ provider: FileUsageProvider; map: Map<string, FileUsage[]> }> = [];
        let unknown = false;
        let below: string[] | undefined;
        for (const provider of this.usage.list()) {
            try {
                let map: Map<string, FileUsage[]>;
                if (!isFolder) {
                    map = await provider.usages([path], caller);
                } else if (provider.usagesUnder) {
                    map = await provider.usagesUnder(path, caller);
                } else {
                    if (below === undefined) {
                        const walked = await this.filesBelow(path);
                        below = walked.files;
                        if (walked.truncated) {
                            // Used files beyond the walk are not seen: the operation goes through and says so, as for a provider that fails
                            logger.warn('File usage of %s could not be checked below %d entries (maxVisited): usage_unknown', path, this.maxVisited);
                            unknown = true;
                        }
                    }
                    map = below.length > 0 ? await provider.usages(below, caller) : new Map();
                }
                const filtered = new Map([...map].filter(([, list]) => list.length > 0));
                if (filtered.size > 0) used.push({ provider, map: filtered });
            } catch (err) {
                logger.warn('File usage provider %s failed: %s', provider.plugin, (err as Error).message);
                unknown = true;
            }
        }
        return { used, unknown };
    }

    private listUsages(used: Array<{ map: Map<string, FileUsage[]> }>): Array<{ path: string; usages: FileUsage[] }> {
        const byPath = new Map<string, FileUsage[]>();
        for (const { map } of used) for (const [path, list] of map) byPath.set(path, [...(byPath.get(path) ?? []), ...list]);
        return [...byPath].map(([path, usages]) => ({ path, usages }));
    }

    /** Every file below a folder (bounded by `maxVisited`; symbolic links are not followed). */
    private async filesBelow(folder: string): Promise<{ files: string[]; truncated: boolean }> {
        const files: string[] = [];
        const queue = [folder];
        let visited = 0;
        while (queue.length > 0 && visited < this.maxVisited) {
            const current = queue.shift()!;
            let entries: FileEntry[];
            try {
                entries = await this.provider.list(current);
            } catch (err) {
                if (isFsError(err, PermissionDeniedError) || isFsError(err, FileNotFoundError)) continue;
                throw err;
            }
            for (const entry of entries) {
                visited++;
                if (entry.symlink) continue;
                const path = joinPaths(current, entry.name);
                if (entry.type === 'directory') queue.push(path);
                else files.push(path);
            }
        }
        return { files, truncated: queue.length > 0 };
    }
}

/** An entry name that unpacks inside the target folder: `\\` becomes `_`, `.`, `..` and empty segments are dropped (a trailing `/` stays). */
export function safeZipName(name: string): string {
    const folder = name.endsWith('/');
    const parts = name.replace(/\\/g, '_').split('/').filter((p) => p !== '' && p !== '.' && p !== '..');
    return parts.length === 0 ? '' : parts.join('/') + (folder ? '/' : '');
}

/** The longest folder that contains every one of `folders`. */
function commonFolder(folders: string[]): string {
    let common = folders[0].split('/');
    for (const folder of folders.slice(1)) {
        const parts = folder.split('/');
        let i = 0;
        while (i < common.length && i < parts.length && common[i] === parts[i]) i++;
        common = common.slice(0, i);
    }
    const joined = common.join('/');
    return joined === '' ? '/' : joined;
}
