/**
 * The one reader of an npm tarball (gzip of a tar, every path under `package/`) of Qodalis: the Plugin store and the servers
 * copy THIS FILE byte for byte (no other import than node:zlib and Buffer), and the ports to Python and C# do the same by the
 * rules below; all of them run the shared corpus `site-engine/vectors/npm-tarballs.json`. A package that two readers could read
 * differently is the attack (tar smuggling), so this reader refuses everything that is open to interpretation instead of choosing
 * one reading. It returns the files by their path inside the package (order of the map: not specified) or throws `TarballError`
 * with a stable `code`.
 *
 * Rules a port must copy (work on BYTES, never on decoded text; no BOM, normalisation, locale or UTF-16 step exists anywhere):
 *
 *  1. Gzip: all members back to back are one stream (concatenated members are read as one tar). After the last member only zero
 *     bytes may follow, at most `maxTrailingZeros` (1024; real `npm pack` output has none). Bytes after the last member that
 *     start with a zero byte but are not all zero, or are more than that many: `trailing_data`. A first byte after a member that
 *     is not zero must start another valid member, else `bad_gzip` (so "garbage, then zeros" is `bad_gzip`). The CRC and the
 *     size of every member are checked; a cut member is `bad_gzip`. The inflated tar is limited to `maxInflatedBytes` (exactly
 *     that many is fine, one more is `too_large`), checked while inflating.
 *  2. Names are ASCII: every byte of the name and prefix fields is 0x20..0x7e, not a backslash, else `bad_path`. A byte >= 0x80
 *     (so any UTF-8, NFC or NFD text, a BOM, a lone surrogate) is refused: this is what makes limits, comparison and case folding
 *     identical in every language. Names are limits-checked in bytes (= characters) of `package/...` without a folder's final `/`.
 *  3. Case folding is ASCII only: `A`..`Z` become `a`..`z`, nothing else changes. Two paths are the same when equal after it.
 *  4. Conflicts, after folding: a path equal to an earlier file or folder entry is `duplicate` (file twice, folder twice) or
 *     `conflict` (file against folder). A file or folder entry below a path that is already a file, and a file that already has
 *     entries below it (a folder, explicit or only the parent of a later entry), is `conflict`, in either order. A folder entry
 *     above existing files is fine.
 *  5. A header is POSIX ustar: bytes 257..264 are `ustar\0` + `00` exactly, for every entry including pax ones (`bad_header`).
 *     Bytes 265..328 and 500..511 are not read. Only types `0` and `5` are entries; `x` and `g` are pax headers; `L`, `K` are
 *     `gnu_long_name`; `1`, `2` are `link`; every other byte (also NUL) is `bad_type`.
 *  6. A number field (checksum, size, mode, uid, gid, mtime, devmajor, devminor) is octal digits, then only NUL or spaces to the
 *     end of the field (`bad_number`; no leading spaces, no sign, no base 256). Only the checksum and size need digits. Sizes are
 *     read as unsigned 64 bit (at most 12 digits = 36 bits, so no overflow in any language); a size past the end of the data is
 *     `truncated`. The checksum is the sum of the 512 bytes with the checksum field as 8 spaces.
 *  7. Name and prefix fields end at the first NUL and nothing but NUL may follow (`bad_header`). The path is `prefix/name`
 *     when the prefix is not empty. The link name field of an entry must be all zero.
 *  8. Pax headers (at most 64 KiB): records `<length> <key>=<value>\n`, length in decimal without leading zero (1 to 7 digits)
 *     and exact. The key is the bytes up to the first `=` (not empty), read as latin1; only mtime, atime, ctime, uid, gid, uname
 *     and gname are allowed (`path`, `linkpath`, `size` are `pax_path`; other keys `pax_key`; a repeated key `pax_repeated`;
 *     a bad record or no entry after the header `bad_pax`). Values are never interpreted (any bytes). An empty pax body is fine.
 *  9. Padding after a body must be zero (`bad_padding`); a cut body or padding, or a missing end is `truncated`. The end is two
 *     zero blocks, then only zero bytes up to the end of the tar (`trailing_data` otherwise). An archive with no entries is valid.
 * 10. A root other than `package/`, `.`, `..`, empty segments, a leading `/`, a name that is just `package` for a file: refused.
 *     Folder entries need size 0 and may end in one `/`.
 * 11. Limits: `maxFiles` files, `maxFileBytes` for one, `maxTotalBytes` for all (a number equal to the limit is fine, one more is
 *     refused), `maxNameBytes` for a name. `options` can only lower them. Check order only matters for the code of an input with
 *     several faults; the corpus has one fault per case.
 *
 * Why ASCII: real theme packages use ASCII names; Unicode simple case folding of NFC text differs between ICU, Python and .NET
 * versions, so no text rule could be copied exactly.
 */
