/**
 * Runs the SQLite provider's requests off the server's event loop, in one worker thread (`sql-worker.ts`).
 *
 * - One worker per runner, started when the first request needs it and reused after. Requests wait in a queue
 *   and go to the worker one at a time, in order; the worker answers by id.
 * - better-sqlite3 runs a statement as one synchronous native call that nothing can interrupt. When the caller's
 *   signal aborts a request that the worker is already running, the only way to free the worker is to terminate
 *   its thread: the runner rejects the request at once, terminates the worker and starts a fresh one for the next
 *   request. A request still waiting in the queue is simply dropped.
 * - The worker file is found next to this file: `sql-worker.js` when compiled, `sql-worker.ts` when the process
 *   runs the TypeScript sources (vitest, tsx), which the thread loads through `tsx`. When a worker cannot be
 *   started at all, the runner runs the requests in the server's own thread with the same engine and the same
 *   answers, silently (they then block the event loop while a statement runs).
 */
import { join } from 'path';
import { Worker } from 'worker_threads';
import { EngineRequest, handleRequest } from './sql-engine';

type ChunkHandler = (columns: string[], rows: unknown[][]) => Promise<void>;

interface Job {
    id: number;
    request: EngineRequest;
    signal?: AbortSignal;
    onChunk?: ChunkHandler;
    resolve(value: unknown): void;
    reject(error: unknown): void;
    onAbort?: () => void;
    settled: boolean;
}

type FromWorker =
    | { type: 'ready' }
    | { type: 'result'; id: number; value: unknown }
    | { type: 'error'; id: number; message: string; code?: string; results?: unknown }
    | { type: 'chunk'; id: number; columns: string[]; rows: unknown[][] };

/** The error a request rejects with when its signal aborted. */
function abortError(signal: AbortSignal): unknown {
    return signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

/** A Buffer that went through the thread boundary is a plain Uint8Array: turn it back, as the server expects. */
function restoreBuffers(value: unknown): unknown {
    if (value instanceof Uint8Array) return Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const item = value[i];
            if (item instanceof Uint8Array || Array.isArray(item)) value[i] = restoreBuffers(item);
        }
    }
    return value;
}

/** Runs engine requests in a worker thread, with the in-process fallback. */
export class SqlQueryRunner {
    private worker: Worker | undefined;
    private current: Job | undefined;
    private readonly queue: Job[] = [];
    private nextId = 1;
    private inProcess = false;
    private workerSeen = false;

    /**
     * Runs a request.
     * @param request - What to run.
     * @param signal - Aborts the wait; a request the worker is running costs the worker its life.
     * @param onChunk - Receives the chunks of an export; the worker continues when it resolves.
     */
    run<T>(request: EngineRequest, signal?: AbortSignal, onChunk?: ChunkHandler): Promise<T> {
        if (signal?.aborted) return Promise.reject(abortError(signal));
        if (this.inProcess) return this.runHere(request, signal, onChunk) as Promise<T>;
        return new Promise<T>((resolve, reject) => {
            const job: Job = { id: this.nextId++, request, signal, onChunk, resolve: resolve as (v: unknown) => void, reject, settled: false };
            if (signal) {
                job.onAbort = () => this.abort(job, abortError(signal));
                signal.addEventListener('abort', job.onAbort, { once: true });
            }
            this.queue.push(job);
            this.pump();
        });
    }

    /** Ends the worker; requests still waiting or running are rejected. The runner starts a new worker for a later request. */
    dispose(): void {
        const error = new Error('The SQL query runner was closed');
        for (const job of [...this.queue]) this.settle(job, undefined, error);
        this.queue.length = 0;
        if (this.current) this.settle(this.current, undefined, error);
        this.current = undefined;
        this.stopWorker();
    }

    /** True while a worker thread exists (for tests). */
    get hasWorker(): boolean {
        return this.worker !== undefined;
    }

    private pump(): void {
        if (this.current || this.queue.length === 0) return;
        const job = this.queue.shift()!;
        if (job.settled) return this.pump();
        if (!this.ensureWorker()) {
            this.inProcess = true;
            void this.runHere(job.request, job.signal, job.onChunk).then(
                (value) => this.settle(job, value),
                (error) => this.settle(job, undefined, error),
            );
            return this.pump();
        }
        this.current = job;
        this.worker!.postMessage({ type: 'request', id: job.id, request: job.request });
    }

