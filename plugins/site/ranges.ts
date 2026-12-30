/** The outcome of reading a `Range` header against a file of `size` bytes. */
export type RangeResult = { kind: 'none' } | { kind: 'range'; start: number; end: number } | { kind: 'unsatisfiable' };

/**
 * Strict single-range parsing, the same rules as the filesystem API's downloads: `bytes=a-b`, `bytes=a-`, `bytes=-n` (digits only, up to 15). A unit other than
 * `bytes` is ignored; anything else that is not exactly one satisfiable range is `unsatisfiable` (416).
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
