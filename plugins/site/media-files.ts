import type { Readable } from 'stream';

/** What the site plugin uses of the filesystem plugin's file service (`filesystem.files`): the media of a site are files of Files. */
export interface SiteFiles {
    roots(): Promise<Array<{ path: string; name: string; writable: boolean }>>;
    /** Throws when the path is not there (`FileNotFoundError`) or outside the roots (`PermissionDeniedError`). */
    stat(path: string): Promise<{ type: 'file' | 'directory'; name: string; size: number; etag?: string; mime?: string }>;
    /** The up to `max` first bytes of the file. */
    readBytes(path: string, max: number): Promise<Buffer>;
    mkdir(path: string): Promise<void>;
    /** Stores files below `folder` (`rename` conflict policy: a name clash gets ` (2)`). */
    upload(
        folder: string,
        files: Array<{ name: string; size: number; stream(): Readable }>,
        conflict: 'fail' | 'replace' | 'rename',
    ): Promise<{ status: number; results: Array<{ from: string; path?: string; size?: number; etag?: string; error?: string; code?: string }> }>;
    /** Removes a file (used to take back an upload of a change that failed); a file service without it leaves the file. */
    remove?(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<unknown>;
    ops: { readRange(path: string, start: number, end: number): Promise<Readable> };
}

/** True for the error of a path that is not there. */
export function isNotFound(err: unknown): boolean {
    return err instanceof Error && err.name === 'FileNotFoundError';
}

/** The last segment of a path of Files. */
export function baseName(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
}

/** A path as Files holds it: a leading `/`, no trailing `/` (except the root), `//` collapsed. */
export function normalizeFilePath(path: string): string {
    const parts = path.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.');
    return `/${parts.join('/')}`;
}
