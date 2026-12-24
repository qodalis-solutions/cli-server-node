import { authHasPermission, CliServerAuthContext, ICliServerAuth } from './cli-server-auth';

/** The 403 text of an account that does not hold the server's `serverAccessPermission`. */
export const SERVER_ACCESS_REFUSED = 'forbidden: this account cannot use this server';
/** The `code` of that 403 (`{ error, code }`). */
export const SERVER_ACCESS_CODE = 'server_access';

/** Normalizes a path like the gate does: lower-case, single slashes, no trailing slash. */
function norm(path: string): string {
    const p = path.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '');
    return p || '/';
}

/**
 * True when the caller may use the server: no `serverAccessPermission` is set (the provider reports none), or the caller
 * holds it (through groups, `*` and permission aliases, as every permission check).
 */
export function hasServerAccess(auth: Pick<ICliServerAuth, 'hasPermission' | 'serverAccessPermission'>, ctx: CliServerAuthContext): boolean {
    const permission = auth.serverAccessPermission?.();
    if (!permission) return true;
    return ctx.serverAccess ?? authHasPermission(auth, ctx, permission);
}

/**
 * Routes a signed-in account may call without the server access permission (still requiring sign-in and their own
 * permissions): entries `"METHOD /path"`, or `"METHOD /prefix/*"` for the prefix and everything below it.
 */
export class CliSelfServiceRoutes {
    private readonly exact = new Set<string>();
    private readonly prefixes: Array<{ method: string; prefix: string }> = [];

    add(method: string, path: string): void {
        const m = String(method ?? '').trim().toUpperCase();
        const raw = String(path ?? '').trim();
        if (!m || !raw.startsWith('/')) throw new Error(`invalid self-service route: ${m} ${raw}`);
        if (raw.endsWith('/*')) this.prefixes.push({ method: m, prefix: norm(raw.slice(0, -2) || '/') });
        else this.exact.add(`${m} ${norm(raw)}`);
    }

    /** `method` upper-case, `path` normalized. */
    matches(method: string, path: string): boolean {
        if (this.exact.has(`${method} ${path}`)) return true;
        return this.prefixes.some((e) => e.method === method && (e.prefix === '/' || path === e.prefix || path.startsWith(`${e.prefix}/`)));
    }
}

/** The routes of the gate every signed-in account may call (`GET /auth/me`, the Console's account status). */
export function isBuiltInSelfService(method: string, path: string): boolean {
    return (method === 'GET' || method === 'HEAD') && path === '/api/v1/qcli/auth/me';
}