import { gunzipSync } from 'node:zlib';

export const TARBALL_LIMITS = {
    /** The tar stream after inflating (the files and their headers and padding); checked while inflating. */
    maxInflatedBytes: 42 * 1024 * 1024,
    /** The bytes of all files. */
    maxTotalBytes: 40 * 1024 * 1024,
    maxFiles: 400,
    maxFileBytes: 5 * 1024 * 1024,
    /** A path inside the package, in bytes. */
    maxNameBytes: 200,
    /** Zero bytes allowed after the last gzip member. */
    maxTrailingZeros: 1024,
};

export class TarballError extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = 'TarballError';
    }
}

const fail = (code: string, message: string): never => {
    throw new TarballError(code, message);
};

const BLOCK = 512;
const PAX_KEYS_FORBIDDEN_FIRST = new Set(['path', 'linkpath', 'size']);
const PAX_KEYS_ALLOWED = new Set(['mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname']);
const MAX_PAX_BYTES = 64 * 1024;

/** A field of octal digits, then only NUL or spaces; `empty` says whether a field without digits is allowed. */
function octal(header: Buffer, from: number, to: number, what: string, empty: boolean): number {
    const text = header.toString('latin1', from, to);
    const match = /^([0-7]*)[\0 ]*$/.exec(text);
    if (!match || (match[1] === '' && !empty)) return fail('bad_number', `the ${what} field is not an octal number`);
    return match[1] === '' ? 0 : parseInt(match[1], 8);
}

function checksumOf(header: Buffer): number {
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i];
    return sum;
}

const isZero = (buf: Buffer, from: number, to: number): boolean => {
    for (let i = from; i < to; i++) if (buf[i] !== 0) return false;
    return true;
};

/** A header text field (NUL terminated, nothing but NUL after the terminator): printable ASCII bytes only, as a string. */
function text(header: Buffer, from: number, to: number, what: string): string {
    let end = from;
    while (end < to && header[end] !== 0) end++;
    if (!isZero(header, end, to)) return fail('bad_header', `the ${what} field has data after its end`);
    for (let i = from; i < end; i++) if (header[i] < 0x20 || header[i] > 0x7e) return fail('bad_path', `the ${what} field has a byte that is not printable ASCII`);
    return header.toString('latin1', from, end);
}

