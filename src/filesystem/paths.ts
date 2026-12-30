import { FsApiError } from './fs-errors';

/** Collapses `//` and drops a trailing `/` (the root stays `/`). Paths are `/`-separated in every storage. */
export function normalizePath(path: string): string {
    const collapsed = path.replace(/\/+/g, '/');
    return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

/**
 * The one form a path takes inside the API: duplicate slashes collapsed, no trailing `/`. A `.` or `..` segment is refused
 * (403 `forbidden`, the code the contract already has for a path that leaves the storage) on every storage, so no storage resolves it differently from another and a path never aliases another by string.
 */
export function canonicalPath(path: unknown, field = 'path'): string {
    if (typeof path !== 'string' || path === '') throw new FsApiError(400, 'invalid_request', `Missing required field: ${field}`, { field });
    const normalized = normalizePath(path);
    if (normalized.split('/').some((segment) => segment === '.' || segment === '..')) {
        throw new FsApiError(403, 'forbidden', 'Access denied: . and .. segments are not allowed in a path');
    }
    return normalized;
}

/** The folder of a path (`/` for a top-level entry). */
export function parentOf(path: string): string {
    const normalized = normalizePath(path);
    const at = normalized.lastIndexOf('/');
    return at <= 0 ? '/' : normalized.slice(0, at);
}

/** The last segment of a path. */
export function baseNameOf(path: string): string {
    const normalized = normalizePath(path);
    return normalized.slice(normalized.lastIndexOf('/') + 1);
}

/** `folder` + `name` with one `/`. */
export function joinPaths(folder: string, ...names: string[]): string {
    let result = normalizePath(folder || '/');
    for (const name of names) result = result === '/' ? `/${name}` : `${result}/${name}`;
    return result;
}

/** True when `child` is `parent` itself or below it. */
export function isSameOrInside(parent: string, child: string): boolean {
    const p = normalizePath(parent);
    const c = normalizePath(child);
    return c === p || p === '/' || c.startsWith(`${p}/`);
}

/** `name` -> `name (2)`, `photo.png` -> `photo (2).png` (a leading dot is not an extension: `.env` -> `.env (2)`). */
export function numberedName(name: string, n: number, isFile = true): string {
    const dot = isFile ? name.lastIndexOf('.') : -1;
    return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

/**
 * The name rules of `rename`, `mkdir`, uploads and `write`: 1 to 255 code points, no `/`, `\`, NUL or control character, not `.`
 * or `..`, no leading or trailing space, no trailing dot. Throws 400 `invalid_name`.
 */
export function assertValidName(name: unknown): asserts name is string {
    const reject = (why: string): never => {
        throw new FsApiError(400, 'invalid_name', `Invalid name: ${why}`);
    };
    if (typeof name !== 'string' || name.length === 0) return reject('it is empty');
    if (Array.from(name).length > 255) return reject('it is longer than 255 characters');
    if (name === '.' || name === '..') return reject('it is . or ..');
    // eslint-disable-next-line no-control-regex
    if (/[/\\\u0000-\u001f\u007f-\u009f]/.test(name)) return reject('it has a slash, a backslash or a control character');
    if (name.startsWith(' ') || name.endsWith(' ')) return reject('it starts or ends with a space');
    if (name.endsWith('.')) return reject('it ends with a dot');
}

/** The relative path of a folder upload: `a/b/c`, each segment under the name rules (no empty, `.` or `..` segment, no leading `/`). */
export function splitRelativePath(relativePath: string): string[] {
    if (relativePath.startsWith('/') || relativePath.endsWith('/') || relativePath.includes('\\')) {
        throw new FsApiError(400, 'invalid_name', 'Invalid relativePath: it must be segments joined by /');
    }
    const segments = relativePath.split('/');
    for (const segment of segments) assertValidName(segment);
    return segments;
}
