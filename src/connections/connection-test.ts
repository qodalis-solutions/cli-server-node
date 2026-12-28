import * as net from 'node:net';
import { describeConnectionError, redactSecretValues, scrubSecrets, type CliConnectionTestResult, type CliConnectionTypeDescriptor, type CliResolvedConnection } from '@qodalis/cli-server-abstractions';

/** The message with every credential gone: the connection's own secret values (as typed and percent-encoded), then what `scrubSecrets` finds. */
export function scrubMessage(message: string, secretValues: string[]): string {
    let text = String(message ?? '');
    for (const value of [...secretValues].filter(Boolean).sort((a, b) => b.length - a.length)) {
        for (const form of new Set([value, encodeURIComponent(value)])) text = text.split(form).join('***');
    }
    return redactSecretValues(scrubSecrets(text));
}

const text = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** The host and port a connection points at: its `host` and `port`, else the URL in its connection string or `node`. */
function address(connection: CliResolvedConnection, descriptor?: CliConnectionTypeDescriptor): { host: string; port: number } | undefined {
    const s = connection.settings;
    const host = text(s.host);
    if (host) return { host: host.replace(/^\[|\]$/g, ''), port: Number(s.port) || descriptor?.defaultPort || 0 };
    for (const candidate of [connection.connectionString, text(s.node), text(s.connectionString)]) {
        if (!candidate) continue;
        try {
            const url = new URL(candidate);
            if (!url.hostname) continue;
            const scheme = url.protocol === 'https:' ? 443 : url.protocol === 'http:' ? 80 : 0;
            return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || descriptor?.defaultPort || scheme };
        } catch {
            // not a URL: try the next
        }
    }
    return undefined;
}

/**
 * What the core does for a type no installed plugin can test: opens a TCP connection to the host and port and closes it. Sign-in is not checked,
 * which the result says (`level: 'reachable'`). A `sqlite` file is not opened either.
 */
export function testReachable(connection: CliResolvedConnection, descriptor: CliConnectionTypeDescriptor | undefined, timeoutMs: number): Promise<Omit<CliConnectionTestResult, 'latencyMs'>> {
    const note = 'The host answers; sign-in was not checked: no installed plugin can test this type';
    if (connection.type === 'sqlite') {
        return Promise.resolve({ ok: true, level: 'reachable', message: 'The file path is set; the file was not opened: no installed plugin can test this type' });
    }
    const target = address(connection, descriptor);
    if (!target || !target.port) return Promise.resolve({ ok: false, message: 'No host and port to try, and no installed plugin can test this type' });
    return new Promise((resolve) => {
        const socket = net.connect({ host: target.host, port: target.port });
        let done = false;
        const finish = (result: Omit<CliConnectionTestResult, 'latencyMs'>): void => {
            if (done) return;
            done = true;
            socket.destroy();
            resolve(result);
        };
        socket.setTimeout(timeoutMs, () => finish({ ok: false, message: `timed out after ${Math.max(1, Math.round(timeoutMs / 1000))} s (${target.host}:${target.port})` }));
        socket.once('connect', () => finish({ ok: true, level: 'reachable', message: note }));
        socket.once('error', (err) => finish({ ok: false, message: describeConnectionError(err, target, Math.max(1, Math.round(timeoutMs / 1000))) }));
    });
}
