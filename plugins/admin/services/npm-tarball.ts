/**
 * The one reader of an npm tarball (gzip of a tar, every path under `package/`) of Qodalis: the Plugin store and the servers
 * copy THIS FILE byte for byte (no other import than node:zlib and Buffer), and both run the shared corpus
 * `site-engine/vectors/npm-tarballs.json`. A package that two readers could read differently is the attack (tar smuggling), so
 * this reader refuses everything that is open to interpretation instead of choosing one reading:
 *
 * - any magic but POSIX `ustar\0` with version `00` (old GNU `ustar  \0` reads bytes 345+ as times, not as a prefix: tools differ);
 * - GNU `L`/`K` entries at all; pax keys other than `mtime`, `atime`, `ctime`, `uid`, `gid`, `uname` and `gname` (those are read for
 *   their form and ignored; `path`, `linkpath`, `size`, `GNU.sparse.*`, `hdrcharset`, `SCHILY.*`, `LIBARCHIVE.*` change what tools read);
 *   a repeated pax key;
 * - names that are not Unicode NFC (file systems fold them; duplicates are compared after NFC and case folding);
 * - links, devices, fifos, type `7`, the old NUL type: only regular files (`0`) and directories (`5`);
 * - a number that is not octal digits followed by NUL or spaces, a bad header checksum, a truncated body, a name with
 *   anything after its NUL, padding that is not zero, data after the two end blocks other than zeros, a missing end;
 * - a root other than `package/`, `.`, `..`, empty segments, a leading `/`, backslashes, NUL and control characters in a name,
 *   names equal when compared without case, a file that is also a folder;
 * - more than the limits: inflated size (checked while inflating), files, one file, a name.
 *
 * It returns the files by their path inside the package. It throws `TarballError` with a stable `code`.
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
const UTF8 = new TextDecoder('utf-8', { fatal: true });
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

/** A header text field (NUL terminated, nothing but NUL after the terminator) as UTF-8. */
function text(header: Buffer, from: number, to: number, what: string): string {
    let end = from;
    while (end < to && header[end] !== 0) end++;
    if (!isZero(header, end, to)) return fail('bad_header', `the ${what} field has data after its end`);
    try {
        return UTF8.decode(header.subarray(from, end));
    } catch {
        return fail('bad_path', `the ${what} field is not valid UTF-8`);
    }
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
        const record = data.toString('utf8', space + 1, at + length - 1);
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

/** The key names are compared by: NFC, then case folded. */
const foldedPath = (path: string): string => path.normalize('NFC').toLowerCase();

/** The path of a ustar header (`prefix/name`), checked: under `package/` and made of plain segments. Returns it without `package/`. */
function pathOf(raw: string, directory: boolean): string {
    const name = directory && raw.endsWith('/') ? raw.slice(0, -1) : raw;
    if (Buffer.byteLength(name, 'utf8') > TARBALL_LIMITS.maxNameBytes) return fail('name_too_long', 'a name is longer than 200 bytes');
    // eslint-disable-next-line no-control-regex
    if (/[\\\u0000-\u001f\u007f-\u009f]/.test(name)) return fail('bad_path', 'a name has a backslash, NUL or a control character');
    if (name !== name.normalize('NFC')) return fail('bad_path', 'a name is not Unicode NFC');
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
    try {
        tar = gunzipSync(bytes, { maxOutputLength: limits.maxInflatedBytes });
    } catch (err) {
        const code = (err as { code?: string }).code;
        return fail(code === 'ERR_BUFFER_TOO_LARGE' ? 'too_large' : 'bad_gzip', code === 'ERR_BUFFER_TOO_LARGE' ? 'the package is too large unpacked' : 'the package is not valid gzip');
    }

    const files = new Map<string, Buffer>();
    const seen = new Map<string, 'file' | 'dir'>();
    let total = 0;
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

        if (header.toString('latin1', 257, 265) !== 'ustar\x0000') return fail('bad_header', 'a header is not POSIX ustar (magic ustar NUL, version 00)');
        const prefix = text(header, 345, 500, 'prefix');
        const raw = (prefix ? `${prefix}/` : '') + text(header, 0, 100, 'name');
        const path = pathOf(raw, type === '5');
        if (type === '5') {
            if (size !== 0) return fail('bad_header', 'a folder has a body');
            if (path !== '') {
                const key = foldedPath(path);
                if (seen.has(key)) return fail(seen.get(key) === 'dir' ? 'duplicate' : 'conflict', 'a folder repeats a name');
                seen.set(key, 'dir');
            }
            at = dataStart + padded;
            continue;
        }
        if (path === '') return fail('bad_path', 'a file is named package');
        const key = foldedPath(path);
        if (seen.has(key)) return fail(seen.get(key) === 'file' ? 'duplicate' : 'conflict', `${path} appears twice`);
        // a file may not be a folder of another file
        const parts = key.split('/');
        for (let i = 1; i < parts.length; i++) {
            if (seen.get(parts.slice(0, i).join('/')) === 'file') return fail('conflict', `${path} is inside a file`);
        }
        for (const other of seen.keys()) if (other.startsWith(`${key}/`)) return fail('conflict', `${path} is also a folder`);
        seen.set(key, 'file');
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
