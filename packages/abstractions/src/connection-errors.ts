import type { CliResolvedConnection } from './connections';

/** Where a connection points: what a test message names. */
export interface ConnectionTarget {
    host: string;
    port: number;
    user?: string;
}

const DEFAULT_PORTS: Record<string, number> = { postgres: 5432, mysql: 3306, mssql: 1433, mongodb: 27017, redis: 6379, elasticsearch: 9200, rabbitmq: 5672 };

const text = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** The host, port and user of a resolved connection: its fields, else the URL of its connection string or `node`. Undefined for a file (sqlite). */
export function connectionTarget(connection: CliResolvedConnection): ConnectionTarget | undefined {
    const s = connection.settings;
    const user = text(s.username) || text(s.user) || undefined;
    const host = text(s.host);
    if (host) return { host: host.replace(/^\[|\]$/g, ''), port: Number(s.port) || DEFAULT_PORTS[connection.type] || 0, ...(user ? { user } : {}) };
    for (const candidate of [connection.connectionString, text(s.node), text(s.connectionString)]) {
        if (!candidate) continue;
        try {
            const url = new URL(candidate);
            if (!url.hostname) continue;
            const scheme = url.protocol === 'https:' ? 443 : url.protocol === 'http:' ? 80 : 0;
            const fromUrl = decodeURIComponent(url.username || '');
            const who = user ?? (fromUrl || undefined);
            return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || DEFAULT_PORTS[connection.type] || scheme, ...(who ? { user: who } : {}) };
        } catch {
            // not a URL: try the next
        }
    }
    return undefined;
}

const AUTH = /password authentication failed|access denied|login failed|authentication failed|authentication error|wrongpass|invalid password|invalid username-password|access_refused|unauthori[sz]ed|status code 401|\b401\b|auth.*required|noauth/i;

/** The code of an error, looking into an `AggregateError` (Node's error for a refused connection on `localhost` has an empty message and one error per address). */
function codeOf(err: unknown): string {
    const e = err as { code?: unknown; errors?: unknown[] } | null;
    if (e && typeof e.code === 'string' && e.code) return e.code;
    const inner = e?.errors?.find((x) => typeof (x as { code?: unknown })?.code === 'string') as { code: string } | undefined;
    return inner?.code ?? '';
}

/**
 * What a failed connection attempt says, in a sentence: "connection refused (localhost:5432)", "host not found (name)", "timed out after N s",
 * "authentication failed for user X". Never the text of a connection string or a password: only what the error's code and a few known driver
 * phrasings tell; any other message is kept (callers scrub it).
 */
export function describeConnectionError(err: unknown, target?: ConnectionTarget, timeoutSeconds?: number): string {
    const code = codeOf(err);
    const where = target ? `${target.host}${target.port ? `:${target.port}` : ''}` : '';
    const message = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
    if (code === 'ECONNREFUSED') return where ? `connection refused (${where})` : 'connection refused';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return target ? `host not found (${target.host})` : 'host not found';
    if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return where ? `host unreachable (${where})` : 'host unreachable';
    if (code === 'ECONNRESET' || code === 'EPIPE') return where ? `connection closed by the server (${where})` : 'connection closed by the server';
    if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timed? ?out|timeout/i.test(message)) return timeoutSeconds ? `timed out after ${timeoutSeconds} s` : 'timed out';
    if (AUTH.test(message)) return target?.user ? `authentication failed for user ${target.user}` : 'authentication failed';
    return message.trim() || 'the connection could not be opened';
}

/**
 * Tries a TCP connection to the connection's host and port and answers the readable reason when it fails (undefined: the host answers, or there is no
 * host to try). A tester calls it before opening the driver, whose own errors can be empty.
 */
export async function preflightConnection(connection: CliResolvedConnection, timeoutMs = 5000): Promise<string | undefined> {
    const target = connectionTarget(connection);
    if (!target || !target.port) return undefined;
    const net = await import('node:net');
    return new Promise((resolve) => {
        const socket = net.connect({ host: target.host, port: target.port });
        let done = false;
        const finish = (reason?: unknown, timedOut = false): void => {
            if (done) return;
            done = true;
            socket.destroy();
            resolve(reason === undefined ? undefined : describeConnectionError(timedOut ? Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) : reason, target, Math.max(1, Math.round(timeoutMs / 1000))));
        };
        socket.setTimeout(timeoutMs, () => finish(true, true));
        socket.once('connect', () => finish());
        socket.once('error', (err) => finish(err));
    });
}
