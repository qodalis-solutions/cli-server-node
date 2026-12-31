/**
 * The one place the plugin reads and writes theme archives (`.zip`). The reader is the engine's: the same checks (overlapping entries, bombs, symbolic links,
 * paths, sizes) as `site-engine theme check`, so the three servers accept the same files.
 */
import type { PackageFile } from '@qodalis/site-engine';
import { SiteError } from './model';

// The reader uses node:zlib, so the engine keeps it out of its main entry: the subpath `@qodalis/site-engine/zip`. The types come from its file (the plugin's
// module resolution does not read `exports`); the module is loaded by its subpath.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { readZip, writeZip, ZipError }: typeof import('@qodalis/site-engine/dist/zip') = require('@qodalis/site-engine/zip');

export { ZipError };

/** The files of an uploaded archive; a bad archive is a {@link SiteError} 400 (413 for a size) whose code is the engine's (`invalid_archive`, `too_many_files`, `package_too_large`, ...). */
export function readArchive(bytes: Uint8Array): { files: PackageFile[]; packedSize: number } {
    // The engine's zip reader decodes a name as UTF-8 and a decoder drops a leading byte-order mark, so `\ufeffstyles/x.css` would arrive as `styles/x.css`. A name is ASCII bytes
    // (0x20..0x7e, no backslash) in a zip as in a store tarball: the names of the central directory are checked as bytes before the engine reads them.
    const bad = badEntryName(bytes);
    if (bad) throw new SiteError(`The name of a file in the archive is not plain ASCII (${bad})`, 400, 'file', 'invalid_path');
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

/** The first central-directory name with a byte outside 0x20..0x7e or a backslash, shown with the bytes escaped; undefined when all are fine or the directory cannot be walked (the engine's reader then decides). */
function badEntryName(bytes: Uint8Array): string | undefined {
    const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
        if (b.readUInt32LE(i) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) return undefined;
    const count = b.readUInt16LE(eocd + 10);
    let p = b.readUInt32LE(eocd + 16);
    for (let n = 0; n < count; n++) {
        if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) return undefined;
        const nameLen = b.readUInt16LE(p + 28);
        const rest = nameLen + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
        if (p + 46 + rest > b.length) return undefined;
        const name = b.subarray(p + 46, p + 46 + nameLen);
        if (name.some((c) => c < 0x20 || c > 0x7e || c === 0x5c)) return Array.from(name.subarray(0, 60), (c) => (c >= 0x20 && c <= 0x7e && c !== 0x5c ? String.fromCharCode(c) : `\\x${c.toString(16).padStart(2, '0')}`)).join('');
        p += 46 + rest;
    }
    return undefined;
}