    private ensureWorker(): boolean {
        if (this.worker) return true;
        try {
            const worker = this.createWorker();
            this.workerSeen = false;
            worker.unref();
            worker.on('message', (message: FromWorker) => this.onMessage(worker, message));
            worker.on('error', (error: unknown) =>
                this.onFailure(worker, error instanceof Error ? error : new Error(String(error))),
            );
            worker.on('exit', () => this.onFailure(worker, new Error('The SQL worker stopped')));
            this.worker = worker;
            return true;
        } catch {
            return false;
        }
    }

    private createWorker(): Worker {
        if (__filename.endsWith('.ts')) {
            // Running the sources: the thread loads TypeScript through tsx (found from here, not from the working directory)
            const loader = require.resolve('tsx/cjs');
            const file = join(__dirname, 'sql-worker.ts');
            return new Worker(`require(${JSON.stringify(loader)}); require(${JSON.stringify(file)});`, { eval: true });
        }
        return new Worker(join(__dirname, 'sql-worker.js'));
    }

    private onMessage(worker: Worker, message: FromWorker): void {
        if (worker !== this.worker) return;
        this.workerSeen = true;
        if (message.type === 'ready') return;
        const job = this.current;
        if (!job || job.id !== message.id) return;
        if (message.type === 'chunk') {
            const handler = job.onChunk;
            const rows = restoreBuffers(message.rows) as unknown[][];
            Promise.resolve(handler ? handler(message.columns, rows) : undefined).then(
                () => this.worker === worker && this.current === job && worker.postMessage({ type: 'ack', id: job.id }),
                (error) => this.abort(job, error),
            );
        } else if (message.type === 'result') {
            this.current = undefined;
            this.settle(job, restoreResult(message.value));
            this.pump();
        } else {
            this.current = undefined;
            const error = Object.assign(new Error(message.message), {
                ...(message.code ? { code: message.code } : {}),
                ...(Array.isArray(message.results) ? { results: restoreResult(message.results) } : {}),
            });
            this.settle(job, undefined, error);
            this.pump();
        }
    }

    /** The worker died or could not start. */
    private onFailure(worker: Worker, error: Error): void {
        if (worker !== this.worker) return;
        this.worker = undefined;
        const job = this.current;
        this.current = undefined;
        if (job && !this.workerSeen) {
            // It never came up (the worker file or its loader is missing): serve everything in this thread from now on
            this.inProcess = true;
            void this.runHere(job.request, job.signal, job.onChunk).then(
                (value) => this.settle(job, value),
                (failure) => this.settle(job, undefined, failure),
            );
        } else if (job) {
            this.settle(job, undefined, error);
        }
        this.pump();
    }

    /** Rejects a job now; if the worker was running it, ends the worker so the next request starts clean. */
    private abort(job: Job, error: unknown): void {
        if (job.settled) return;
        const index = this.queue.indexOf(job);
        if (index >= 0) this.queue.splice(index, 1);
        const running = this.current === job;
        this.settle(job, undefined, error);
        if (running) {
            this.current = undefined;
            this.stopWorker();
            this.pump();
        }
    }

    private stopWorker(): void {
        const worker = this.worker;
        this.worker = undefined;
        if (worker) void worker.terminate().catch(() => undefined);
    }

    private settle(job: Job, value?: unknown, error?: unknown): void {
        if (job.settled) return;
        job.settled = true;
        if (job.onAbort) job.signal?.removeEventListener('abort', job.onAbort);
        if (error !== undefined) job.reject(error);
        else job.resolve(value);
    }

    /** The fallback: the engine in this thread. It cannot be interrupted, but it stops reading an export when the signal aborts. */
    private runHere(request: EngineRequest, signal: AbortSignal | undefined, onChunk?: ChunkHandler): Promise<unknown> {
        return handleRequest(request, {
            emit: async (columns, rows) => {
                if (signal?.aborted) throw abortError(signal);
                await onChunk?.(columns, rows);
            },
            cancelled: () => signal?.aborted === true,
        }).then((value) => {
            if (signal?.aborted) throw abortError(signal);
            return value;
        });
    }
}

/** Restores the Buffers inside a result set (or a list of them). */
function restoreResult(value: unknown): unknown {
    if (Array.isArray(value)) {
        for (const item of value) restoreResult(item);
    } else if (value && typeof value === 'object' && Array.isArray((value as { rows?: unknown }).rows)) {
        restoreBuffers((value as { rows: unknown[] }).rows);
    }
    return value;
}
