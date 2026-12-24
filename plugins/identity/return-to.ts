/** Where a sign-in returns to when the caller says nothing: the Console. */
export const DEFAULT_RETURN_TO = '/qcli/admin/';
const MAX_LENGTH = 2048;
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000- \u007f\\]/;
/** An absolute http(s) address: scheme, host (no userinfo, no colon), optional port, the rest. */
const ABSOLUTE = /^(https?):\/\/([^/?#@\\:]+)(?::(\d{1,5}))?([/?#].*)?$/i;
/** The query parameters a return address loses when the flow adds its own (compared as written). */
const OWN_PARAMETERS: ReadonlySet<string> = new Set(['identityError', 'provider', 'identity', 'code']);

/** `scheme://host[:port]` of an absolute address, lower-cased, the default port dropped; undefined when it is not one. */
export function originOf(value: string): string | undefined {
    const m = ABSOLUTE.exec(value);
    if (!m) return undefined;
    const scheme = m[1].toLowerCase();
    const port = m[3] === undefined ? undefined : Number(m[3]);
    if (port !== undefined && (port < 1 || port > 65535)) return undefined;
    const keep = port !== undefined && port !== (scheme === 'https' ? 443 : 80);
    return `${scheme}://${m[2].toLowerCase()}${keep ? `:${port}` : ''}`;
}

/** The origins of `allowedReturnOrigins` in their canonical form (a path, if any, is ignored); invalid entries are dropped. */
export function normalizeOrigins(origins: readonly string[] | undefined): string[] {
    return (origins ?? []).map((o) => originOf(String(o).trim())).filter((o): o is string => !!o);
}

/** A path that is `/api` or under it (case-insensitive), or has a `.` or `..` segment (also written `%2e`). */
function refusedPath(path: string): boolean {
    const lower = path.toLowerCase();
    if (lower === '/api' || lower.startsWith('/api/')) return true;
    return path.split('/').some((segment) => ['.', '..'].includes(segment.toLowerCase().replace(/%2e/g, '.')));
}

const pathOf = (rest: string) => rest.slice(0, rest.search(/[?#]|$/));

/**
 * The value when it is a safe place to send a browser back to, else undefined. Valid: at most 2048 characters without control
 * characters, spaces or backslashes, and either `/` followed by anything not starting with `/` (a root-relative path), or an
 * absolute http(s) address (`ABSOLUTE`) whose origin is allowed. Never a path under `/api` (a token fragment must not travel
 * to an API route) nor one with `.` or `..` segments.
 */
export function validateReturnTo(value: unknown, allowedOrigins: readonly string[]): string | undefined {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_LENGTH || UNSAFE.test(value)) return undefined;
    if (value.startsWith('/')) return value.startsWith('//') || refusedPath(pathOf(value)) ? undefined : value;
    const origin = originOf(value);
    if (!origin || !allowedOrigins.includes(origin)) return undefined;
    const rest = ABSOLUTE.exec(value)![4] ?? '';
    return refusedPath(pathOf(rest)) ? undefined : value;
}

/**
 * Adds query parameters (values are encoded) before the fragment. The parameters named `identityError`, `provider`, `identity`
 * and `code` that were there are removed (names compared as written); every other one and the fragment are kept.
 */
export function withQuery(returnTo: string, params: Record<string, string>): string {
    const hash = returnTo.indexOf('#');
    const fragment = hash >= 0 ? returnTo.slice(hash) : '';
    const rest = hash >= 0 ? returnTo.slice(0, hash) : returnTo;
    const q = rest.indexOf('?');
    const base = q >= 0 ? rest.slice(0, q) : rest;
    const kept = (q >= 0 ? rest.slice(q + 1) : '').split('&').filter((pair) => pair && !OWN_PARAMETERS.has(pair.split('=')[0]));
    const added = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
    return toAscii(`${base}?${[...kept, ...added].join('&')}${fragment}`);
}

/** A redirect target in ASCII: every character above U+007F is percent-encoded as UTF-8; existing `%XX` stay as they are (A14). */
export function toAscii(location: string): string {
    // eslint-disable-next-line no-control-regex
    return location.replace(/[^\u0000-\u007f]+/gu, (run) => [...Buffer.from(run, 'utf8')].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join(''));
}

/** The return address with the fragment `#token=<session token>` (any fragment of its own is replaced). */
export function withToken(returnTo: string, token: string): string {
    const hash = returnTo.indexOf('#');
    return toAscii(`${hash >= 0 ? returnTo.slice(0, hash) : returnTo}#token=${token}`);
}
