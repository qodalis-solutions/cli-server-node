/** Default largest accepted upload: 100 MiB. */
export const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/** Default largest text file `GET /cat` and the editor load: 2 MiB. */
export const DEFAULT_MAX_TEXT_BYTES = 2 * 1024 * 1024;
/** Default most files in one `POST /upload`. */
export const DEFAULT_MAX_UPLOAD_FILES = 50;
/** Default largest `POST /upload` request (all its files together): 1 GiB. */
export const DEFAULT_MAX_UPLOAD_TOTAL_BYTES = 1024 * 1024 * 1024;
/** Default most entries (files and folders) of one zip. */
export const DEFAULT_MAX_ZIP_ENTRIES = 10_000;
/** Default most bytes of one zip: 1 GiB. */
export const DEFAULT_MAX_ZIP_BYTES = 1024 * 1024 * 1024;
/** Default most entries `GET /search` looks at. */
export const DEFAULT_MAX_VISITED = 20_000;
/** Default longest `GET /search`, in milliseconds. */
export const DEFAULT_SEARCH_TIMEOUT_MS = 5_000;

/** Options of the filesystem HTTP API (`/api/qd/fs`). Read per request: the filesystem config provider changes them at runtime. */
export interface FileSystemApiOptions {
    /**
     * Largest file accepted by `POST /upload` and `PUT /write`, in bytes (default 100 MiB,
     * {@link DEFAULT_MAX_UPLOAD_BYTES}). Larger uploads are refused with `413`.
     */
    maxUploadBytes?: number;
    /** Largest text file `GET /cat` answers, in bytes (default 2 MiB); larger: `413 too_large`. */
    maxTextBytes?: number;
    /** Most files in one `POST /upload` (default 50). */
    maxUploadFiles?: number;
    /** Largest `POST /upload` request, all files together, in bytes (default 1 GiB); larger: `413 too_large`. */
    maxUploadTotalBytes?: number;
    /** Most entries of one `POST /zip` (default 10 000); more: `413 too_large`, before the first byte. */
    maxZipEntries?: number;
    /** Most bytes of one `POST /zip` (default 1 GiB); more: `413 too_large`, before the first byte. */
    maxZipBytes?: number;
    /** Most entries `GET /search` looks at (default 20 000); then it stops with `truncated: true`. */
    maxVisited?: number;
    /** Longest `GET /search` in milliseconds (default 5000); then it stops with `truncated: true`. */
    searchTimeoutMs?: number;
}

/** Configuration for the filesystem API access control. */
export interface FileSystemOptions extends FileSystemApiOptions {
    /** Absolute paths that the filesystem API is allowed to access. */
    allowedPaths: string[];
}
