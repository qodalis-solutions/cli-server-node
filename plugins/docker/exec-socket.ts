import type { IncomingMessage } from 'http';
import { StringDecoder } from 'string_decoder';
import type { WebSocket } from 'ws';
import { hasCliPermission, splitShellWords, type CliPluginSocket } from '@qodalis/cli-server-abstractions';
import { CROSS_SITE_TEXT, DockerPermissions, isCrossSite } from './controller';
import type { DockerService } from './service';

export const EXEC_SOCKET_PATH = '/ws/v1/qcli/docker/exec';

type Prepared = Awaited<ReturnType<DockerService['prepareExecSession']>>;

const dimension = (value: string | null, fallback: number): number => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : fallback;
};

/**
 * The exec WebSocket (`/ws/v1/qcli/docker/exec?host=&container=&cmd=&user=&cols=&rows=&ticket=`, also
 * `/ws/qcli/docker/exec`): an interactive session with a TTY. The messages are those of `/ws/v1/qcli/shell`:
 * the client sends `{ type: 'stdin', data }` and `{ type: 'resize', cols, rows }`; the server `{ type: 'ready', shell, os }`,
 * `{ type: 'stdout', data }`, `{ type: 'exit', code }` and `{ type: 'error', message }`. A browser cannot read the status of
 * a refused upgrade, so once the caller is signed in and has `docker:exec` (the server closes the socket with 4401 / 4403
 * otherwise, as the shell socket does) every refusal (an unknown host or container, a hidden or protected container,
 * read-only mode, a container that is not running, an unreachable engine) is one `{ type: 'error', message }` with the
 * REST error's text, then a normal close (1000). Closing the socket ends the session.
 */
export function createExecSocket(service: DockerService): CliPluginSocket {
    return {
        path: EXEC_SOCKET_PATH,
        permission: DockerPermissions.Exec,
        async handle(socket, request, auth) {
            const ws = socket as WebSocket;
            const url = new URL((request as IncomingMessage).url ?? '', 'http://localhost');
            const send = (message: Record<string, unknown>) => {
                if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
            };
            // A browser cannot read the status of a refused upgrade: a refusal is one error message, then a normal close
            const refuse = (text: string) => {
                send({ type: 'error', message: text });
                ws.close(1000, 'error');
            };
            // The close handler comes first: a client that leaves while the session starts must not leave the exec attached
            let closed = false;
            let exec: Awaited<ReturnType<DockerService['startExecSession']>> | undefined;
            ws.on('close', () => {
                closed = true;
                exec?.socket.destroy();
            });
            ws.on('error', () => exec?.socket.destroy());
            const caller = { name: (auth as { userName?: string } | undefined)?.userName, signedIn: !!auth };
            // A principal needs docker:exec whatever the server's protection (the socket hook checks it too)
            if (auth && !hasCliPermission((auth as { permissions?: string[] }).permissions, DockerPermissions.Exec)) {
                ws.close(4403, 'forbidden');
                return;
            }
            // Without a signed-in caller (allowUnprotected) a page of another site must not drive the socket
            if (!auth && isCrossSite((request as IncomingMessage).headers.origin, (request as IncomingMessage).headers.host)) {
                ws.close(4403, CROSS_SITE_TEXT);
                return;
            }
            try {
                service.assertCaller(caller);
            } catch {
                ws.close(4401, 'login required');
                return;
            }
            const container = url.searchParams.get('container');
            if (!container) return refuse('container is required');
            let session: Prepared;
            try {
                const cmd = url.searchParams.get('cmd');
                session = await service.prepareExecSession(
                    url.searchParams.get('host') ?? undefined,
                    container,
                    { command: cmd ? splitShellWords(cmd) : undefined, user: url.searchParams.get('user') ?? undefined },
                    caller,
                );
            } catch (err) {
                return refuse(err instanceof Error ? err.message : String(err));
            }
            if (closed) return;
            let started: Awaited<ReturnType<DockerService['startExecSession']>>;
            try {
                started = await service.startExecSession(session, { cols: dimension(url.searchParams.get('cols'), 80), rows: dimension(url.searchParams.get('rows'), 24) }, caller);
            } catch (err) {
                return refuse(err instanceof Error ? err.message : String(err));
            }
            exec = started;
            if (closed) {
                started.socket.destroy();
                return;
            }
            const decoder = new StringDecoder('utf8');
            const out = (data: Buffer) => {
                const text = decoder.write(data);
                if (text) send({ type: 'stdout', data: text });
            };
            // a short label for the terminal: `sh` for the default shell, else the first word of the command
            send({ type: 'ready', shell: url.searchParams.get('cmd') ? session.command[0] : 'sh', os: 'linux' });
            if (started.head?.length) out(started.head);
            let ended = false;
            const finish = (code: number | Promise<number>) => {
                if (ended) return;
                ended = true;
                void Promise.resolve(code).then((value) => {
                    send({ type: 'exit', code: value });
                    ws.close(1000, 'exit');
                });
            };
            started.socket.on('data', out);
            // The exit message carries the exec's real exit code (read once the engine reports it finished)
            started.socket.on('end', () => finish(closed ? 0 : started.exitCode()));
            started.socket.on('close', () => finish(closed ? 0 : started.exitCode()));
            started.socket.on('error', () => finish(1));
            ws.on('message', (raw) => {
                let msg: { type?: string; data?: unknown; cols?: unknown; rows?: unknown };
                try {
                    msg = JSON.parse(raw.toString());
                } catch {
                    return;
                }
                if (msg.type === 'stdin' && typeof msg.data === 'string') {
                    started.socket.write(msg.data);
                } else if (msg.type === 'resize') {
                    void started.resize(dimension(String(msg.cols), 80), dimension(String(msg.rows), 24));
                }
            });
        },
    };
}
