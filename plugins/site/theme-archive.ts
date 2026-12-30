/**
 * The one place the plugin reads and writes theme archives (`.zip`). The reader is the engine's: the same checks (overlapping entries, bombs, symbolic links,
 * paths, sizes) as `site-engine theme check`, so the three servers accept the same files.
 */
import { readZip, writeZip, ZipError } from '@qodalis/site-engine/zip';
import type { PackageFile } from '@qodalis/site-engine';
import { SiteError } from './model';

export { ZipError };

/** The files of an uploaded archive; a bad archive is a {@link SiteError} 400 (413 for a size) whose code is the engine's (`invalid_archive`, `too_many_files`, `package_too_large`, ...). */
export function readArchive(bytes: Uint8Array): { files: PackageFile[]; packedSize: number } {
    try {
        return readZip(bytes);
    } catch (err) {
        if (err instanceof ZipError) throw new SiteError(err.message, err.code === 'package_too_large' || err.code === 'file_too_large' ? 413 : 400, 'file', err.code);
        throw err;
    }
}

/** An archive of the files: sorted, stored, fixed timestamps, so the same files give the same bytes. */
export function writeArchive(files: PackageFile[]): Buffer {
    return Buffer.from(writeZip(files));
}
