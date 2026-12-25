import { WebSocket, WebSocketServer } from 'ws';
import type { Server, IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { URL } from 'url';
import { randomUUID } from 'crypto';
import { CliShellSessionManager } from './cli-shell-session-manager';
import { CliShellAuthMode, CliShellOptions } from './cli-shell-options';
import { createLogger } from '../utils/logger';
import { authHasPermission, CliServerAuthContext, ICliServerAuth } from '../auth/cli-server-auth';
import { hasServerAccess, SERVER_ACCESS_REFUSED } from '../auth/server-access';
import type { HostPolicy } from '../auth/allowed-hosts';
import { authorizeWsUpgrade, hostTokenRefusal, rejectUpgrade } from '../auth/ws-upgrade-auth';
import { ShellCloseCodes, effectiveSessionCheckIntervalMs } from './cli-shell-options';
import { closeReason } from './cli-shell-session-manager';
import { SessionBoundSockets } from './session-bound-sockets';
import { EventSocketProtocol, MAX_PATTERNS, MAX_SUBSCRIPTIONS } from './event-socket-protocol';
import { CliEvent, CliEventAudience, CliPluginSocket, ICliEventBus, audienceAllows, limitWireData, toCliEventMessage } from '@qodalis/cli-server-abstractions';

const logger = createLogger('EventSocket');

/** Information about a connected WebSocket event client. */
export interface CliWebSocketClientInfo {
    id: string;
    connectedAt: string;
    remoteAddress: string;
    type: 'events';
}

/** One open events socket as `GET /events/connections` shows it. */
export interface CliEventConnection {
    id: string;
    connectedAt: string;
    protocol: 1 | 2;
    userId?: string;
    userName?: string;
    address: string;
    subscriptions: number;
    sent: number;
    dropped: number;
}

interface ClientEntry {
    id: string;
    connectedAt: Date;
    remoteAddress: string;
    /** Identity from a WS ticket, when one was presented (its permissions are re-resolved while the socket is open). */
    auth?: CliServerAuthContext;
    request: IncomingMessage;
    /** Protocol v2 (`/ws/v2/qcli/events`): nothing arrives before a subscribe. v1 has the implicit subscription `*`. */
    v2: boolean;
    protocol: EventSocketProtocol;
    /** Its subscriptions (the protocol's). */
    subs: Map<string, string[]>;
    /** Frames written and not yet flushed by the socket (count, bytes). */
    inflight: number;
    inflightBytes: number;
    /** Events dropped since the queue last drained; when the drop began (a socket that stays full for 30 s is closed). */
    dropped: number;
    lagSince?: number;
    /** The revalidation of the principal in progress (they run one at a time) and the number of the newest one asked for. */
    revalidating?: Promise<void>;
    revalidateWanted?: number;
    /** Times of the inbound frames of the last 10 s. */
    frames: number[];
    /** Frames written, and events dropped for good (the queue was full), since the socket opened. */
    sent: number;
    droppedTotal: number;
}

/** Limits of the events sockets (contract 3A.4). */
export interface CliSocketLimits {
    perUser: number;
    total: number;
    queueEvents: number;
    queueBytes: number;
}
export const DEFAULT_SOCKET_LIMITS: CliSocketLimits = { perUser: 20, total: 1000, queueEvents: 1000, queueBytes: 4 * 1024 * 1024 };
const MAX_INBOUND_FRAME_BYTES = 8 * 1024;
const MAX_INBOUND_FRAMES = 20;
const INBOUND_WINDOW_MS = 10_000;
const SLOW_SOCKET_MS = 30_000;
const PRINCIPAL_REFRESH_MS = 30_000;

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
    /** The hosts a server without sign-in answers (contract 21.2). */
    hostPolicy?: HostPolicy;
    /** False on a server without CLI routes (`createCliServer({ cliRoutes: false })`): `attach()` does nothing. Default true. */
    cliRoutes?: boolean;
    /** Limits of the events sockets (defaults: 20 per user, 1,000 in all, 1,000 queued events or 4 MB per socket). */
    sockets?: Partial<CliSocketLimits>;
    /** The id of this server instance, sent in the v2 `hello` (default: a new UUID). */
    instanceId?: string;
}

