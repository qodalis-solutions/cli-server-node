import { Request, Response, NextFunction, RequestHandler } from 'express';
import { runAsCliCaller } from './cli-caller';
import { ICliCommandProcessor, commandMatches } from '../abstractions';
import { ICliCommandRegistry } from '../services/cli-command-registry';
import { authHasPermission, CliServerAuthContext, CliServerPermissions as P, ICliServerAuth } from './cli-server-auth';
import { createLogger } from '../utils/logger';
import { hostTokenRefusal } from './ws-upgrade-auth';
import { CliSelfServiceRoutes, hasServerAccess, isBuiltInSelfService, SERVER_ACCESS_CODE, SERVER_ACCESS_REFUSED } from './server-access';

const logger = createLogger('ServerAuth');

declare global {
    namespace Express {
        interface Request {
            /** Set by the server auth gate when the users plugin protects the server. */
            qcliServerAuth?: CliServerAuthContext;
            /**
             * Set by the server auth gate when a host-audience API token reached a path the
             * CLI does not serve (the host's own route): the gate let it through without
             * authenticating it (`qcliServerAuth` stays unset), for the host's guard to
             * decide. A route without a guard sees the marker and no identity.
             */
            qcliHostToken?: boolean;
        }
    }
}

/** Normalizes a request path for classification: lower-case, single slashes, no trailing slash. */
export function normalizePath(path: string): string {
    const p = path.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '');
    return p || '/';
}

const PUBLIC_GET = new Set([
    '/api/qcli/versions',
    '/api/qcli/version',
    '/api/qcli/capabilities',
    '/api/cli/versions',
    '/api/v1/qcli/version',
    '/api/v1/qcli/capabilities',
    '/api/v1/qcli/status/live',
    '/api/v1/qcli/status/ready',
    '/health',
    '/healthz',
    '/api/health',
]);

const FS_READ = new Set(['ls', 'cat', 'stat', 'download']);

export interface ServerAuthGateOptions {
    registry: ICliCommandRegistry;
    /** Prefixes serving the CLI controller (`/api/v1/qcli`, custom basePath). */
    cliPrefixes: string[];
    /** Extra public routes as `"METHOD /path"` (e.g. a plugin's own login). */
    publicRoutes: Set<string>;
    /**
     * Prefixes (normalized) whose routes pass without sign-in, whatever the method: a CLI-route plugin's `GET /prefix/*` entry
     * under its asset routes (the content plugin's public API). Authentication is optional there: a request that carries a
     * valid session or token gets `req.qcliServerAuth` (the plugin knows the user), any other is anonymous and the plugin decides.
     */
    publicPrefixes?: string[];
    /**
     * Public routes of host-route plugins (`cliRoutes: false`: the portal, docs, public-api):
     * returns the plugin's own router (mounted at its prefix) when `method path` is one of its
     * public entries (an exact route, or a GET/HEAD under one of its `/*` prefixes) and not a
     * CLI route. The gate hands the request to that router alone; when the plugin does not
     * answer it, the request is authenticated as any other, so a public entry never opens a
     * host route.
     */
    hostPublicHandler?: (method: string, path: string) => RequestHandler | undefined;
    /** MCP endpoint paths (normalized), requiring `commands:execute`. */
    mcpPaths?: string[];
    /**
     * Prefixes (normalized) the CLI and its plugins serve; `mountPlugin` adds each
     * plugin's prefixes. Host tokens are refused under them; on any other path they
     * reach the host's own guard. Without it every path counts as a CLI route.
     */
    cliRoutePrefixes?: ReadonlySet<string>;
    /**
     * Permissions plugins declare for their routes (`MountablePlugin.routePermissions`): a GET or HEAD under
     * `path` needs `read`, any other method `write` (default `read`). `mountPlugin` adds them.
     */
    routePermissions?: readonly CliRoutePermission[];
    /** Routes a signed-in account without the server access permission may still call (`addSelfServiceRoute`). */
    selfServiceRoutes?: CliSelfServiceRoutes;
}

/** The permissions a protected server requires under a path (see `MountablePlugin.routePermissions`). */
export interface CliRoutePermission {
    /** A path (normalized, e.g. `/api/v1/qcli/migrations`): the route itself and every route below it. */
    path: string;
    /** Needed for GET and HEAD. */
    read: string;
    /** Needed for every other method (default `read`). */
    write?: string;
}

/** True when `path` (normalized) is one of the CLI's own routes (see `cliRoutePrefixes`). */
export function isCliRoute(path: string, options: Pick<ServerAuthGateOptions, 'cliRoutePrefixes'>): boolean {
    if (!options.cliRoutePrefixes) return true;
    for (const prefix of options.cliRoutePrefixes) {
        if (path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)) return true;
    }
    return false;
}

