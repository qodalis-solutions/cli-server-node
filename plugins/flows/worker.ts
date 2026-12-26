import { randomUUID } from 'crypto';
import type { CliPluginLogger } from '@qodalis/cli-server-abstractions';
import { LEASE_MS, REAL_TIMER, type FlowEngine, type FlowTimer } from './engine';
import type { FlowsStore } from './store';

export const MAX_CLAIM_PER_TICK = 10;

export interface FlowWorkerOptions {
    store: FlowsStore;
    engine: FlowEngine;
    clock: () => Date;
    settings: { workerIntervalMs: number; maxParallelRuns: number };
    /** `maxConcurrentRuns` of a flow (from the compiled cache). */
    limits: (flowId: string) => number;
    logger?: CliPluginLogger;
    timer?: FlowTimer;
}

interface InFlight {
    runId: string;
    token: string;
    ctrl: AbortController;
    done: Promise<void>;
}

/**
 * Claims runs that are due and advances them (contract section 9, "The worker"): at most `maxParallelRuns` at a time, only
 * as many claims as there are free slots, one claim query per tick. A waiting run holds no slot and no timer.
 */
export class FlowWorker {
    private readonly timer: FlowTimer;
    /** The runs this worker advances, by `<claim token>:<run id>`: a run claimed again under another token never shadows the earlier flight. */
    private readonly inFlight = new Map<string, InFlight>();
    private interval: unknown;
    private wakeHandle: unknown;
    /** When the pending wake-up fires (ms): a later request never replaces a nearer one. */
    private wakeAtMs = Infinity;
    private started = false;
    private draining = false;
    private ticking = false;
    /** The last claim filled its batch: more runs are probably due, so the next claim does not wait for the poll. */
    private backlog = false;

    constructor(private readonly options: FlowWorkerOptions) {
        this.timer = options.timer ?? REAL_TIMER;
    }

    /** The worker's loop is on: this copy runs the flows (contract 29.1). */
    get isStarted(): boolean {
        return this.started && !this.draining;
    }

    get running(): number {
        return this.inFlight.size;
    }

    start(): void {
        if (this.started) return;
        this.started = true;
        this.draining = false;
        const loop = (): void => {
            this.interval = this.timer.set(() => {
                void this.tick().catch((err) => this.logError(err));
                if (this.started) loop();
            }, this.options.settings.workerIntervalMs);
        };
        loop();
    }

    /** Looks for work now (after `afterMs`): a run was queued, or a wait is due soon. Coalesced. */
    wake(afterMs = 0): void {
        if (!this.started || this.draining) return;
        const at = this.options.clock().getTime() + afterMs;
        if (this.wakeHandle !== undefined) {
            // A wake-up that is already pending and no later than this one stays; a nearer request replaces it
            if (this.wakeAtMs <= at) return;
            this.timer.clear(this.wakeHandle);
        }
        this.wakeAtMs = at;
        this.wakeHandle = this.timer.set(() => {
            this.wakeHandle = undefined;
            this.wakeAtMs = Infinity;
            void this.tick().catch((err) => this.logError(err));
        }, afterMs);
    }

    /** Claims what is due and starts advancing it; answers how many runs it claimed. Does not wait for them (see {@link settle}). */
    async tick(): Promise<number> {
        if (this.draining || this.ticking) return 0;
        const free = this.options.settings.maxParallelRuns - this.inFlight.size;
        if (free <= 0) return 0;
        this.ticking = true;
        try {
            const now = this.options.clock();
            const token = randomUUID();
            const wanted = Math.min(free, MAX_CLAIM_PER_TICK);
            const claimed = await this.options.store.claimRuns(now.toISOString(), wanted, { token, leaseUntil: new Date(now.getTime() + LEASE_MS).toISOString() }, this.options.limits);
            // A claim that completes after shutdown began starts nothing and gives back what it took
            if (this.draining) {
                for (const run of claimed) await this.options.store.releaseClaim(run.id, token).catch((err) => this.logError(err, run.id));
                return 0;
            }
            for (const run of claimed) this.launch(run, token);
            this.backlog = claimed.length >= wanted;
            // A full batch with slots still free: claim again at once instead of waiting for the poll
            if (this.backlog && free - claimed.length > 0) this.wake(0);
            return claimed.length;
        } finally {
            this.ticking = false;
        }
    }

    private launch(run: Parameters<FlowEngine['advance']>[0], token: string): void {
        const ctrl = new AbortController();
        const done = this.options.engine
            .advance(run, token, ctrl.signal)
            .catch((err) => this.logError(err, run.id))
            .finally(() => {
                this.inFlight.delete(`${token}:${run.id}`);
                // A slot is free and the last claim found more work than it could take: refill it without waiting for the poll
                if (this.backlog) this.wake(0);
            });
        this.inFlight.set(`${token}:${run.id}`, { runId: run.id, token, ctrl, done });
    }

    /** Resolves when the runs in flight have stopped (tests and shutdown). */
    async settle(): Promise<void> {
        while (this.inFlight.size) await Promise.all([...this.inFlight.values()].map((f) => f.done));
    }

    /** Shutdown: running steps get the abort signal, the claims are released, the loops are awaited; no timer is left. */
    async drain(): Promise<void> {
        this.draining = true;
        this.started = false;
        this.timer.clear(this.interval);
        if (this.wakeHandle !== undefined) this.timer.clear(this.wakeHandle);
        this.wakeHandle = undefined;
        this.wakeAtMs = Infinity;
        const flights = [...this.inFlight.values()];
        for (const flight of flights) flight.ctrl.abort();
        await Promise.all(flights.map((f) => f.done));
        // A claim still in progress finishes (and releases its runs) before drain returns
        while (this.ticking) await new Promise((r) => setTimeout(r, 1));
        for (const flight of flights) await this.options.store.releaseClaim(flight.runId, flight.token).catch((err) => this.logError(err, flight.runId));
    }

    private logError(err: unknown, runId?: string): void {
        this.options.logger?.error(`flows: ${runId ? `run ${runId}` : 'worker'}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
}
