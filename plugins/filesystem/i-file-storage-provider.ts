import { Readable } from 'stream';
import { FileEntry, FileRoot, FileStat, SearchOptions, SearchResult, WriteCondition } from './models';

/**
 * Abstraction over file storage backends (in-memory, OS, SQLite, S3, etc.).
 * All paths are virtual and provider-specific.
 *
 * The members from `roots` on are optional: a provider without them works, the filesystem API uses the defaults of
 * {@link storageOps} (`provider-defaults.ts`). A built-in provider implements the ones it can do cheaper.
 */
export interface IFileStorageProvider {
    /** Human-readable provider name (e.g. 'in-memory', 'os', 's3'). */
    readonly name: string;

    /** List entries in a directory. */
    list(path: string): Promise<FileEntry[]>;
    /** Read a file's contents as a UTF-8 string. */
    readFile(path: string): Promise<string>;
    /** Write (create or overwrite) a file. */
    writeFile(path: string, content: string | Buffer): Promise<void>;
    /** Return metadata for a file or directory. */
    stat(path: string): Promise<FileStat>;
    /** Create a directory, optionally creating intermediate parents. */
    mkdir(path: string, recursive?: boolean): Promise<void>;
    /** Remove a file or directory (recursive required for non-empty directories). */
    remove(path: string, recursive?: boolean): Promise<void>;
    /** Copy a file or directory tree from `src` to `dest`. */
    copy(src: string, dest: string): Promise<void>;
    /** Move (rename) a file or directory from `src` to `dest`. */
    move(src: string, dest: string): Promise<void>;
    /** Check whether a path exists. */
    exists(path: string): Promise<boolean>;
    /** Return a readable stream for downloading a file. */
    getDownloadStream(path: string): Promise<Readable>;
    /** Upload raw bytes to a file path. */
    uploadFile(path: string, content: Buffer): Promise<void>;

    /**
     * Write a file from a stream of exactly `size` bytes without holding it in memory (a folder's worth of uploads goes through
     * here). Default: the stream is collected into a buffer and written with `uploadFile`, so only a storage that cannot stream
     * needs nothing. The OS storage streams into a temporary file beside the target and renames it; S3 sends the stream.
     */
    writeStream?(path: string, content: Readable, size: number): Promise<void>;

    /** The top-level folders. Default: one root `/` (writable unless the storage is read-only). */
    roots?(): Promise<FileRoot[]>;
    /**
     * The path as the storage really holds it, with links and case variants resolved (the OS storage: the real path). Used to
     * tell that two different path strings name the same entry. Absent: paths are compared as written.
     */
    identityOf?(path: string): Promise<string>;
    /**
     * A value that changes whenever the file's content changes. Default: hex SHA-256 of `"<size>:<modified ISO>"`, first 32
     * characters (never a hash of the content). The value `list` puts in an entry's `etag` must be the same.
     */
    etag?(path: string): Promise<string>;
    /** A stream of the bytes `start` to `end` (both inclusive, `end` < size) of a file. Default: the full stream, skipped and cut. */
    readRange?(path: string, start: number, end: number): Promise<Readable>;
    /** At most `max` bytes from the start of a file. Default: from the stream. */
    readBytes?(path: string, max: number): Promise<Buffer>;
    /**
     * Write a file when the condition holds, else throw `WriteConflictError` (`ifMatch` differs, or the file is gone) or
     * `FileExistsError` (`ifNoneMatch: '*'` and the file exists); answers the new etag. Default: compare `etag`, then write, under
     * a per-path lock of this process. A storage with a native condition (S3 `If-Match`, SQL `WHERE`) uses it.
     */
    writeFileIf?(path: string, content: Buffer, condition: WriteCondition): Promise<{ etag: string }>;
    /**
     * Entries below `root` whose name contains `q` (case-insensitive), breadth first. Default: a bounded walk over `list`
     * that never follows entries marked `symlink`.
     */
    search?(root: string, q: string, options: SearchOptions): Promise<SearchResult>;
}