/** True when `path` (normalized) is `prefix` or under it, on a segment boundary. */
export function isUnderPrefix(path: string, prefix: string): boolean {
    return prefix === '/' || path === prefix || path.startsWith(`${prefix}/`);
}

/** Collects `requiredPermissions` along the resolved processor chain. */
export function processorPermissions(
    registry: ICliCommandRegistry,
    command: unknown,
    chain: unknown,
): string[] {
    if (typeof command !== 'string') return [];
    // The processor the registry runs (a name or an alias), so an alias carries the same permissions
    const root = registry.findProcessor(command);
    if (!root) return [];
    const out: string[] = [...(root.requiredPermissions ?? [])];
    let current: ICliCommandProcessor = root;
    if (Array.isArray(chain)) {
        for (const sub of chain) {
            if (typeof sub !== 'string') break;
            const child: ICliCommandProcessor | undefined =
                current.processors?.find((p) => p.command.toLowerCase() === sub.toLowerCase()) ??
                current.processors?.find((p) => commandMatches(p, sub));
            if (!child) break;
            out.push(...(child.requiredPermissions ?? []));
            current = child;
        }
    }
    return out;
}

/** Permissions required for a (protected) server route. */
export function requiredServerPermissions(method: string, path: string, body: any, options: ServerAuthGateOptions): string[] {
    for (const prefix of options.cliPrefixes) {
        if (path === `${prefix}/execute` || path === `${prefix}/execute/stream`) {
            return [P.CommandsExecute, ...processorPermissions(options.registry, body?.command, body?.chainCommands)];
        }
        // The answer to a prompt: the stream it belongs to was checked when it started (and is bound to its caller)
        if (path === `${prefix}/execute/stream/answer`) {
            return [P.CommandsExecute];
        }
    }
    if (options.mcpPaths?.includes(path)) {
        return [P.CommandsExecute];
    }
    if (path === '/api/qcli/fs' || path.startsWith('/api/qcli/fs/')) {
        const op = path.slice('/api/qcli/fs/'.length);
        return [method === 'GET' && FS_READ.has(op) ? P.FilesRead : P.FilesWrite];
    }
    if (path === '/api/qcli/data-explorer' || path.startsWith('/api/qcli/data-explorer/')) {
        return [P.DataQuery];
    }
    if (path === '/api/v1/qcli/jobs' || path.startsWith('/api/v1/qcli/jobs/')) {
        // Checking a job's YAML and writing a definition as YAML change nothing: reading is enough
        if (method === 'POST' && (path === '/api/v1/qcli/jobs/definitions/yaml/check' || path === '/api/v1/qcli/jobs/definitions/yaml')) return [P.JobsRead];
        // Writing a definition (create, update, delete, restore, import) is `jobs:edit`; testing one is a run, so `jobs:manage`
        if (method !== 'GET' && (path === '/api/v1/qcli/jobs/definitions' || path.startsWith('/api/v1/qcli/jobs/definitions/')) && !(method === 'POST' && /^\/api\/v1\/qcli\/jobs\/definitions\/[^/]+\/test\/?$/.test(path))) return [P.JobsEdit];
        return [method === 'GET' ? P.JobsRead : P.JobsManage];
    }
    if (path === '/api/v1/qcli/audit' || path.startsWith('/api/v1/qcli/audit/')) {
        return [method === 'GET' ? P.AuditRead : P.AuditClear];
    }
    // The names of the connections feed pickers: any one of connections:read, config:read or data:admin reads them (the route checks which), a signed-in caller passes the gate
    if ((method === 'GET' || method === 'HEAD') && path === '/api/v1/qcli/connections/choices') return [];
    // The longest declared path wins, so a plugin can narrow a route below another's
    const declared = (options.routePermissions ?? [])
        .filter((r) => isUnderPrefix(path, r.path))
        .sort((a, b) => b.path.length - a.path.length)[0];
    if (declared) {
        return [method === 'GET' || method === 'HEAD' ? declared.read : (declared.write ?? declared.read)];
    }
    return [];
}

/**
 * Express middleware protecting every `/api/...` route of the CLI server when
 * an auth provider with `protectServer` is installed. Without a provider it is
 * a no-op, so servers without the users plugin behave as before. With a provider
 * that does not protect the server, it only refuses host tokens on the CLI's routes.
 * Without `cliRoutePrefixes` every path counts as a CLI route.
 */
