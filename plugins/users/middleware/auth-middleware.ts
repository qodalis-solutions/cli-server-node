import { Request, Response, NextFunction, RequestHandler } from 'express';
import { equivalentCliPermissions } from '@qodalis/cli-server-abstractions';
import { AuthAdapter, QcliCaller } from '../models';
import { AuthService, AuthContext, hostTokenRefused, isApiToken, isHostToken } from '../services/auth-service';
import { asyncHandler, forbidden, HttpError, unauthorized } from '../errors';
import { ADMIN_GROUP, hasPermission, inGroup, mergePermissions } from '../permissions';
import { isOriginAllowed, isSameOrigin } from '../security';

declare global {
    namespace Express {
        interface Request {
            /** Set by the users plugin auth middleware. */
            qcliAuth?: AuthContext;
            /** The caller of a guarded host route (`requireAuth`, `requirePermission`, `requireHostToken`). */
            qcliCaller?: QcliCaller;
            /** Set when the caller lacks the server access permission and reached a self-service route: it may act on its own account only. */
            qcliNoServerAccess?: boolean;
        }
    }
}

export const PASSWORD_CHANGE_REQUIRED = 'password change required';

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Extracts the bearer token from the Authorization header. */
export function getBearerToken(req: Request): string | undefined {
    const header = req.headers['authorization'];
    if (!header || !header.startsWith('Bearer ')) {
        return undefined;
    }
    const token = header.slice(7).trim();
    return token || undefined;
}

/**
 * Authenticates requests: bearer token, or the host's auth adapter (API tokens
 * first with `apiTokensWithExternalAuth`).
 * Enforces the CSRF rule: a state-changing request without a bearer token
 * (adapter/cookie mode) must come from an allowed `Origin` or from the
 * server's own origin (same-origin, e.g. the bundled Qodalis Console).
 */
export class RequestAuthenticator {
    constructor(
        private readonly authService: AuthService,
        private readonly authAdapter: AuthAdapter | undefined,
        private readonly getAllowedOrigins: () => readonly string[] | undefined,
        /** With an adapter, `qcli_pat_` bearer tokens are the plugin's API tokens, checked before the adapter. */
        private readonly apiTokensWithExternalAuth = false,
    ) {}

    /** Only a server the plugin protects applies the server access permission (set by the builder). */
    protectServer = true;

    /** The permission needed to use the server at all (undefined: none, or the server is not protected), read on every request. */
    get serverAccessPermission(): string | undefined {
        return this.protectServer ? this.authService.serverAccessPermission : undefined;
    }

    /**
     * True when the caller may use the server: no `serverAccessPermission` applies, or the caller is a member of the group
     * `admin` (always, whatever that group's permissions), or holds the permission (`*` holds everything; aliases count).
     */
    hasServerAccess(ctx: AuthContext): boolean {
        const permission = this.serverAccessPermission;
        if (!permission) return true;
        if (inGroup(ctx.user.groups, ADMIN_GROUP)) return true;
        return equivalentCliPermissions(permission).some((p) => hasPermission(ctx.permissions, p));
    }

    /** `serverAccess` for a server context: undefined when no permission applies (the field stays absent). */
    serverAccessOf(ctx: AuthContext): boolean | undefined {
        return this.serverAccessPermission ? this.hasServerAccess(ctx) : undefined;
    }

    /** True when a host auth adapter authenticates requests (no stored sessions). */
    get hasAdapter(): boolean {
        return !!this.authAdapter;
    }

    /**
     * Resolves the identity through the host's auth adapter, sync or async (no
     * CSRF check): 401 when the adapter returns nothing or a disabled user;
     * permissions are those of the user's groups plus the result's `permissions`; `isAdmin` adds the
     * `admin` group. Also used to re-authenticate long-lived sockets from their
     * upgrade request.
     */
    async authenticateWithAdapter(req: Request): Promise<AuthContext> {
        if (!this.authAdapter) {
            throw unauthorized();
        }
        const result = await this.authAdapter(req);
        if (!result || !result.user) {
            throw unauthorized();
        }
        const { user, isAdmin, permissions: granted } = result;
        if (user.disabled) {
            throw unauthorized('account disabled');
        }
        const groups = [...(user.groups ?? [])];
        if (isAdmin && !inGroup(groups, ADMIN_GROUP)) {
            groups.push(ADMIN_GROUP);
        }
        const liveUser = { ...user, groups };
        return {
            user: liveUser,
            permissions: mergePermissions(await this.authService.getEffectivePermissions(liveUser), granted),
            externalRequest: req,
        };
    }

