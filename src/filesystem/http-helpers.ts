/** The outcome of reading a `Range` header against a file of `size` bytes. */
export type RangeResult = { kind: 'none' } | { kind: 'range'; start: number; end: number } | { kind: 'unsatisfiable' };

/**
 * Strict single-range parsing: `bytes=a-b`, `bytes=a-`, `bytes=-n` (digits only, up to 15 of them, no spaces). A unit other than
 * `bytes` is ignored (`none`); anything else that is not exactly one satisfiable range (several ranges, `a-b` with `a > b`, a start
 * at or past the end, `-0`, any range of an empty file, a malformed value) is `unsatisfiable` (416).
 */
export function parseRange(header: string | undefined, size: number): RangeResult {
    if (header === undefined) return { kind: 'none' };
    const eq = header.indexOf('=');
    if (eq < 0) return { kind: 'unsatisfiable' };
    if (header.slice(0, eq).toLowerCase() !== 'bytes') return { kind: 'none' };
    const spec = header.slice(eq + 1);
    const bounded = /^(\d{1,15})-(\d{0,15})$/.exec(spec);
    const suffix = /^-(\d{1,15})$/.exec(spec);
    if (size === 0 || (!bounded && !suffix)) return { kind: 'unsatisfiable' };
    if (suffix) {
        const n = Number(suffix[1]);
        return n === 0 ? { kind: 'unsatisfiable' } : { kind: 'range', start: Math.max(size - n, 0), end: size - 1 };
    }
    const start = Number(bounded![1]);
    const end = bounded![2] === '' ? size - 1 : Number(bounded![2]);
    if (start >= size || end < start) return { kind: 'unsatisfiable' };
    return { kind: 'range', start, end: Math.min(end, size - 1) };
}

/** The entity tags of an `If-Match` / `If-None-Match` value (without `W/` and quotes); `*` stays `*`. */
export function etagList(header: string | undefined): string[] {
    if (header === undefined) return [];
    return header
        .split(',')
        .map((t) => t.trim().replace(/^W\//, '').replace(/^"|"$/g, ''))
        .filter((t) => t.length > 0);
}

/** True when the header (`If-None-Match`) names `etag` or is `*`. */
export function etagMatches(header: string | undefined, etag: string): boolean {
    return etagList(header).some((t) => t === '*' || t === etag);
}

/** A `Content-Disposition` value: `attachment; filename="a.txt"`, with `filename*` when the name is not plain ASCII. */
export function attachmentHeader(name: string): string {
    // eslint-disable-next-line no-control-regex
    const plain = /^[\x20-\x7e]*$/.test(name) && !/["\\]/.test(name);
    if (plain) return `attachment; filename="${name}"`;
    // eslint-disable-next-line no-control-regex
    const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/** The `Content-Type` of a download: the media type, with `charset=utf-8` for `text/*`. */
export function contentTypeOf(mime: string): string {
    return mime.startsWith('text/') ? `${mime}; charset=utf-8` : mime;
}

/** The headers of an `inline=1` download: it can be shown, but nothing in it can run or load anything. */
export const INLINE_HEADERS = {
    'Content-Disposition': 'inline',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
} as const;

/**
 * The headers of an `inline=1` download of a file of media type `mime`: the {@link INLINE_HEADERS}, except that a PDF is sent without
 * the `sandbox` directive (browsers' PDF viewers refuse to show a sandboxed document).
 */
export function inlineHeadersFor(mime: string): Record<string, string> {
    if (mime.toLowerCase() === 'application/pdf') return { ...INLINE_HEADERS, 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" };
    return { ...INLINE_HEADERS };
}
