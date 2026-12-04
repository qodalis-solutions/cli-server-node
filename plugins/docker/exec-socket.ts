import type { IncomingMessage } from 'http';
import { StringDecoder } from 'string_decoder';
import type { WebSocket } from 'ws';
import { splitShellWords, type CliPluginSocket } from '@qodalis/cli-server-abstractions';
import { DockerError } from './engine';
import { DockerPermissions } from './controller';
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
 * `{ type: 'stdout', data }`, `{ type: 'exit', code }` and `{ type: 'error', message }`. Hidden and protected containers
 * and read-only mode refuse the upgrade with the HTTP status of the matching REST error; closing the socket ends the
 * session. Needs `docker:exec` on a protected server.
 */
export function createExecSocket(service: DockerService): CliPluginSocket {
    // The exec created while the upgrade was checked, for the handler (by request)
    const prepared = new WeakMap<object, Prepared>();
    return {
        path: EXEC_SOCKET_PATH,
        permission: DockerPermissions.Exec,
        async check(request, url) {
            const container = url.searchParams.get('container');
            if (!container) return { status: 400, message: 'container is required' };
            const cmd = url.searchParams.get('cmd');
            try {
                const command = cmd ? splitShellWords(cmd) : undefined;
                const session = await service.prepareExecSession(url.searchParams.get('host') ?? undefined, container, {
                    command,
                    user: url.searchParams.get('user') ?? undefined,
                });
                prepared.set(request as IncomingMessage, session);
                return undefined;
            } catch (err) {
                if (err instanceof DockerError) return { status: err.status, message: err.message };
                return { status: 502, message: err instanceof Error ? err.message : String(err) };
            }
        },
        async handle(socket, request, auth) {
            const ws = socket as WebSocket;
            const session = prepared.get(request as IncomingMessage);
            prepared.delete(request as IncomingMessage);
            if (!session) {
                ws.close(1011, 'no session');
                return;
            }
            const url = new URL((request as IncomingMessage).url ?? '', 'http://localhost');
            const caller = { name: (auth as { userName?: string } | undefined)?.userName };
            const send = (message: Record<string, unknown>) => {
                if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
            };
            let exec: Awaited<ReturnType<DockerService['startExecSession']>>;
            try {
                exec = await service.startExecSession(session, { cols: dimension(url.searchParams.get('cols'), 80), rows: dimension(url.searchParams.get('rows'), 24) }, caller);
            } catch (err) {
                send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
                ws.close(1011, 'exec failed');
                return;
            }
            const decoder = new StringDecoder('utf8');
            const out = (data: Buffer) => {
                const text = decoder.write(data);
                if (text) send({ type: 'stdout', data: text });
            };
            send({ type: 'ready', shell: session.command.join(' '), os: 'linux' });
            if (exec.head?.length) out(exec.head);
            let ended = false;
            const finish = (code: number) => {
                if (ended) return;
                ended = true;
                send({ type: 'exit', code });
                ws.close(1000, 'exit');
            };
            exec.socket.on('data', out);
            exec.socket.on('end', () => finish(0));
            exec.socket.on('close', () => finish(0));
            exec.socket.on('error', () => finish(1));
            ws.on('message', (raw) => {
                let msg: { type?: string; data?: unknown; cols?: unknown; rows?: unknown };
                try {
                    msg = JSON.parse(raw.toString());
                } catch {
                    return;
                }
                if (msg.type === 'stdin' && typeof msg.data === 'string') {
                    exec.socket.write(msg.data);
                } else if (msg.type === 'resize') {
                    void exec.resize(dimension(String(msg.cols), 80), dimension(String(msg.rows), 24));
                }
            });
            ws.on('close', () => {
                ended = true;
                exec.socket.destroy();
            });
            ws.on('error', () => exec.socket.destroy());
        },
    };
}
