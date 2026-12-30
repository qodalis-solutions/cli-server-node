/** Describes a single entry returned by a directory listing. */
export interface FileEntry {
    name: string;
    type: 'file' | 'directory';
    size: number;
    modified: string;
    permissions?: string;
    /** Files only: changes whenever the content changes (see `IFileStorageProvider.etag`). Filled by the API when the provider leaves it out. */
    etag?: string;
    /** Files only: the media type from the extension (`mimeOf`). Filled by the API. */
    mime?: string;
    /** True for a symbolic link (OS storage): zip and search never follow it. */
    symlink?: boolean;
}

/** Detailed metadata for a file or directory. */
export interface FileStat {
    name: string;
    type: 'file' | 'directory';
    size: number;
    created: string;
    modified: string;
    permissions?: string;
    /** Files only (see {@link FileEntry.etag}). */
    etag?: string;
    /** Files only (see {@link FileEntry.mime}). */
    mime?: string;
}

/** A top-level folder of a storage. */
export interface FileRoot {
    path: string;
    name: string;
    writable: boolean;
}

/** The precondition of `writeFileIf`. Values are etags without quotes; `ifNoneMatch` may be `*`. */
export interface WriteCondition {
    ifMatch?: string;
    ifNoneMatch?: string;
}

/** Limits of a `search`. */
export interface SearchOptions {
    /** The most hits returned (the walk stops, `truncated` is true). */
    limit: number;
    /** The most entries looked at. */
    maxVisited: number;
    /** The longest walk, in milliseconds (default: none). */
    timeoutMs?: number;
}

/** A match of a `search`: the entry and its full path. */
export type SearchHit = FileEntry & { path: string };

/** The result of a `search`. */
export interface SearchResult {
    items: SearchHit[];
    truncated: boolean;
}