/** The records of a pax header, which must be well formed (`<length> key=value\n`, the length exact): the keys, for the checks. */
function paxKeys(data: Buffer): string[] {
    const keys: string[] = [];
    let at = 0;
    while (at < data.length) {
        const space = data.indexOf(0x20, at);
        const lengthText = space < 0 ? '' : data.toString('latin1', at, space);
        if (!/^[1-9][0-9]{0,6}$/.test(lengthText)) return fail('bad_pax', 'a pax record has no valid length');
        const length = Number(lengthText);
        if (at + length > data.length || length < space - at + 4 || data[at + length - 1] !== 0x0a) return fail('bad_pax', 'a pax record is cut or its length is wrong');
        const record = data.toString('latin1', space + 1, at + length - 1);
        const eq = record.indexOf('=');
        if (eq < 1) return fail('bad_pax', 'a pax record has no key');
        const key = record.slice(0, eq);
        if (PAX_KEYS_FORBIDDEN_FIRST.has(key)) return fail('pax_path', `a pax header sets ${key}: the reader takes names and sizes from the ustar header only`);
        if (keys.includes(key)) return fail('pax_repeated', `a pax key (${key}) is repeated`);
        if (!PAX_KEYS_ALLOWED.has(key)) return fail('pax_key', `a pax header sets ${JSON.stringify(key.slice(0, 40))}: only mtime, atime, ctime, uid, gid, uname and gname are allowed`);
        keys.push(key);
        at += length;
    }
    return keys;
}

/** Paths are compared case folded for ASCII only (`A`..`Z` to `a`..`z`); names are ASCII, so nothing else exists. */
const foldedPath = (path: string): string => path.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/** The path of a ustar header (`prefix/name`), checked: under `package/` and made of plain segments. Returns it without `package/`. */
function pathOf(raw: string, directory: boolean): string {
    const name = directory && raw.endsWith('/') ? raw.slice(0, -1) : raw;
    if (name.length > TARBALL_LIMITS.maxNameBytes) return fail('name_too_long', 'a name is longer than 200 bytes');
    if (name.includes('\\')) return fail('bad_path', 'a name has a backslash');
    if (name.startsWith('/')) return fail('bad_path', 'a name is absolute');
    const segments = name.split('/');
    if (segments.some((s) => s === '' || s === '.' || s === '..')) return fail('bad_path', 'a name has an empty, `.` or `..` segment');
    if (segments[0] !== 'package') return fail('bad_root', 'every entry must be under package/');
    return segments.slice(1).join('/');
}

/**
 * The files of an npm tarball, by path inside the package (without `package/`). Throws {@link TarballError}.
 * `options` can only lower the limits.
 */
