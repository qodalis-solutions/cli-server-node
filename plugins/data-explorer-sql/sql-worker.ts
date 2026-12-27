/**
 * The worker thread of the SQLite data explorer provider (`sql-query-runner.ts` starts it). It takes one request
 * at a time, runs it with `sql-engine.ts` and answers by the request's id. An export waits for an acknowledgement
 * after every chunk, so rows are never produced faster than the server hands them on.
 */
import { parentPort } from 'worker_threads';
import { handleRequest, EngineRequest } from './sql-engine';

type ToWorker = { type: 'request'; id: number; request: EngineRequest } | { type: 'ack'; id: number };

const port = parentPort;
if (!port) throw new Error('sql-worker must run in a worker thread');

const acks = new Map<number, () => void>();

port.on('message', (message: ToWorker) => {
    if (message.type === 'ack') {
        acks.get(message.id)?.();
        acks.delete(message.id);
        return;
    }
    const { id, request } = message;
    handleRequest(request, {
        emit: (columns, rows) =>
            new Promise<void>((resolve) => {
                acks.set(id, resolve);
                port.postMessage({ type: 'chunk', id, columns, rows });
            }),
        cancelled: () => false,
    }).then(
        (value) => port.postMessage({ type: 'result', id, value }),
        (error: unknown) => {
            const failure = error as { message?: string; code?: string; results?: unknown };
            port.postMessage({
                type: 'error',
                id,
                message: failure?.message ?? String(error),
                ...(typeof failure?.code === 'string' ? { code: failure.code } : {}),
                ...(Array.isArray(failure?.results) ? { results: failure.results } : {}),
            });
        },
    );
});

port.postMessage({ type: 'ready' });
