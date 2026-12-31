/**
 * The one reader of an npm tarball (gzip of a tar, every path under `package/`) of Qodalis: the Plugin store and the servers
 * copy THIS FILE byte for byte (no other import than node:zlib and Buffer), and the ports to Python and C# do the same by the
 * rules below; all of them run the shared corpus `site-engine/vectors/npm-tarballs.json`. A package that two readers could read
 * differently is the attack (tar smuggling), so this reader refuses everything that is open to interpretation instead of choosing
 * one reading. It returns the files by their path inside the package (order of the map: not specified) or throws `TarballError`
 * with a stable `code`.
 *
 * Needs Node 18 or newer (`zlib.crc32` is used when it exists, Node 22.2 / 20.15+, else a table CRC32 in this file).
 *
 * Rules a port must copy (work on BYTES, never on decoded text; no BOM, normalisation, locale or UTF-16 step exists anywhere):
 *
 *  1. Gzip: the framing is parsed by hand, member by member (RFC 1952), the deflate data of a member is inflated raw. All members
 *     back to back are one stream (concatenated members are read as one tar); at least one member is needed (empty input is
 *     `bad_gzip`). Everything below that is not `trailing_data` or `too_large` is `bad_gzip`:
 *     a. Header: 10 bytes, `1f 8b`, method (CM) exactly 8, FLG with none of the reserved bits 0xE0 set. MTIME, XFL and OS are
 *        any value (not read). FTEXT (0x01) is accepted and ignored. Then, in this order and only when their flag is set:
 *        FEXTRA (2 byte little endian length, then that many bytes; content ignored), FNAME and FCOMMENT (bytes up to and
 *        including a NUL; content ignored), FHCRC (2 bytes, little endian, must equal the low 16 bits of the CRC32 of ALL the
 *        header bytes before it, from the first magic byte). A header cut anywhere inside these (input ends before the
 *        field is complete, a name without its NUL, a length past the input) is `bad_gzip`.
 *     b. Deflate data: inflated with no dictionary; a stream that is invalid, or ends before its final block is complete
 *        (it needs more input), is `bad_gzip`. Its end is where the final block ends: nothing is read past it but the trailer.
 *     c. Trailer: 8 bytes after it, CRC32 of the inflated bytes, then ISIZE = their length modulo 2^32 (both little endian);
 *        a cut trailer, a wrong CRC32 or a wrong ISIZE is `bad_gzip`. Both are checked for every member.
 *     d. After a member: the end of input ends the stream. A byte that is not zero starts another member (an invalid one is
 *        `bad_gzip`, so "garbage, then zeros" is `bad_gzip`). A zero byte ends the gzip stream: only zero bytes may follow,
 *        at most `maxTrailingZeros` (1024; real `npm pack` output has none), else `trailing_data` (so "zeros, then another
 *        valid member" is `trailing_data`, and zeros then garbage too).
 *     f. At most `maxGzipMembers` members (4; real `npm pack` output has exactly one). Checked when a member would start, before its
 *        header is read: starting the member number `maxGzipMembers + 1` (a byte that is not zero after the last allowed member) is
 *        `too_many_members`, whatever follows. The members are collected and joined once at the end (linear in the input).
 *     e. The inflated tar is limited to `maxInflatedBytes` over all members (exactly that many is fine, one more is `too_large`),
 *        enforced while inflating. Which fault wins when a member is broken AND the limit is exceeded: the one met first in
 *        stream order, the limit being met at the byte that makes the output one over. So a bad CRC, a bad ISIZE, a cut trailer,
 *        garbage or a bad later member AFTER the member that crosses the limit lose: `too_large`. A header or deflate fault
 *        BEFORE the crossing wins: `bad_gzip`. A deflate fault within the same inflate chunk as the crossing is not pinned
 *        (a port may give either code; the corpus has no such case).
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
 *     refused), `maxNameBytes` for a name, `maxEntries` tar entries (default 1600, 4 x `maxFiles`: room for a folder entry and a pax
 *     header per file; real `npm pack` output has files only), `maxDepth` path segments below `package/` (default 32),
 *     `maxGzipMembers` (rule 1f, default 4). Each refuses with its own code: `too_many_files`, `file_too_large`, `too_large`,
 *     `name_too_long`, `too_many_entries`, `too_deep`, `too_many_members` (and `too_large` / `trailing_data` for the gzip ones).
 *     When each is checked, in this order, so the first one crossed in stream order wins and inside one entry the order below decides:
 *       a. `maxGzipMembers`: when a member would start (rule 1f); `maxInflatedBytes` while inflating (rule 1e).
 *       b. `maxEntries`: the moment a header block that is not all zero is read, BEFORE any other check of that header (checksum,
 *          type, pax, name): every entry counts, files, folder entries, pax headers (`x`, `g`), and also the ones that are refused
 *          later; the two end blocks do not. The entry number `maxEntries + 1` is `too_many_entries`, whatever else is wrong with it.
 *       c. Within one file or folder entry, after the checks of rules 2, 7 and 10 on its name: `maxNameBytes` (as part of the name
 *          checks, rule 2 order: length first), then `maxDepth` (`too_deep`: more than `maxDepth` segments after `package/`), then the
 *          conflicts of rule 4, then (files) `maxFiles`, `maxFileBytes`, `maxTotalBytes`.
 *     Parent-path bookkeeping is linear: a path claims its proper ancestors by slicing the one path string at each `/` (no split, no
 *     join, no array of prefixes). At most `maxEntries` x `maxDepth` ancestor strings of at most `maxNameBytes` bytes each are ever
 *     held (1600 x 32 x 200 = 10 MB worst case with the defaults), because the depth and entry limits are checked before a path is
 *     claimed. A port may use any structure with that bound (a trie of segments is fine).
 *     `options` (the second argument; the same nine names `maxInflatedBytes`, `maxTotalBytes`,
 *     `maxFiles`, `maxFileBytes`, `maxNameBytes`, `maxTrailingZeros`, `maxEntries`, `maxDepth`, `maxGzipMembers`) can only lower them: a number greater than 0 and below the default
 *     replaces the default for that one limit, anything else (zero, negative, not a number, equal or above the default) is ignored.
 *     Every use of a limit reads the effective value, so each lowered limit refuses with its own code (rule 1d and 1e for the gzip
 *     ones). A corpus case may carry such an `options` object. Check order only matters for the code of an input with
 *     several faults; the corpus has one fault per case.
 *
 * Why ASCII: real theme packages use ASCII names; Unicode simple case folding of NFC text differs between ICU, Python and .NET
 * versions, so no text rule could be copied exactly.
 */
