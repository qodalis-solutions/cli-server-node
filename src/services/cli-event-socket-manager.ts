import { WebSocket, WebSocketServer } from 'ws';
import type { Server, IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { URL } from 'url';
import { CliShellSessionManager } from './cli-shell-session-manager';
import { CliShellAuthMode, CliShellOptions } from './cli-shell-options';
import { createLogger } from '../utils/logger';
import { authHasPermission, CliServerAuthContext, ICliServerAuth } from '../auth/cli-server-auth';
import { hasServerAccess, SERVER_ACCESS_REFUSED } from '../auth/server-access';
import { authorizeWsUpgrade, hostTokenRefusal, rejectUpgrade } from '../auth/ws-upgrade-auth';
import { ShellCloseCodes, effectiveSessionCheckIntervalMs } from './cli-shell-options';
import { closeReason } from './cli-shell-session-manager';
import { SessionBoundSockets } from './session-bound-sockets';
import { CliEvent, CliEventAudience, CliPluginSocket, ICliEventBus, audienceAllows, limitWireData, toCliEventMessage } from '@qodalis/cli-server-abstractions';

const logger = createLogger('EventSocket');

/** Information about a connected WebSocket event client. */
export interface CliWebSocketClientInfo {
    id: string;
    connectedAt: string;
    remoteAddress: string;
    type: 'events';
}

interface ClientEntry {
    id: string;
    connectedAt: Date;
    remoteAddress: string;
    /** Identity from a WS ticket, when one was presented. */
    auth?: CliServerAuthContext;
}

export interface CliEventSocketManagerOptions {
    /** Accept interactive shell sessions on `/ws/v1/qcli/shell` (default false). */
    enableShell?: boolean;
    /** Shell security options (access mode, limits, timeouts, environment). */
    shell?: CliShellOptions;
    /**
     * Trusted reverse-proxy hops (`true` = 1, `false`/0 = none) for `X-Forwarded-*`
     * headers (shell per-address limits/logs, same-origin checks).
     */
    trustProxy?: boolean | number;
    /** When set, every upgrade with an `Origin` header must come from one of these. */
    allowedOrigins?: string[];
    /** False on a server without CLI routes (`createCliServer({ cliRoutes: false })`): `attach()` does nothing. Default true. */
    cliRoutes?: boolean;
}

/**
 * Rewrites an event's message for one socket (its caller, undefined on a server without sign-in), e.g. the caller's
 * own unread count of `notification:changed`. Returning undefined skips that socket.
 */
export type CliEventPersonalizer = (message: Record<string, unknown>, auth: CliServerAuthContext | undefined) => Record<string, unknown> | undefined;

/** Events delivered only to sockets authenticated as the event's user. */
const USER_SCOPED_EVENTS = new Set(['session-kicked']);

/** The paths of the server's own sockets (versioned and not); a plugin cannot serve them. */
const RESERVED_SOCKET_PATHS = new Set(['events', 'shell', 'logs'].flatMap((n) => [`/ws/v1/qcli/${n}`, `/ws/qcli/${n}`]));

/**
 * Manages WebSocket connections for server-push events and interactive shell sessions.
 * Handles upgrades on `/ws/v1/qcli/events` and (when `enableShell` is set)
 * `/ws/v1/qcli/shell`. With an auth provider that protects the server, event
 * upgrades need a single-use `?ticket=`; `session-kicked` is delivered only to
 * the affected user. Sockets authenticated with a stored session are bound to
 * it: once it ends they are closed with 4401 `session ended` (after
 * `session-kicked` for revocations; see {@link SessionBoundSockets}); sockets
 * opened through an external auth adapter are re-checked through it every
 * `shell.sessionCheckIntervalMs` (default 30 s, at most 60 s). Shell
 * access (modes, limits, session binding) is decided by {@link CliShellSessionManager}.
 */
export class CliEventSocketManager {
    private _wss: WebSocketServer | null = null;
    private _pluginWss: WebSocketServer | null = null;
    /** Sockets plugins serve (`MountablePlugin.sockets`), by path (versioned and unversioned). */
    private readonly _pluginSockets = new Map<string, CliPluginSocket>();
    private readonly _clients = new Set<WebSocket>();
    private readonly _clientMeta = new Map<WebSocket, ClientEntry>();
    private readonly _shellManager: CliShellSessionManager;
    private _nextClientId = 1;
    private _auth?: ICliServerAuth;
    private _allowedOrigins?: string[];
    private readonly _trustProxy: boolean | number;
    private readonly _cliRoutes: boolean;
    private readonly _sessionBound: SessionBoundSockets;
    private readonly _sessionCheckMs: number;
    private readonly _personalizers = new Map<string, CliEventPersonalizer>();
    private readonly _personalizerOwners = new Map<string, string>();
    private _bus?: ICliEventBus;
    private readonly _warnedDrops = new Set<string>();
    private _schemaOf: (type: string) => Record<string, unknown> | undefined = () => undefined;

    constructor(options: CliEventSocketManagerOptions = {}) {
        this._sessionBound = new SessionBoundSockets({
            awaitKick: true,
            sessionCheckIntervalMs: options.shell?.sessionCheckIntervalMs,
        });
        this._sessionCheckMs = effectiveSessionCheckIntervalMs(options.shell?.sessionCheckIntervalMs);
        this._shellManager = new CliShellSessionManager({
            enabled: options.enableShell ?? false,
            shell: options.shell,
            trustProxy: options.trustProxy,
        });
        this._allowedOrigins = options.allowedOrigins;
        this._cliRoutes = options.cliRoutes ?? true;
        this._trustProxy = options.trustProxy ?? false;
    }

    /** Installs the auth provider (users plugin) used to authenticate upgrades with tickets. */
    setAuth(auth: ICliServerAuth | undefined): void {
        this._auth = auth;
        this._shellManager.setAuth(auth);
        this._sessionBound.setAuth(auth);
    }

    /** The bus the raw `broadcastMessage` path publishes through. */
    setEventBus(bus: ICliEventBus | undefined): void {
        this._bus = bus;
    }

    /** The schema of an event type's data (the catalog's): only the properties it names leave the server. */
    setSchemaLookup(lookup: (type: string) => Record<string, unknown> | undefined): void {
        this._schemaOf = lookup;
    }

    setAllowedOrigins(origins: string[] | undefined): void {
        this._allowedOrigins = origins;
    }

    setShellEnabled(enabled: boolean): void {
        this._shellManager.setEnabled(enabled);
    }

    get shellEnabled(): boolean {
        return this._shellManager.enabled;
    }

    /** Shell access mode (`undefined` while the shell is disabled). */
    get shellAuthMode(): CliShellAuthMode | undefined {
        return this._shellManager.authMode;
    }

    /** The shell session manager (open sessions, limits, binding). */
    get shellManager(): CliShellSessionManager {
        return this._shellManager;
    }

    private static readonly EVENT_PATHS = new Set([
        '/ws/v1/qcli/events',
        '/ws/qcli/events',
    ]);

    private static readonly SHELL_PATHS = new Set([
        '/ws/v1/qcli/shell',
        '/ws/qcli/shell',
    ]);

    /**
     * Serves a plugin's WebSocket endpoint at its versioned path (`/ws/v1/qcli/...`) and without the version
     * (`/ws/qcli/...`), with the same origin and ticket checks as the server's own sockets. May be called before or
     * after {@link attach} (plugins installed at runtime mount late). A path already served keeps its first handler.
     */
    addSocket(socket: CliPluginSocket): void {
        const versioned = socket.path;
        if (!/^\/ws\/v1\/qcli\/.+/.test(versioned)) throw new Error(`invalid socket path: ${versioned}`);
        const unversioned = versioned.replace('/ws/v1/qcli/', '/ws/qcli/');
        // The server's own sockets are not for a plugin to take
        for (const path of [versioned, unversioned]) {
            if (RESERVED_SOCKET_PATHS.has(path)) throw new Error(`the socket path ${path} belongs to the server`);
        }
        for (const path of [versioned, unversioned]) {
            if (!this._pluginSockets.has(path)) this._pluginSockets.set(path, socket);
        }
    }

    /**
     * Attach to an HTTP server and listen for WebSocket upgrades on
     * event and shell paths.
     */
    attach(server: Server): void {
        // No CLI routes on this server: its sockets are not served either
        if (!this._cliRoutes) return;
        this._wss = new WebSocketServer({ noServer: true });
        this._pluginWss = new WebSocketServer({ noServer: true });
        this._shellManager.logStartupState();

        server.on('upgrade', (request, socket, head) => {
            let parsed: URL;
            try {
                parsed = new URL(request.url ?? '', 'http://localhost');
            } catch {
                return; // malformed request target: not one of our paths
            }
            const pathname = parsed.pathname;

            if (CliEventSocketManager.EVENT_PATHS.has(pathname)) {
                authorizeWsUpgrade(request, parsed, { auth: this._auth, allowedOrigins: this._allowedOrigins, trustProxy: this._trustProxy }).then(
                    (result) => {
                        if (!result.ok) {
                            rejectUpgrade(socket, result.status);
                            return;
                        }
                        this._wss!.handleUpgrade(request, socket, head, (ws) => {
                            this._wss!.emit('connection', ws, request, result.ctx);
                        });
                    },
                    () => rejectUpgrade(socket, 401),
                );
                return;
            }

            if (CliEventSocketManager.SHELL_PATHS.has(pathname)) {
                // Origin rejection stays an HTTP 403; every other refusal is
                // "accept, then close" with a code the browser can read (C5).
                authorizeWsUpgrade(request, parsed, { allowedOrigins: this._allowedOrigins, trustProxy: this._trustProxy }).then((result) => {
                    if (!result.ok) {
                        rejectUpgrade(socket, result.status);
                        return;
                    }
                    this._wss!.handleUpgrade(request, socket, head, (ws) => {
                        this._shellManager.accept(ws, request, parsed).catch((err) => {
                            logger.error('Shell session error: %s', err?.message ?? err);
                            try {
                                ws.close(1011, 'shell error');
                            } catch {
                                // ignore
                            }
                        });
                    });
                });
                return;
            }

            const pluginSocket = this._pluginSockets.get(pathname);
            if (pluginSocket) {
                this._upgradePluginSocket(pluginSocket, request, parsed, socket, head);
                return;
            }

            // Unrecognized path; leave for other upgrade handlers
        });

        this._wss.on('connection', (ws, request: IncomingMessage, auth?: CliServerAuthContext) => {
            this._clients.add(ws);
            const id = `evt-${this._nextClientId++}`;
            this._clientMeta.set(ws, {
                id,
                connectedAt: new Date(),
                remoteAddress: request.socket.remoteAddress ?? 'unknown',
                auth,
            });
            this._sessionBound.bind(ws, auth, request);
            logger.info('Client connected (id=%s)', id);
            ws.send(JSON.stringify({ type: 'connected' }));

            const disconnected = () => {
                const meta = this._clientMeta.get(ws);
                logger.info('Client disconnected (id=%s)', meta?.id ?? 'unknown');
                this._sessionBound.unbind(ws);
                this._clients.delete(ws);
                this._clientMeta.delete(ws);
            };
            ws.on('close', disconnected);
            ws.on('error', disconnected);
        });
    }

    /**
     * A plugin socket's upgrade, as the shell socket's: a foreign origin is refused with HTTP 403; every other refusal
     * accepts the socket and closes it with a code a browser can read (4401 `login required`, 4403 `forbidden`, or the
     * auth provider's own 403 text). The endpoint's `permission` is checked on a protected server.
     */
    private _upgradePluginSocket(endpoint: CliPluginSocket, request: IncomingMessage, parsed: URL, socket: Duplex, head: Buffer): void {
        authorizeWsUpgrade(request, parsed, { allowedOrigins: this._allowedOrigins, trustProxy: this._trustProxy }).then(
            (origin) => {
                if (!origin.ok) {
                    rejectUpgrade(socket, origin.status);
                    return;
                }
                this._pluginWss!.handleUpgrade(request, socket, head, (ws) => {
                    this._acceptPluginSocket(endpoint, ws, request, parsed).catch((err) => {
                        logger.error('Plugin socket %s error: %s', endpoint.path, err?.message ?? err);
                        try {
                            ws.close(1011, 'socket error');
                        } catch {
                            // ignore
                        }
                    });
                });
            },
            () => rejectUpgrade(socket, 403),
        );
    }

    private async _acceptPluginSocket(endpoint: CliPluginSocket, ws: WebSocket, request: IncomingMessage, parsed: URL): Promise<void> {
        const refuse = (code: number, reason: string) => {
            try {
                ws.close(code, closeReason(reason));
            } catch {
                // ignore
            }
        };
        let ctx: CliServerAuthContext | undefined;
        const auth = this._auth;
        if (auth) {
            const ticket = parsed.searchParams.get('ticket');
            try {
                ctx = ticket ? await auth.consumeTicket(ticket) : undefined;
            } catch (err) {
                const e = err as { status?: number; message?: string };
                if (e?.status === 403) return refuse(ShellCloseCodes.Forbidden, e.message ?? 'forbidden');
                ctx = undefined;
            }
            if (!ctx) {
                const refusal = await hostTokenRefusal(auth, request).catch(() => undefined);
                if (refusal) return refuse(ShellCloseCodes.Forbidden, refusal);
                if (auth.protectServer) return refuse(ShellCloseCodes.LoginRequired, 'login required');
            } else if (auth.protectServer && !hasServerAccess(auth, ctx)) {
                return refuse(ShellCloseCodes.Forbidden, SERVER_ACCESS_REFUSED);
            } else if (endpoint.permission && !authHasPermission(auth, ctx, endpoint.permission)) {
                // A principal always needs the socket's permission, on a server that is not protected too (a users plugin without protectServer)
                return refuse(ShellCloseCodes.Forbidden, 'forbidden');
            }
        }
        if (ws.readyState !== WebSocket.OPEN) return;
        this._sessionBound.bind(ws, ctx, request);
        ws.on('close', () => this._sessionBound.unbind(ws));
        if (auth && ctx && (endpoint.permission || auth.protectServer)) this._watchPermission(endpoint.permission, auth, ctx, ws, request);
        await endpoint.handle(ws, request, ctx);
    }

    /**
     * A plugin socket checked its permission once at the upgrade; like the shell it is checked again (every session
     * check interval and on the auth provider's session events) and closed with 4401 `permission removed` when the user
     * no longer holds it. A session that ended is closed by the session binding.
     */
    private _watchPermission(permission: string | undefined, auth: ICliServerAuth, ctx: CliServerAuthContext, ws: WebSocket, request: IncomingMessage): void {
        if (!auth.revalidate) return;
        let checking = false;
        let current = ctx;
        const check = async () => {
            if (checking || ws.readyState !== WebSocket.OPEN) return;
            checking = true;
            try {
                const fresh = await auth.revalidate!(current, request);
                if (fresh) {
                    current = { ...current, permissions: fresh.permissions };
                    if ((auth.protectServer && !hasServerAccess(auth, fresh)) || (permission && !authHasPermission(auth, fresh, permission))) ws.close(ShellCloseCodes.LoginRequired, closeReason('permission removed'));
                }
            } catch {
                // an unreadable session is the session binding's to close
            } finally {
                checking = false;
            }
        };
        const timer = setInterval(() => void check(), this._sessionCheckMs);
        timer.unref?.();
        const off = auth.onSessionEvent?.(() => void check());
        ws.on('close', () => {
            clearInterval(timer);
            off?.();
        });
    }

    /**
     * Sends a raw message through the event bus (`type` from the message, the rest as data), so the catalog decides who receives it:
     * an undeclared type is internal and reaches nobody. Kept for hosts that still pass this function to a plugin; publish on the bus instead.
     * @deprecated
     */
    broadcastMessage(message: Record<string, unknown>): void {
        const { type, timestamp, ...data } = message;
        if (typeof type !== 'string' || !type) return;
        // Not logged: a log line is an event too (`log:entry`), so a warning from here could feed itself
        if (!this._bus) return;
        // A raw `session-kicked` names its user inside `data`
        const named = (data.data as { userId?: unknown } | undefined)?.userId;
        void this._bus.publish(type, timestamp === undefined ? data : { ...data, timestamp }, typeof named === 'string' ? { userId: named } : undefined);
    }

    /** `session-kicked`: only the sockets of the affected user learn of it; the one of the ended session is closed. */
    private _deliverKicked(event: CliEvent): void {
        const payload = (event.data.data ?? {}) as Record<string, unknown>;
        const message = JSON.stringify({ ...event.data, type: event.type });
        const userId = event.audience.userId ?? (typeof payload.userId === 'string' ? payload.userId : undefined);
        const toClose: WebSocket[] = [];
        for (const ws of this._clients) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            const auth = this._clientMeta.get(ws)?.auth;
            if (!auth || !userId || auth.userId !== userId) continue;
            ws.send(message);
            if (auth.sessionId && auth.sessionId === payload.sessionId) toClose.push(ws);
        }
        for (const ws of toClose) this._sessionBound.kicked(ws);
    }

    /**
     * Sends a bus event to the sockets its audience allows (the subscriber of `*`
     * that `createCliServer` installs). Without an auth provider protecting the
     * server, every socket receives every event.
     */
    deliverEvent(event: CliEvent): void {
        // Nothing leaves for an internal event (an undeclared type, or one declared internal), nor for a local one past this process
        if (event.audience.internal) return;
        if (USER_SCOPED_EVENTS.has(event.type)) {
            // Control message with its own delivery rules (and socket closing)
            this._deliverKicked(event);
            return;
        }
        const wire = limitWireData(this._schemaOf(event.type), event.data);
        // In development the fields the schema does not name are reported once per type (in production they are dropped silently)
        if (process.env.NODE_ENV !== 'production' && !this._warnedDrops.has(event.type) && Object.keys(event.data).some((k) => !(k in wire)) && !('truncated' in wire)) {
            this._warnedDrops.add(event.type);
            logger.warn('%s: the fields %s are not in its schema and do not leave the server', event.type, Object.keys(event.data).filter((k) => !(k in wire)).join(', '));
        }
        const message = toCliEventMessage({ type: event.type, timestamp: event.timestamp, data: wire });
        this._send(message, event.audience);
    }

    /**
     * Personalizes every message of `type` per socket (one per type; the server's `notification:changed`). The first owner
     * of a type keeps it: a personalizer another owner sets for the same type is refused with a warning.
     */
    setPersonalizer(type: string, personalizer: CliEventPersonalizer | undefined, owner = 'server'): void {
        if (personalizer) {
            const current = this._personalizerOwners.get(type);
            if (this._personalizers.has(type) && current !== owner) {
                logger.warn('Event %s already has a personalizer from %s; the one from %s is ignored', type, current ?? 'server', owner);
                return;
            }
            this._personalizers.set(type, personalizer);
            this._personalizerOwners.set(type, owner);
        } else if (!this._personalizerOwners.has(type) || this._personalizerOwners.get(type) === owner) {
            this._personalizers.delete(type);
            this._personalizerOwners.delete(type);
        }
    }

    /** Sends `message` to every open socket the audience allows (sockets of ended sessions excepted). */
    private _send(message: Record<string, unknown>, audience: CliEventAudience): void {
        const personalize = typeof message.type === 'string' ? this._personalizers.get(message.type) : undefined;
        const shared = personalize ? '' : JSON.stringify(message);
        for (const ws of this._clients) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            // A socket whose session ended only waits for its session-kicked
            if (this._sessionBound.isEnding(ws)) continue;
            const auth = this._clientMeta.get(ws)?.auth;
            if (!this._allows(auth, audience)) continue;
            let data = shared;
            if (personalize) {
                let own: Record<string, unknown> | undefined;
                try {
                    own = personalize(message, this._auth ? auth : undefined);
                } catch {
                    // Fails closed: a personalizer that throws never lets the raw message reach this socket
                    continue;
                }
                if (!own) continue;
                data = JSON.stringify(own);
            }
            try {
                ws.send(data);
            } catch {
                // A closing socket: never log here (log entries are events too)
            }
        }
    }

    /** Audience check: everyone on an unprotected server; else the user, or anyone holding the permission. */
    private _allows(auth: CliServerAuthContext | undefined, audience: CliEventAudience): boolean {
        const principal = auth ? { userId: auth.userId, can: (p: string) => !!this._auth && authHasPermission(this._auth, auth, p) } : undefined;
        return audienceAllows(audience, principal, !!this._auth);
    }

    /**
     * Broadcast a disconnect event to all connected clients and close sockets (with `code`: 1000 on shutdown,
     * 1012 on a restart), shell sessions included.
     */
    async broadcastDisconnect(code = 1000, reason = 'Server shutting down'): Promise<void> {
        logger.info('Broadcasting disconnect to %d clients', this._clients.size);
        const message = JSON.stringify({ type: 'disconnect' });

        const promises: Promise<void>[] = [];

        for (const ws of this._clients) {
            if (ws.readyState === WebSocket.OPEN) {
                promises.push(
                    new Promise<void>((resolve) => {
                        ws.send(message, () => {
                            ws.close(code, reason);
                            resolve();
                        });
                    }),
                );
            }
        }

        await Promise.all(promises);
        if (code === 1000) this._shellManager.dispose();
        else this._shellManager.dispose(code, reason);
        this._sessionBound.dispose();
        this._clients.clear();
        this._clientMeta.clear();
    }

    /**
     * Return information about all currently connected event clients.
     */
    getClients(): CliWebSocketClientInfo[] {
        const result: CliWebSocketClientInfo[] = [];
        for (const ws of this._clients) {
            if (ws.readyState === WebSocket.OPEN) {
                const meta = this._clientMeta.get(ws);
                if (meta) {
                    result.push({
                        id: meta.id,
                        connectedAt: meta.connectedAt.toISOString(),
                        remoteAddress: meta.remoteAddress,
                        type: 'events',
                    });
                }
            }
        }
        return result;
    }

    /** Terminates all connections and closes the WebSocket server. */
    dispose(): void {
        this._shellManager.dispose();
        this._sessionBound.dispose();
        for (const ws of this._clients) {
            ws.terminate();
        }
        this._clients.clear();
        this._clientMeta.clear();
        for (const ws of this._pluginWss?.clients ?? []) ws.terminate();
        this._pluginWss?.close();
        this._wss?.close();
    }
}
