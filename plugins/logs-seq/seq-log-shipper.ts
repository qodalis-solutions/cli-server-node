import type { ResolvedSeqLogsOptions } from './options';

const MAX_RETRY_DELAY_MS = 60_000;
const DRAIN_TIMEOUT_MS = 5000;
const ERROR_REPORT_INTERVAL_MS = 60_000;

/** What happened to a batch: sent, to be sent again, or given up on. */
type SendResult = 'sent' | 'retry' | 'dropped' | 'aborted';

/** The options the shipper reads and the places it can be tested through. */
export interface SeqLogShipperOptions
    extends Pick<ResolvedSeqLogsOptions, 'serverUrl' | 'apiKey' | 'queueLimit' | 'batchSize' | 'flushIntervalMs' | 'requestTimeoutMs' | 'fetch'> {
    /** Where problems go (default: the process's original standard error, captured now, so it never passes through a wrapped console). */
    errors?: (line: string) => void;
}

/**
 * Sends log events to Seq's `/ingest/clef` in batches from a background loop. Logging never waits for Seq and never throws:
 * while Seq is slow or down, events wait in a bounded queue (the oldest are dropped beyond `queueLimit`) and the batch is retried with
 * a growing delay. Problems go to standard error, at most once a minute, never through the console (which would feed them back here).
 * Its timers never keep the process alive.
 */
export class SeqLogShipper {
    private readonly queue: string[] = [];
    /** The batch being sent or waiting for its retry: taken off the queue, so a full queue drops the oldest of what waits behind it. */
    private batch: string[] = [];
    private readonly errors: (line: string) => void;
    private readonly stopping = new AbortController();
    private timer?: NodeJS.Timeout;
    private pump?: Promise<void>;
    private wakeRetry?: () => void;
    private lastErrorReport = 0;
    private failures = 0;
    private stopped?: Promise<void>;

    constructor(private readonly options: SeqLogShipperOptions) {
        const write = process.stderr.write.bind(process.stderr);
        this.errors = options.errors ?? ((line) => void write(`${line}\n`));
    }

    /** Queues one CLEF event (a JSON object on one line). Never throws. */
    enqueue(event: string): void {
        if (this.stopped) return;
        this.queue.push(event);
        if (this.queue.length > this.options.queueLimit) this.queue.shift();
        this.schedule();
    }

    /** How many events wait (queued or being sent). */
    get pending(): number {
        return this.queue.length + this.batch.length;
    }

    /** Stops the loop and sends what is queued, waiting at most 5 seconds. Calling it again returns the same promise. */
    stop(): Promise<void> {
        this.stopped ??= this.drain();
        return this.stopped;
    }

    private schedule(): void {
        if (this.pump || this.timer || this.stopped) return;
        // Give a burst a moment to arrive, so it goes in one request
        const wait = this.queue.length >= this.options.batchSize ? 0 : this.options.flushIntervalMs;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.pump = this.run().finally(() => {
                this.pump = undefined;
                if (this.queue.length > 0 || this.batch.length > 0) this.schedule();
            });
        }, wait);
        this.timer.unref();
    }

    private async run(): Promise<void> {
        while ((this.batch.length > 0 || this.queue.length > 0) && !this.stopping.signal.aborted) {
            if (this.batch.length === 0) this.batch = this.queue.splice(0, this.options.batchSize);
            const result = await this.send(this.batch, this.stopping.signal);
            if (result === 'aborted') return;
            if (result === 'retry') {
                this.failures++;
                await this.sleep(Math.min(2 ** this.failures * 1000, MAX_RETRY_DELAY_MS));
                continue;
            }
            this.failures = 0;
            this.batch = [];
        }
    }

    /** Waits `ms` (or until the shipper stops). The timer does not keep the process alive. */
    private sleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            timer.unref();
            this.wakeRetry = () => {
                clearTimeout(timer);
                resolve();
            };
        });
    }

    private async drain(): Promise<void> {
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        this.stopping.abort();
        this.wakeRetry?.();
        await this.pump;
        // What is left (the batch that was cut short, then the queue), once, within the drain timeout
        const rest = [...this.batch, ...this.queue.splice(0)];
        this.batch = [];
        if (rest.length === 0) return;
        const deadline = AbortSignal.timeout(DRAIN_TIMEOUT_MS);
        for (let i = 0; i < rest.length; i += this.options.batchSize) {
            const result = await this.send(rest.slice(i, i + this.options.batchSize), deadline);
            if (result === 'aborted' || result === 'retry') return;
        }
    }

    private async send(batch: string[], cancel: AbortSignal): Promise<SendResult> {
        try {
            const headers: Record<string, string> = { 'Content-Type': 'application/vnd.serilog.clef' };
            if (this.options.apiKey) headers['X-Seq-ApiKey'] = this.options.apiKey;
            const response = await this.options.fetch(`${this.options.serverUrl}/ingest/clef`, {
                method: 'POST',
                headers,
                body: batch.join('\n'),
                signal: AbortSignal.any([cancel, AbortSignal.timeout(this.options.requestTimeoutMs)]),
            });
            // Nothing in the answer is needed; letting go of the body frees the connection
            await response.body?.cancel().catch(() => undefined);
            if (response.ok) return 'sent';
            // Seq rejects a malformed batch with 400: retrying it would block every later event
            const rejected = response.status === 400;
            this.report(`Seq answered ${response.status} ${response.statusText}${rejected ? `; ${batch.length} events dropped` : '; retrying'}`);
            return rejected ? 'dropped' : 'retry';
        } catch (err) {
            if (cancel.aborted) return 'aborted';
            this.report(`${describe(err)}; retrying`);
            return 'retry';
        }
    }

    private report(message: string): void {
        const now = Date.now();
        if (now - this.lastErrorReport < ERROR_REPORT_INTERVAL_MS) return;
        this.lastErrorReport = now;
        try {
            this.errors(`[qodalis] Could not send logs to Seq at ${this.options.serverUrl}: ${message}`);
        } catch {
            // Standard error closed at shutdown
        }
    }
}

/** The reason a request failed: the network error under `fetch failed`, a timeout in words. */
export function describe(err: unknown): string {
    if (err instanceof Error) {
        if (err.name === 'TimeoutError') return 'Seq did not answer in time';
        const cause = (err as { cause?: unknown }).cause;
        if (cause instanceof Error && cause.message) return cause.message;
        return err.message;
    }
    return String(err);
}