export function createServerAuthGate(
    getAuth: () => ICliServerAuth | undefined,
    options: ServerAuthGateOptions,
): RequestHandler {
    const isPublicPrefix = (path: string): boolean => !!options.publicPrefixes?.some((prefix) => isUnderPrefix(path, prefix));
    /** Passes the request on, identified when it carries a valid session or token (an invalid one is anonymous). */
    const optionalAuth = (gateAuth: ICliServerAuth, req: Request, next: NextFunction): void => {
        if (!req.headers.authorization && !req.headers.cookie) {
            next();
            return;
        }
        gateAuth.authenticateRequest(req).then(
            (ctx) => {
                // An account without the server access permission is anonymous here: the plugin gets no identity
                if (!hasServerAccess(gateAuth, ctx)) {
                    next();
                    return;
                }
                req.qcliServerAuth = ctx;
                runAsCliCaller(ctx, next);
            },
            () => next(),
        );
    };
    return (req: Request, res: Response, next: NextFunction) => {
        const auth = getAuth();
        if (!auth) {
            next();
            return;
        }
        if (!auth.protectServer) {
            // Unprotected: CLI routes stay open, but a host token is refused there all the same.
            // The routes a protected server leaves public are not checked here either, and the
            // provider's own routes refuse host tokens themselves (sign-in and link stay public).
            const m = req.method.toUpperCase();
            const p = normalizePath(req.path);
            if (
                m === 'OPTIONS' ||
                !isCliRoute(p, options) ||
                ((m === 'GET' || m === 'HEAD') && PUBLIC_GET.has(p)) ||
                options.publicRoutes.has(`${m} ${p}`) ||
                auth.handlesPath(p, m)
            ) {
                next();
                return;
            }
            if (isPublicPrefix(p)) {
                optionalAuth(auth, req, next);
                return;
            }
            hostTokenRefusal(auth, req).then(
                (refusal) => {
                    if (refusal) {
                        res.status(403).json({ error: refusal });
                        return;
                    }
                    next();
                },
                () => next(),
            );
            return;
        }
        const method = req.method.toUpperCase();
        if (method === 'OPTIONS') {
            next();
            return;
        }
        const path = normalizePath(req.path);
        if (!path.startsWith('/api/') && path !== '/api') {
            next();
            return;
        }
        if ((method === 'GET' || method === 'HEAD') && PUBLIC_GET.has(path)) {
            next();
            return;
        }
        if (options.publicRoutes.has(`${method} ${path}`) || auth.handlesPath(path, method)) {
            next();
            return;
        }
        if (isPublicPrefix(path)) {
            optionalAuth(auth, req, next);
            return;
        }
        const gateAuth = auth;
        // A host-route plugin's public route: only that plugin may answer it without sign-in
        const publicHandler = isCliRoute(path, options) ? undefined : options.hostPublicHandler?.(method, path);
        if (publicHandler) {
            publicHandler(req, res, (err?: unknown) => (err ? next(err) : authenticate()));
            return;
        }
        authenticate();

        function authenticate(): void {
            gateAuth.authenticateRequest(req).then(
                (ctx) => {
                    // After authentication (a required password change already answered), before the route's own permission
                    if (!hasServerAccess(gateAuth, ctx) && !isBuiltInSelfService(method, path) && !options.selfServiceRoutes?.matches(method, path)) {
                        res.status(403).json({ error: SERVER_ACCESS_REFUSED, code: SERVER_ACCESS_CODE });
                        return;
                    }
                    const missing = requiredServerPermissions(method, path, req.body, options).filter(
                        (p) => !authHasPermission(gateAuth, ctx, p),
                    );
                    if (missing.length > 0) {
                        res.status(403).json({ error: `forbidden: missing permission ${missing.join(', ')}` });
                        return;
                    }
                    req.qcliServerAuth = ctx;
                    // Host code (a processor's services) reads the caller with getCliCaller()
                    runAsCliCaller(ctx, next);
                },
                (err: { status?: number; message?: string; hostToken?: boolean }) => {
                    if (err?.hostToken === true && !isCliRoute(path, options)) {
                        // A host token on the host's own route: its guard authenticates and decides
                        req.qcliHostToken = true;
                        next();
                        return;
                    }
                    if (typeof err?.status !== 'number') {
                        // not an auth error (e.g. a store failure): never expose its message
                        logger.error('authentication failed unexpectedly:', err);
                        res.status(500).json({ error: 'internal server error' });
                        return;
                    }
                    const status = err.status;
                    res.status(status).json({ error: status === 401 ? err.message || 'unauthorized' : err.message || 'forbidden' });
                },
            );
        }
    };
}
