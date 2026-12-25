import { WebSocket, WebSocketServer } from 'ws';
import type { Server, IncomingMessage } from 'http';
import { URL } from 'url';
import { createLogger } from '../utils/logger';
import { CliServerAuthContext, CliServerPermissions, ICliServerAuth } from '../auth/cli-server-auth';
import type { HostPolicy } from '../auth/allowed-hosts';
import { authorizeWsUpgrade, rejectUpgrade } from '../auth/ws-upgrade-auth';
import { SessionBoundSockets } from './session-bound-sockets';

const logger = createLogger('LogSocket');

/** Information about a connected WebSocket log-streaming client. */
export interface CliLogWebSocketClientInfo {
    id: string;
    connectedAt: string;
    remoteAddress: string;
    levelFilter: string | null;
    type: 'logs';
}

interface LogClientEntry {
    id: string;
    ws: WebSocket;
    connectedAt: Date;
    remoteAddress: string;
    levelFilter: string | null;
}

/**
 * Level ordering from lowest to highest severity.
 * Matches the Python/C# implementations.
 */
const LEVEL_ORDER: Record<string, number> = {
    verbose: 0,
    debug: 1,
    information: 2,
    warning: 3,
    error: 4,
    fatal: 5,
};

/**
 * Maps short/uppercase log levels (used by LogRingBuffer) to the
 * standard level names used across all three servers.
 */
const LEVEL_ALIASES: Record<string, string> = {
    info: 'information',
    warn: 'warning',
    err: 'error',
};

function normalizeLevel(level: string): string {
    const lower = level.toLowerCase();
    return LEVEL_ALIASES[lower] ?? lower;
}

/**
 * Manages WebSocket connections for streaming log messages to clients.
 *
 * Parity with CliLogSocketManager in the .NET and Python servers.
 * Handles `/ws/v1/qcli/logs` and `/ws/qcli/logs` upgrade paths. Sockets
 * authenticated with a stored session are bound to it: once it ends they are
 * closed with 4401 `session ended` (see {@link SessionBoundSockets}). Sockets
 * opened through an external auth adapter are re-checked through it every
 * `sessionCheckIntervalMs` and close once it fails or the user lost `logs:read`.
 */
export class CliLogSocketManager {
    private _wss: WebSocketServer | null = null;
    private readonly _clients = new Map<string, LogClientEntry>();
    private _nextClientId = 1;
    private _auth?: ICliServerAuth;
    private _allowedOrigins?: string[];
    private _hostPolicy?: HostPolicy;
    private readonly _trustProxy: boolean | number;
    private readonly _sessionBound: SessionBoundSockets;
    private readonly _cliRoutes: boolean;

    /**
     * @param options.sessionCheckIntervalMs Re-check interval of sockets opened through an
     *   external auth adapter (the shell's `sessionCheckIntervalMs`: default 30 s, at most 60 s).
     * @param options.cliRoutes False on a server without CLI routes: `attach()` does nothing (default true).
     */
    constructor(
        options: { allowedOrigins?: string[]; trustProxy?: boolean | number; sessionCheckIntervalMs?: number; cliRoutes?: boolean; hostPolicy?: HostPolicy } = {},
    ) {
        this._sessionBound = new SessionBoundSockets({
            externalPermission: CliServerPermissions.LogsRead,
            sessionCheckIntervalMs: options.sessionCheckIntervalMs,
        });
        this._allowedOrigins = options.allowedOrigins;
        this._hostPolicy = options.hostPolicy;
        this._trustProxy = options.trustProxy ?? false;
        this._cliRoutes = options.cliRoutes ?? true;
    }

    /** Installs the auth provider; when it protects the server, upgrades need a ticket and `logs:read`. */
    setAuth(auth: ICliServerAuth | undefined): void {
        this._auth = auth;
        this._sessionBound.setAuth(auth);
    }

    setAllowedOrigins(origins: string[] | undefined): void {
        this._allowedOrigins = origins;
    }

    private static readonly LOG_PATHS = new Set([
        '/ws/v1/qcli/logs',
        '/ws/qcli/logs',
    ]);

    /**
     * Check whether a log at `logLevel` passes the `filterLevel` gate.
     */
    static shouldSendLog(filterLevel: string | null, logLevel: string): boolean {
        if (!filterLevel) return true;

        const filterOrd = LEVEL_ORDER[normalizeLevel(filterLevel)];
        const logOrd = LEVEL_ORDER[normalizeLevel(logLevel)];

        // Unknown levels always pass
        if (filterOrd === undefined || logOrd === undefined) return true;

        return logOrd >= filterOrd;
    }

    /**
     * Format a log message as a JSON string matching the cross-server schema.
     */
    static formatLogMessage(level: string, message: string, category?: string | null): string {
        return JSON.stringify({
            type: 'log',
            timestamp: new Date().toISOString(),
            level: normalizeLevel(level),
            message,
            category: category ?? null,
        });
    }

