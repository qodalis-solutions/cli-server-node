import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import {
    QdServerAuthContext,
    QdServerAuthError,
    HOST_TOKENS_CANNOT_USE_QD_ROUTES,
    IQdServerAuth,
    isOriginAllowed,
    isSameOrigin,
    authHasPermission,
} from './qd-server-auth';
import { hasServerAccess } from './server-access';
import type { HostPolicy } from './allowed-hosts';
import { createLogger } from '../utils/logger';

const logger = createLogger('WsUpgradeAuth');

/** Prefix of the users plugin's API tokens, the only bearers {@link hostTokenRefusal} looks at. */
const API_TOKEN_PREFIX = 'qd_pat_';

/**
 * Sockets authenticate with tickets, never with a bearer. When an upgrade carries an
 * API token (`Authorization: Bearer qd_pat_…`) that the auth provider identifies
 * as a host token ({@link IQdServerAuth.isHostTokenBearer}: a token-store lookup
 * only, no host adapter, no `lastUsedAt` write), returns
 * `forbidden: host tokens cannot use CLI routes` so the socket is refused with a 403
 * instead of a 401. Grants nothing: any other outcome returns undefined. The scheme
 * is matched exactly (`Bearer `, case-sensitive), as the users plugin's authenticator
 * reads it: a `bearer …` header is no credential there, so it is not a host token here.
 */
export async function hostTokenRefusal(auth: IQdServerAuth, request: Pick<IncomingMessage, 'headers'>): Promise<string | undefined> {
    const header = request.headers.authorization;
    if (!auth.isHostTokenBearer || typeof header !== 'string' || !header.startsWith(`Bearer ${API_TOKEN_PREFIX}`)) return undefined;
    try {
        return (await auth.isHostTokenBearer(header.slice('Bearer '.length).trim())) ? HOST_TOKENS_CANNOT_USE_QD_ROUTES : undefined;
    } catch (err) {
        logger.warn('host token check failed: %s', (err as Error)?.message ?? err);
        return undefined;
    }
}

export interface WsUpgradeAuthOptions {
    auth?: IQdServerAuth;
    allowedOrigins?: string[];
    /** Honour `X-Forwarded-Proto`/`X-Forwarded-Host` when deciding whether the Origin is the server's own. */
    trustProxy?: boolean | number;
    /** The hosts a server without sign-in answers (contract 21.2): an upgrade to another name is refused (403). */
    hostPolicy?: HostPolicy;
    /** Permission required on top of authentication (protected mode only). */
    permission?: string;
    /** With an auth provider the upgrade needs a ticket whether or not the provider protects the HTTP routes (events sockets). */
    requireTicket?: boolean;
}

export type WsUpgradeAuthResult =
    | { ok: true; ctx?: QdServerAuthContext }
    | { ok: false; status: 401 | 403 | 404 };

/**
 * Authorizes a WebSocket upgrade:
 * - a present `Origin` header must be allowed (`allowedOrigins`) or be the server's own
 *   origin (same-origin, e.g. the bundled Console) (403), also without sign-in;
 * - with a protecting auth provider, a valid single-use `?ticket=` is required
 *   (401) and the optional permission is checked (403);
 * - otherwise a ticket, when present, only attaches an identity.
 */
export async function authorizeWsUpgrade(
    request: IncomingMessage,
    url: URL,
    options: WsUpgradeAuthOptions,
): Promise<WsUpgradeAuthResult> {
    // a host that answers only a site (isolateHost) has no sockets: first of all
    if (options.hostPolicy && !(await options.hostPolicy.allowsUpgrade(request))) return { ok: false, status: 404 };
    if (options.hostPolicy && !options.hostPolicy.allowsRequest(request, options.trustProxy ?? false)) return { ok: false, status: 403 };
    const origin = request.headers.origin;
    // An upgrade that names an origin must come from the server's own or a listed one, with or without sign-in (a client without the header is not a browser)
    if (origin !== undefined) {
        if (!isOriginAllowed(origin, options.allowedOrigins) && !isSameOrigin(origin, request, options.trustProxy ?? false, options.hostPolicy)) {
            return { ok: false, status: 403 };
        }
    }

    const auth = options.auth;
    if (!auth) {
        return { ok: true };
    }
    const ticket = url.searchParams.get('ticket');
    let hostToken = false;
    const ctx = ticket
        ? await auth.consumeTicket(ticket).catch((err: QdServerAuthError) => {
              hostToken = err?.hostToken === true;
              return undefined;
          })
        : undefined;

    // Sockets take tickets only; a host token presented as a bearer is refused (403), on an
    // unprotected server too
    if (hostToken || (await hostTokenRefusal(auth, request))) {
        return { ok: false, status: 403 };
    }
    if (!auth.protectServer && !(options.requireTicket && !ctx)) {
        return { ok: true, ctx };
    }
    if (!ctx) {
        return { ok: false, status: 401 };
    }
    if (!hasServerAccess(auth, ctx)) {
        return { ok: false, status: 403 };
    }
    if (options.permission && !authHasPermission(auth, ctx, options.permission)) {
        return { ok: false, status: 403 };
    }
    return { ok: true, ctx };
}

/** Rejects an upgrade with a bare HTTP status response. */
export function rejectUpgrade(socket: Duplex, status: number): void {
    const texts: Record<number, string> = {
        400: 'Bad Request',
        401: 'Unauthorized',
        403: 'Forbidden',
        404: 'Not Found',
        429: 'Too Many Requests',
        409: 'Conflict',
        502: 'Bad Gateway',
    };
    const text = texts[status] ?? 'Error';
    try {
        socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
        // ignore
    }
    socket.destroy();
}