/**
 * Rewrites an event's message for one socket (its caller, undefined on a server without sign-in), e.g. the caller's
 * own unread count of `notification:changed`. Returning undefined skips that socket.
 */
export type CliEventPersonalizer = (message: Record<string, unknown>, auth: CliServerAuthContext | undefined) => Record<string, unknown> | undefined;

/** Events delivered only to sockets authenticated as the event's user. */
/** How long a socket of a session that cannot be resolved waits for the session binding's `session-kicked` before it is closed anyway. */
const SESSION_NOTICE_GRACE_MS = 400;
const USER_SCOPED_EVENTS = new Set(['session-kicked']);

/** The paths of the server's own sockets (versioned and not); a plugin cannot serve them. */
const RESERVED_SOCKET_PATHS = new Set([...['events', 'shell', 'logs'].flatMap((n) => [`/ws/v1/qcli/${n}`, `/ws/qcli/${n}`]), '/ws/v2/qcli/events']);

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
    /** The events sockets: inbound frames are at most 8 KB. */
    private _eventsWss: WebSocketServer | null = null;
    private readonly _limits: CliSocketLimits;
    readonly instanceId: string;
    private _timers: Array<ReturnType<typeof setInterval>> = [];
    private _pluginWss: WebSocketServer | null = null;
    /** Sockets plugins serve (`MountablePlugin.sockets`), by path (versioned and unversioned). */
    private readonly _pluginSockets = new Map<string, CliPluginSocket>();
    private readonly _clients = new Set<WebSocket>();
    private readonly _clientMeta = new Map<WebSocket, ClientEntry>();
    private readonly _shellManager: CliShellSessionManager;
    private _nextClientId = 1;
    private _auth?: ICliServerAuth;
    private _allowedOrigins?: string[];
    private _hostPolicy?: HostPolicy;
    private readonly _trustProxy: boolean | number;
    private readonly _cliRoutes: boolean;
    private readonly _sessionBound: SessionBoundSockets;
    private readonly _sessionCheckMs: number;
    private readonly _personalizers = new Map<string, CliEventPersonalizer>();
    private readonly _personalizerOwners = new Map<string, string>();
    private _bus?: ICliEventBus;
    /** The event numbers, when the server keeps them (frames sent and dropped, contract 27.1). */
    private _stats?: { socketsSent: number; socketsDropped: number };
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
        this._limits = { ...DEFAULT_SOCKET_LIMITS, ...options.sockets };
        this.instanceId = options.instanceId ?? randomUUID();
        this._allowedOrigins = options.allowedOrigins;
        this._hostPolicy = options.hostPolicy;
        this._cliRoutes = options.cliRoutes ?? true;
        this._trustProxy = options.trustProxy ?? false;
    }

    /** Installs the auth provider (users plugin) used to authenticate upgrades with tickets. */
    setAuth(auth: ICliServerAuth | undefined): void {
        this._unsubscribeSessions?.();
        this._auth = auth;
        this._unsubscribeSessions = auth?.onSessionEvent?.(() => void this.principalChanged());
        this._shellManager.setAuth(auth);
        this._sessionBound.setAuth(auth);
    }

    /** The bus the raw `broadcastMessage` path publishes through. */
    setStats(stats: { socketsSent: number; socketsDropped: number } | undefined): void {
        this._stats = stats;
    }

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
        '/ws/v2/qcli/events',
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
        this._eventsWss = new WebSocketServer({ noServer: true, maxPayload: MAX_INBOUND_FRAME_BYTES });
        this._shellManager.logStartupState();
        this._startTimers();

        server.on('upgrade', (request, socket, head) => {
            let parsed: URL;
            try {
                parsed = new URL(request.url ?? '', 'http://localhost');
            } catch {
                return; // malformed request target: not one of our paths
            }
            const pathname = parsed.pathname;

            if (CliEventSocketManager.EVENT_PATHS.has(pathname)) {
                authorizeWsUpgrade(request, parsed, { auth: this._auth, allowedOrigins: this._allowedOrigins, trustProxy: this._trustProxy, hostPolicy: this._hostPolicy, requireTicket: true }).then(
                    (result) => {
                        if (!result.ok) {
                            rejectUpgrade(socket, result.status);
                            return;
                        }
                        if (!this._hasRoom(result.ctx)) {
                            rejectUpgrade(socket, 429);
                            return;
                        }
                        const v2 = pathname === '/ws/v2/qcli/events';
                        this._eventsWss!.handleUpgrade(request, socket, head, (ws) => {
                            this._eventsWss!.emit('connection', ws, request, result.ctx, v2);
                        });
                    },
                    () => rejectUpgrade(socket, 401),
                );
                return;
            }

            if (CliEventSocketManager.SHELL_PATHS.has(pathname)) {
                // Origin rejection stays an HTTP 403; every other refusal is
                // "accept, then close" with a code the browser can read (C5).
                authorizeWsUpgrade(request, parsed, { allowedOrigins: this._allowedOrigins, trustProxy: this._trustProxy, hostPolicy: this._hostPolicy }).then((result) => {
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

            // Under the server's own prefixes (/ws/v<n>/qcli/..., /ws/qcli/...) the server owns the namespace: what it does not serve is 404 at once.
            // The logs socket is served by its own manager. Paths elsewhere stay for the host's handlers.
            if (/^\/ws\/(v\d+\/)?qcli\//.test(pathname) && !RESERVED_SOCKET_PATHS.has(pathname)) {
                rejectUpgrade(socket, 404);
            }
        });

        (this._eventsWss as { on(event: string, listener: (ws: WebSocket, request: IncomingMessage, auth: CliServerAuthContext | undefined, v2: boolean) => void): void }).on('connection', (ws, request, auth, v2) => {
            this._clients.add(ws);
            const id = `evt-${this._nextClientId++}`;
            const protocol = new EventSocketProtocol();
            const meta: ClientEntry = {
                id,
                connectedAt: new Date(),
                remoteAddress: request.socket.remoteAddress ?? 'unknown',
                auth,
                request,
                v2,
                protocol,
                subs: protocol.subs,
                inflight: 0,
                inflightBytes: 0,
                dropped: 0,
                frames: [],
                sent: 0,
                droppedTotal: 0,
            };
            this._clientMeta.set(ws, meta);
            this._sessionBound.bind(ws, auth, request);
            logger.info('Client connected (id=%s, v%d)', id, v2 ? 2 : 1);
            // v1 keeps its greeting and its implicit subscription to everything; v2 says hello and waits for a subscribe
            this._write(ws, meta, JSON.stringify(v2 ? { op: 'hello', v: 2, instanceId: this.instanceId, limits: { subscriptions: MAX_SUBSCRIPTIONS, patterns: MAX_PATTERNS } } : { type: 'connected' }), true);

            ws.on('message', (raw: unknown) => this._onFrame(ws, meta, String(raw)));
            const disconnected = () => {
                logger.info('Client disconnected (id=%s)', meta.id);
                this._sessionBound.unbind(ws);
                this._clients.delete(ws);
                this._clientMeta.delete(ws);
            };
            ws.on('close', disconnected);
            ws.on('error', disconnected);
        });
    }

    /** True while another events socket fits the limits (per user and in all). */
    private _hasRoom(ctx: CliServerAuthContext | undefined): boolean {
        if (this._clients.size >= this._limits.total) return false;
        if (!ctx) return true;
        let own = 0;
        for (const meta of this._clientMeta.values()) if (meta.auth?.userId === ctx.userId) own++;
        return own < this._limits.perUser;
    }

    /** Writes a frame; beyond the queue limits the frame is dropped and counted instead (control frames always go). */
    private _write(ws: WebSocket, meta: ClientEntry, frame: string, control = false): boolean {
        if (ws.readyState !== WebSocket.OPEN) return false;
        const bytes = Buffer.byteLength(frame);
        if (!control && (meta.inflight >= this._limits.queueEvents || meta.inflightBytes + bytes > this._limits.queueBytes)) {
            meta.dropped++;
            meta.droppedTotal++;
            if (this._stats) this._stats.socketsDropped++;
            meta.lagSince ??= Date.now();
            return false;
        }
        meta.inflight++;
        meta.sent++;
        if (this._stats && !control) this._stats.socketsSent++;
        meta.inflightBytes += bytes;
        try {
            ws.send(frame, () => {
                meta.inflight--;
                meta.inflightBytes -= bytes;
                if (meta.inflight === 0 && meta.dropped > 0) {
                    // Drained: a v2 socket is told how many events it missed
                    const dropped = meta.dropped;
                    meta.dropped = 0;
                    meta.lagSince = undefined;
                    if (meta.v2) this._write(ws, meta, JSON.stringify({ op: 'lagged', dropped }), true);
                }
            });
        } catch {
            meta.inflight--;
            meta.inflightBytes -= bytes;
            return false;
        }
        return true;
    }

    /** An inbound frame: at most 20 in 10 seconds (else close 4408); v2 frames are the protocol, v1 sends nothing meaningful. */
    private _onFrame(ws: WebSocket, meta: ClientEntry, text: string): void {
        const now = Date.now();
        meta.frames = meta.frames.filter((t) => now - t < INBOUND_WINDOW_MS);
        meta.frames.push(now);
        if (meta.frames.length > MAX_INBOUND_FRAMES) {
            ws.close(4408, closeReason('too many messages'));
            return;
        }
        if (!meta.v2) return;
        for (const reply of meta.protocol.handle(text)) this._write(ws, meta, JSON.stringify(reply), true);
    }

    /** Housekeeping: slow sockets are closed; principals are resolved again. */
    private _startTimers(): void {
        const slow = setInterval(() => {
            const now = Date.now();
            for (const [ws, meta] of this._clientMeta) {
                if (meta.lagSince !== undefined && now - meta.lagSince > SLOW_SOCKET_MS) ws.close(4409, closeReason('too slow'));
            }
        }, 5000);
        const refresh = setInterval(() => void this.principalChanged(), PRINCIPAL_REFRESH_MS);
        slow.unref?.();
        refresh.unref?.();
        this._timers.push(slow, refresh);
    }
    private _unsubscribeSessions?: () => void;

    /**
     * A principal changed (a user, group, token or session of the users plugin): the sockets of `userId` (all when absent) resolve
     * their permissions again, so what they receive follows the change. Also runs every 30 seconds.
     */
    /** Resolves a caller again with the auth provider (`undefined` when it cannot be resolved any more); for what streams with a caller, such as `events tail`. */
    revalidateCaller(): ((ctx: CliServerAuthContext) => Promise<CliServerAuthContext | undefined>) | undefined {
        const auth = this._auth;
        return auth?.revalidate ? (ctx) => auth.revalidate!(ctx) : undefined;
    }

    async principalChanged(userId?: string): Promise<void> {
        const auth = this._auth;
        if (!auth?.revalidate) return;
        await Promise.all(
            [...this._clientMeta]
                .filter(([ws, meta]) => meta.auth && (!userId || meta.auth.userId === userId) && ws.readyState === WebSocket.OPEN)
                .map(([ws, meta]) => this._revalidate(ws, meta)),
        );
    }

    /**
     * Resolves one socket's principal again. The runs of one socket go one at a time and a run that finds a newer request queued does not write
     * its answer (the newest wins, so an older read never puts back permissions from before a change). A principal that cannot be resolved any
     * more (user disabled or deleted, token revoked, session ended) closes the socket at once with 4401 (contract 21.1).
     */
    private _revalidate(ws: WebSocket, meta: ClientEntry): Promise<void> {
        const auth = this._auth!;
        const wanted = (meta.revalidateWanted = (meta.revalidateWanted ?? 0) + 1);
        const run = async (): Promise<void> => {
            if (ws.readyState !== WebSocket.OPEN || !meta.auth) return;
            try {
                const fresh = await auth.revalidate!(meta.auth, meta.request);
                if (meta.revalidateWanted !== wanted) return;
                if (!fresh) {
                    // A session socket is told `session-kicked` first by the session binding, which then closes it; this close is the net under it (a
                    // change made on another copy, a disabled user): it waits a moment for that notice. Token and adapter sockets have no such notice
                    const close = () => {
                        if (ws.readyState === WebSocket.OPEN) ws.close(ShellCloseCodes.LoginRequired, closeReason('session ended'));
                    };
                    if (meta.auth.sessionId) setTimeout(close, SESSION_NOTICE_GRACE_MS).unref?.();
                    else close();
                    return;
                }
                meta.auth = { ...meta.auth, permissions: fresh.permissions };
                if (auth.protectServer && !hasServerAccess(auth, fresh)) ws.close(ShellCloseCodes.LoginRequired, closeReason('permission removed'));
            } catch {
                // an unreadable session is the session binding's to close
            }
        };
        meta.revalidating = (meta.revalidating ?? Promise.resolve()).then(run, run);
        return meta.revalidating;
    }

    /**
     * A plugin socket's upgrade, as the shell socket's: a foreign origin is refused with HTTP 403; every other refusal
     * accepts the socket and closes it with a code a browser can read (4401 `login required`, 4403 `forbidden`, or the
     * auth provider's own 403 text). The endpoint's `permission` is checked on a protected server.
     */
    private _upgradePluginSocket(endpoint: CliPluginSocket, request: IncomingMessage, parsed: URL, socket: Duplex, head: Buffer): void {
        authorizeWsUpgrade(request, parsed, { allowedOrigins: this._allowedOrigins, trustProxy: this._trustProxy, hostPolicy: this._hostPolicy }).then(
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
    broadcastMessage(message: Record<string, unknown>, source?: string): void {
        const { type, timestamp, ...data } = message;
        if (typeof type !== 'string' || !type) return;
        // Not logged: a log line is an event too (`log:entry`), so a warning from here could feed itself
        if (!this._bus) return;
        // A raw `session-kicked` names its user inside `data`
        const named = (data.data as { userId?: unknown } | undefined)?.userId;
        void this._bus.publish(type, timestamp === undefined ? data : { ...data, timestamp }, typeof named === 'string' ? { userId: named } : undefined, source ? { source } : undefined);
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
            const meta = this._clientMeta.get(ws)!;
            // v2 carries it as an event frame under any subscription; v1 as the flat message
            if (meta.v2) this._write(ws, meta, JSON.stringify({ op: 'event', subs: [...meta.subs.keys()], event: { id: event.id, type: event.type, time: event.timestamp, source: event.source, data: payload } }), true);
            else this._write(ws, meta, message, true);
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
        this._send(message, event);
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

    /** Sends `message` to every open socket the audience allows and whose subscriptions match (sockets of ended sessions excepted). */
    private _send(message: Record<string, unknown>, event: CliEvent): void {
        const audience = event.audience;
        const personalize = typeof message.type === 'string' ? this._personalizers.get(message.type) : undefined;
        const shared = personalize ? '' : JSON.stringify(message);
        for (const ws of this._clients) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            // A socket whose session ended only waits for its session-kicked
            if (this._sessionBound.isEnding(ws)) continue;
            const meta = this._clientMeta.get(ws);
            if (!meta) continue;
            const auth = meta.auth;
            // v2 receives only what it subscribed to
            let subs: string[] | undefined;
            if (meta.v2) {
                subs = meta.protocol.matching(event.type);
                if (subs.length === 0) continue;
            }
            if (!this._allows(auth, audience)) continue;
            let own: Record<string, unknown> = message;
            let data = shared;
            if (personalize) {
                let result: Record<string, unknown> | undefined;
                try {
                    result = personalize(message, this._auth ? auth : undefined);
                } catch {
                    // Fails closed: a personalizer that throws never lets the raw message reach this socket
                    continue;
                }
                if (!result) continue;
                own = result;
                data = JSON.stringify(result);
            }
            if (meta.v2) {
                const { type: _type, timestamp: _timestamp, ...rest } = own;
                data = JSON.stringify({
                    op: 'event',
                    subs,
                    event: { id: event.id, type: event.type, time: event.timestamp, source: event.source, ...(event.correlationId ? { correlationId: event.correlationId } : {}), ...(event.causationId ? { causationId: event.causationId } : {}), data: rest },
                });
            }
            this._write(ws, meta, data);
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
                        const meta = this._clientMeta.get(ws);
                        ws.send(meta?.v2 ? JSON.stringify({ op: 'error', code: 'disconnect', message: reason }) : message, () => {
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
        this._stopTimers();
        this._clients.clear();
        this._clientMeta.clear();
    }

    private _stopTimers(): void {
        for (const t of this._timers) clearInterval(t);
        this._timers = [];
        this._unsubscribeSessions?.();
        this._unsubscribeSessions = undefined;
    }

    /** The patterns each open events socket holds, for `GET /events/subscribers`: counts per pattern, never who. A version-1 socket holds none of its own (it gets everything it may see). */
    getSubscriptionPatterns(): Array<{ protocol: 1 | 2; patterns: string[] }> {
        const out: Array<{ protocol: 1 | 2; patterns: string[] }> = [];
        for (const ws of this._clients) {
            const meta = this._clientMeta.get(ws);
            if (!meta || ws.readyState !== WebSocket.OPEN) continue;
            out.push({ protocol: meta.v2 ? 2 : 1, patterns: meta.v2 ? [...meta.subs.values()].flat() : [] });
        }
        return out;
    }

    /** The open events sockets (`GET /events/connections`): protocol, who, where from (`X-Forwarded-For` only with `trustProxy`), subscriptions, frames sent and events dropped. */
    getConnections(): CliEventConnection[] {
        const out: CliEventConnection[] = [];
        for (const ws of this._clients) {
            const meta = this._clientMeta.get(ws);
            if (!meta || ws.readyState !== WebSocket.OPEN) continue;
            const forwarded = this._trustProxy ? String(meta.request.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
            out.push({
                id: meta.id,
                connectedAt: meta.connectedAt.toISOString(),
                protocol: meta.v2 ? 2 : 1,
                ...(meta.auth ? { userId: meta.auth.userId, userName: meta.auth.userName } : {}),
                address: forwarded || meta.remoteAddress,
                subscriptions: meta.v2 ? meta.subs.size : 1,
                sent: meta.sent,
                dropped: meta.droppedTotal,
            });
        }
        return out;
    }

    /**
     * Return information about all currently connected event clients.
     */
    getClients(): Array<CliWebSocketClientInfo & CliEventConnection> {
        const connections = new Map(this.getConnections().map((c) => [c.id, c]));
        const result: Array<CliWebSocketClientInfo & CliEventConnection> = [];
        for (const ws of this._clients) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            const meta = this._clientMeta.get(ws);
            const connection = meta && connections.get(meta.id);
            if (meta && connection) result.push({ ...connection, remoteAddress: meta.remoteAddress, type: 'events' });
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
        this._stopTimers();
        this._eventsWss?.close();
        this._wss?.close();
    }
}