    /**
     * Attach to an HTTP server and handle WebSocket upgrades on log paths.
     *
     * If you already have a `CliEventSocketManager` attached, call this
     * method on the same `server` — Node's `upgrade` event supports
     * multiple listeners, and each manager only handles its own paths.
     */
    attach(server: Server): void {
        // No CLI routes on this server: its sockets are not served either
        if (!this._cliRoutes) return;
        this._wss = new WebSocketServer({ noServer: true });

        server.on('upgrade', (request, socket, head) => {
            let parsed: URL;
            try {
                parsed = new URL(request.url ?? '', 'http://localhost');
            } catch {
                return; // malformed request target: not one of our paths
            }
            const pathname = parsed.pathname;

            if (!CliLogSocketManager.LOG_PATHS.has(pathname)) return;

            authorizeWsUpgrade(request, parsed, {
                auth: this._auth,
                allowedOrigins: this._allowedOrigins,
                trustProxy: this._trustProxy,
                hostPolicy: this._hostPolicy,
                permission: CliServerPermissions.LogsRead,
            }).then(
                (result) => {
                    if (!result.ok) {
                        rejectUpgrade(socket, result.status);
                        return;
                    }
                    this._wss!.handleUpgrade(request, socket, head, (ws) => {
                        const levelFilter = parsed.searchParams.get('level') || null;
                        this._handleConnection(ws, request, levelFilter, result.ctx);
                    });
                },
                () => rejectUpgrade(socket, 401),
            );
        });
    }

    /**
     * Broadcast a log message to all connected clients whose filter allows it.
     */
    broadcastLog(level: string, message: string, category?: string | null): void {
        if (this._clients.size === 0) return;

        let formatted: string | null = null;

        for (const entry of this._clients.values()) {
            if (entry.ws.readyState !== WebSocket.OPEN) continue;
            if (!CliLogSocketManager.shouldSendLog(entry.levelFilter, level)) continue;

            // Lazy-format only when there's at least one recipient
            if (!formatted) {
                formatted = CliLogSocketManager.formatLogMessage(level, message, category);
            }

            try {
                entry.ws.send(formatted);
            } catch {
                // ignore send errors; cleanup happens on close/error events
            }
        }
    }

    /**
     * Send a disconnect message to all clients and close connections.
     */
    async broadcastDisconnect(code = 1000, reason = 'Server shutting down'): Promise<void> {
        logger.info('Broadcasting disconnect to %d log clients', this._clients.size);
        const disconnectMsg = JSON.stringify({ type: 'disconnect' });
        const promises: Promise<void>[] = [];

        for (const entry of this._clients.values()) {
            if (entry.ws.readyState === WebSocket.OPEN) {
                promises.push(
                    new Promise<void>((resolve) => {
                        entry.ws.send(disconnectMsg, () => {
                            entry.ws.close(code, reason);
                            resolve();
                        });
                    }),
                );
            }
        }

        await Promise.all(promises);
        this._sessionBound.dispose();
        this._clients.clear();
    }

    /**
     * Return information about all currently connected log clients.
     */
    getClients(): CliLogWebSocketClientInfo[] {
        const result: CliLogWebSocketClientInfo[] = [];
        for (const entry of this._clients.values()) {
            if (entry.ws.readyState === WebSocket.OPEN) {
                result.push({
                    id: entry.id,
                    connectedAt: entry.connectedAt.toISOString(),
                    remoteAddress: entry.remoteAddress,
                    levelFilter: entry.levelFilter,
                    type: 'logs',
                });
            }
        }
        return result;
    }

    /** Terminates all connections and closes the WebSocket server. */
    dispose(): void {
        this._sessionBound.dispose();
        for (const entry of this._clients.values()) {
            entry.ws.terminate();
        }
        this._clients.clear();
        this._wss?.close();
    }

    private _handleConnection(ws: WebSocket, request: IncomingMessage, levelFilter: string | null, auth?: CliServerAuthContext): void {
        const id = `log-${this._nextClientId++}`;
        const entry: LogClientEntry = {
            id,
            ws,
            connectedAt: new Date(),
            remoteAddress: request.socket.remoteAddress ?? 'unknown',
            levelFilter,
        };

        this._clients.set(id, entry);
        this._sessionBound.bind(ws, auth, request);

        ws.send(JSON.stringify({ type: 'connected' }));
        logger.info('Log client connected (id=%s, level=%s)', id, levelFilter ?? 'all');

        const disconnected = () => {
            logger.info('Log client disconnected (id=%s)', id);
            this._sessionBound.unbind(ws);
            this._clients.delete(id);
        };
        ws.on('close', disconnected);
        ws.on('error', disconnected);
    }
}