import * as zlib from 'node:zlib';

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

/** CRC32 (polynomial 0xEDB88320, unsigned) by table: the fallback where `zlib.crc32` does not exist. Internal; exported for the test only. */
export function crc32Table(data: Uint8Array): number {
    let c = 0xffffffff;
    for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

/** `zlib.crc32` exists from Node 22.2 / 20.15 only; a named import of it would break the module load on older Node. */
const crc32 = (data: Uint8Array): number => (typeof (zlib as { crc32?: unknown }).crc32 === 'function' ? (zlib as unknown as { crc32(d: Uint8Array): number }).crc32(data) : crc32Table(data)) >>> 0;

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
    /** Every tar entry: files, folder entries and pax headers. Real `npm pack` output has files only. */
    maxEntries: 1600,
    /** Path segments below `package/`. */
    maxDepth: 32,
    /** Gzip members; real `npm pack` output has exactly one. */
    maxGzipMembers: 4,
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
function pathOf(raw: string, directory: boolean, maxNameBytes: number, maxDepth: number): string {
    const name = directory && raw.endsWith('/') ? raw.slice(0, -1) : raw;
    if (name.length > maxNameBytes) return fail('name_too_long', `a name is longer than ${maxNameBytes} bytes`);
    if (name.includes('\\')) return fail('bad_path', 'a name has a backslash');
    if (name.startsWith('/')) return fail('bad_path', 'a name is absolute');
    const segments = name.split('/');
    if (segments.some((s) => s === '' || s === '.' || s === '..')) return fail('bad_path', 'a name has an empty, `.` or `..` segment');
    if (segments[0] !== 'package') return fail('bad_root', 'every entry must be under package/');
    if (segments.length - 1 > maxDepth) return fail('too_deep', `a path is deeper than ${maxDepth} folders`);
    return segments.slice(1).join('/');
}

/** The inflated tar of a gzip stream (rule 1): header, raw deflate with a size cap, trailer, member by member. */
function gunzipMembers(bytes: Buffer, limits: typeof TARBALL_LIMITS): Buffer {
    const bad = (why: string): never => fail('bad_gzip', `the package is not valid gzip (${why})`);
    const parts: Buffer[] = [];
    let total = 0;
    let at = 0;
    let members = 0;
    do {
        if (++members > limits.maxGzipMembers) return fail('too_many_members', `the package has more than ${limits.maxGzipMembers} gzip members`);
        if (at + 10 > bytes.length) bad('cut header');
        if (bytes[at] !== 0x1f || bytes[at + 1] !== 0x8b) bad('no gzip magic');
        if (bytes[at + 2] !== 8) bad('compression method is not deflate');
        const flags = bytes[at + 3];
        if (flags & 0xe0) bad('reserved flag bits are set');
        let p = at + 10;
        if (flags & 0x04) {
            if (p + 2 > bytes.length) bad('cut extra field');
            p += 2 + bytes.readUInt16LE(p);
            if (p > bytes.length) bad('cut extra field');
        }
        for (const flag of [0x08, 0x10]) {
            if (!(flags & flag)) continue;
            const end = bytes.indexOf(0, p);
            if (end < 0) bad('cut name or comment');
            p = end + 1;
        }
        if (flags & 0x02) {
            if (p + 2 > bytes.length) bad('cut header checksum');
            if (bytes.readUInt16LE(p) !== (crc32(bytes.subarray(at, p)) & 0xffff)) bad('wrong header checksum');
            p += 2;
        }
        let out: Buffer;
        let used: number;
        try {
            // `maxOutputLength` is at least 1 so that an empty member after the limit is read; the sum is checked below
            const result = zlib.inflateRawSync(bytes.subarray(p), { maxOutputLength: Math.max(1, limits.maxInflatedBytes - total), info: true } as never) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
            out = result.buffer;
            used = result.engine.bytesWritten;
        } catch (err) {
            if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') return fail('too_large', 'the package is too large unpacked');
            return bad('invalid or cut deflate data');
        }
        if (total + out.length > limits.maxInflatedBytes) return fail('too_large', 'the package is too large unpacked');
        const trailer = p + used;
        if (trailer + 8 > bytes.length) bad('cut trailer');
        if (bytes.readUInt32LE(trailer) !== crc32(out) || bytes.readUInt32LE(trailer + 4) !== out.length % 4294967296) bad('wrong CRC32 or size');
        parts.push(out);
        total += out.length;
        at = trailer + 8;
        if (at < bytes.length && bytes[at] === 0) {
            for (let i = at; i < bytes.length; i++) if (bytes[i] !== 0) return fail('trailing_data', 'bytes after the gzip stream are not a few zero bytes');
            if (bytes.length - at > limits.maxTrailingZeros) return fail('trailing_data', 'bytes after the gzip stream are not a few zero bytes');
            at = bytes.length;
        }
    } while (at < bytes.length);
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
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
    const tar = gunzipMembers(bytes, limits);

    const files = new Map<string, Buffer>();
    const seen = new Map<string, 'file' | 'dir'>();
    let total = 0;
    /** Every proper ancestor path of every claimed path: a file whose path is in here has entries below it (no scan of `seen`). */
    const parents = new Set<string>();
    /** Records a file or folder entry by its folded path; refuses a repeat and a file that is also a folder (any order). */
    const claim = (key: string, kind: 'file' | 'dir'): void => {
        const same = seen.get(key);
        if (same) return fail(same === kind ? 'duplicate' : 'conflict', `${key} appears twice`);
        if (kind === 'file' && parents.has(key)) return fail('conflict', `${key} is also a folder`);
        // the proper ancestors are slices of this one string, at most maxDepth of them (checked before the claim)
        for (let slash = key.indexOf('/'); slash >= 0; slash = key.indexOf('/', slash + 1)) {
            if (seen.get(key.slice(0, slash)) === 'file') return fail('conflict', `${key} is inside a file`);
        }
        for (let slash = key.indexOf('/'); slash >= 0; slash = key.indexOf('/', slash + 1)) parents.add(key.slice(0, slash));
        seen.set(key, kind);
    };
    let at = 0;
    let afterPax = false;
    let ended = false;
    let entries = 0;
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
        if (++entries > limits.maxEntries) return fail('too_many_entries', `the package has more than ${limits.maxEntries} tar entries`);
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
        const path = pathOf(raw, type === '5', limits.maxNameBytes, limits.maxDepth);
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