export function readNpmTarball(bytes: Buffer, options: Partial<typeof TARBALL_LIMITS> = {}): Map<string, Buffer> {
    const limits = { ...TARBALL_LIMITS };
    for (const key of Object.keys(limits) as Array<keyof typeof limits>) {
        const value = options[key];
        if (typeof value === 'number' && value > 0 && value < limits[key]) limits[key] = value;
    }
    let tar: Buffer;
    let used: number;
    try {
        // `bytesWritten` is where the last member ended: node stops at a zero byte after a member and leaves the rest unread
        const result = gunzipSync(bytes, { maxOutputLength: limits.maxInflatedBytes, info: true } as never) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
        tar = result.buffer;
        used = result.engine.bytesWritten;
    } catch (err) {
        const code = (err as { code?: string }).code;
        return fail(code === 'ERR_BUFFER_TOO_LARGE' ? 'too_large' : 'bad_gzip', code === 'ERR_BUFFER_TOO_LARGE' ? 'the package is too large unpacked' : 'the package is not valid gzip');
    }

    if (used < bytes.length && (bytes.length - used > limits.maxTrailingZeros || !isZero(bytes, used, bytes.length))) return fail('trailing_data', 'bytes after the gzip stream are not a few zero bytes');

    const files = new Map<string, Buffer>();
    const seen = new Map<string, 'file' | 'dir'>();
    let total = 0;
    /** Records a file or folder entry by its folded path; refuses a repeat and a file that is also a folder (any order). */
    const claim = (key: string, kind: 'file' | 'dir'): void => {
        const same = seen.get(key);
        if (same) return fail(same === kind ? 'duplicate' : 'conflict', `${key} appears twice`);
        const parts = key.split('/');
        for (let i = 1; i < parts.length; i++) {
            if (seen.get(parts.slice(0, i).join('/')) === 'file') return fail('conflict', `${key} is inside a file`);
        }
        if (kind === 'file') for (const other of seen.keys()) if (other.startsWith(`${key}/`)) return fail('conflict', `${key} is also a folder`);
        seen.set(key, kind);
    };
    let at = 0;
    let afterPax = false;
    let ended = false;
    while (at < tar.length) {
        if (at + BLOCK > tar.length) return fail('truncated', 'the archive ends inside a header');
        const header = tar.subarray(at, at + BLOCK);
        if (isZero(header, 0, BLOCK)) {
            // the end: two zero blocks, then nothing but zeros
            if (afterPax) return fail('bad_pax', 'a pax header is not followed by an entry');
            if (at + 2 * BLOCK > tar.length || !isZero(tar, at, tar.length)) return fail(at + 2 * BLOCK > tar.length ? 'truncated' : 'trailing_data', 'the end of the archive is not two zero blocks and zeros');
            ended = true;
            break;
        }
        if (octal(header, 148, 156, 'checksum', false) !== checksumOf(header)) return fail('bad_checksum', 'a header checksum is wrong');
        const type = String.fromCharCode(header[156]);
        const size = octal(header, 124, 136, 'size', false);
        for (const [from, to, what] of [[100, 108, 'mode'], [108, 116, 'uid'], [116, 124, 'gid'], [136, 148, 'mtime'], [329, 337, 'devmajor'], [337, 345, 'devminor']] as const) {
            octal(header, from, to, what, true);
        }
        const dataStart = at + BLOCK;
        if (dataStart + size > tar.length) return fail('truncated', 'a body is cut');
        const padded = Math.ceil(size / BLOCK) * BLOCK;
        if (dataStart + padded > tar.length) return fail('truncated', 'the padding of a body is cut');
        if (!isZero(tar, dataStart + size, dataStart + padded)) return fail('bad_padding', 'the padding after a body is not zero');

        if (header.toString('latin1', 257, 265) !== 'ustar\x0000') return fail('bad_header', 'a header is not POSIX ustar (magic ustar NUL, version 00)');

        if (type === 'L' || type === 'K') return fail('gnu_long_name', 'GNU long names and links are not allowed');
        if (type === 'x' || type === 'g') {
            if (size > MAX_PAX_BYTES) return fail('bad_pax', 'a pax header is too large');
            paxKeys(tar.subarray(dataStart, dataStart + size));
            afterPax = type === 'x';
            at = dataStart + padded;
            continue;
        }
        afterPax = false;
        if (type === '1' || type === '2') return fail('link', 'links are not allowed');
        if (type !== '0' && type !== '5') return fail('bad_type', `an entry of type ${JSON.stringify(type.replace(/[^\x20-\x7e]/g, '?'))} is not allowed: only files and folders`);
        if (!isZero(header, 157, 257)) return fail('bad_header', 'a file or folder has a link name');

        const prefix = text(header, 345, 500, 'prefix');
        const raw = (prefix ? `${prefix}/` : '') + text(header, 0, 100, 'name');
        const path = pathOf(raw, type === '5');
        if (type === '5') {
            if (size !== 0) return fail('bad_header', 'a folder has a body');
            if (path !== '') {
                claim(foldedPath(path), 'dir');
            }
            at = dataStart + padded;
            continue;
        }
        if (path === '') return fail('bad_path', 'a file is named package');
        claim(foldedPath(path), 'file');
        if (files.size + 1 > limits.maxFiles) return fail('too_many_files', 'the package has too many files');
        if (size > limits.maxFileBytes) return fail('file_too_large', `${path} is too large`);
        total += size;
        if (total > limits.maxTotalBytes) return fail('too_large', 'the package is too large unpacked');
        files.set(path, Buffer.from(tar.subarray(dataStart, dataStart + size)));
        at = dataStart + padded;
    }
    if (!ended) return fail('truncated', 'the archive has no end');
    return files;
}
