import { AsyncLocalStorage } from 'async_hooks';

// One store per process, even when the server and a plugin load different copies of this package
const STORE_KEY = Symbol.for('qodalis.server.requestOrigin');
const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<string> | undefined>;
const storage: AsyncLocalStorage<string> = (holder[STORE_KEY] ??= new AsyncLocalStorage<string>());

/**
 * The origin (`https://host:port`, no path) of the HTTP request being handled, read like the server's other absolute
 * URLs (the socket's scheme and `Host`, `X-Forwarded-*` behind a trusted proxy). Lets plugin code build absolute links
 * from a request without holding it, e.g. a command run from the terminal or an MCP tool. Undefined outside a request
 * (a background job).
 */
export function getRequestOrigin(): string | undefined {
    return storage.getStore();
}

/** Runs `fn` with `origin` as the request origin ({@link getRequestOrigin}); used by the server's request middleware. */
export function runWithRequestOrigin<R>(origin: string, fn: () => R): R {
    return storage.run(origin, fn);
}