    async authenticate(req: Request): Promise<AuthContext> {
        const token = getBearerToken(req);
        let ctx: AuthContext;

        if (this.authAdapter && this.apiTokensWithExternalAuth && token && isApiToken(token)) {
            // The plugin's own token: the adapter never sees it
            ctx = await this.authService.authenticateApiToken(token);
        } else if (this.authAdapter) {
            ctx = await this.authenticateWithAdapter(req);
        } else {
            if (!token) {
                throw unauthorized();
            }
            ctx = await this.authService.authenticateToken(token);
        }

        if (!token && STATE_CHANGING.has(req.method.toUpperCase())) {
            const origin = req.headers.origin;
            if (!isOriginAllowed(origin, this.getAllowedOrigins()) && !isSameOrigin(origin, req)) {
                throw forbidden('cross-site request rejected: origin not allowed');
            }
        }
        return ctx;
    }
}

/**
 * True for the only calls allowed while the user must change their password:
 * `GET/DELETE /sessions/current` and `PUT /users/{id}/password` (the controller
 * additionally checks that the target is the caller).
 */
function allowedDuringPasswordChange(req: Request): boolean {
    const base = req.baseUrl.toLowerCase().replace(/\/+$/, '');
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    const method = req.method.toUpperCase();
    if (base.endsWith('/sessions') && path === '/current' && (method === 'GET' || method === 'DELETE')) {
        return true;
    }
    if (base.endsWith('/users') && method === 'PUT' && /^\/[^/]+\/password$/.test(path)) {
        return true;
    }
    return false;
}

/** The 403 text (and `code`) of an account that lacks the server access permission. */
export const SERVER_ACCESS_REFUSED = 'forbidden: this account cannot use this server';
export const SERVER_ACCESS_CODE = 'server_access';

export const serverAccessRefused = () => new HttpError(403, SERVER_ACCESS_REFUSED, SERVER_ACCESS_CODE);

/**
 * The users plugin's own routes an account without the server access permission may still call: sign-out,
 * its own password change (the controller checks that the target is the caller) and its API tokens.
 */
function isOwnSelfService(req: Request): boolean {
    const base = req.baseUrl.toLowerCase().replace(/\/+$/, '');
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    const method = req.method.toUpperCase();
    if (base.endsWith('/sessions') && path === '/current' && method === 'DELETE') return true;
    if (base.endsWith('/users') && method === 'PUT' && /^\/[^/]+\/password$/.test(path)) return true;
    return base.endsWith('/tokens');
}

/**
 * Users-plugin route middleware: authenticates and attaches `req.qcliAuth`;
 * refuses `host` tokens (403, whatever the route requires); blocks everything but
 * the password change while `mustChangePassword` is set.
 */
export function createAuthMiddleware(authenticator: RequestAuthenticator): RequestHandler {
    return asyncHandler(async (req: Request, _res: Response, next: NextFunction) => {
        const ctx = await authenticator.authenticate(req);
        if (isHostToken(ctx)) {
            throw hostTokenRefused();
        }
        if (ctx.user.mustChangePassword && !allowedDuringPasswordChange(req)) {
            throw forbidden(PASSWORD_CHANGE_REQUIRED);
        }
        // After sign-in and the password change, before the route's own permission (only a protected server applies it)
        if (!authenticator.hasServerAccess(ctx)) {
            if (!isOwnSelfService(req)) throw serverAccessRefused();
            // The self-service routes act on the caller's own account only: the controllers check it
            req.qcliNoServerAccess = true;
        }
        req.qcliAuth = ctx;
        next();
    });
}

/** The authenticated context; fails closed (401) if the middleware did not run. */
export function getAuth(req: Request): AuthContext {
    if (!req.qcliAuth) {
        throw unauthorized();
    }
    return req.qcliAuth;
}

export function can(req: Request, permission: string): boolean {
    return hasPermission(req.qcliAuth?.permissions, permission);
}

/** Middleware requiring all the given permissions (403 otherwise). */
export function requirePermission(...permissions: string[]): RequestHandler {
    return (req: Request, _res: Response, next: NextFunction) => {
        const auth = req.qcliAuth;
        if (!auth) {
            next(unauthorized());
            return;
        }
        const missing = permissions.filter((p) => !hasPermission(auth.permissions, p));
        if (missing.length > 0) {
            next(forbidden(`forbidden: missing permission ${missing.join(', ')}`));
            return;
        }
        next();
    };
}
