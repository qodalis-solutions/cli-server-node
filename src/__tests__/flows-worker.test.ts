/** The flows worker: wake-ups and the runs it holds (contract section 22.5). */
import { describe, expect, it } from 'vitest';
import { FlowWorker } from '../../plugins/flows/worker';
import type { FlowTimer } from '../../plugins/flows/engine';

function fakeTimer() {
    let next = 1;
    let now = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    const timer: FlowTimer = {
        set: (fn, ms) => {
            const id = next++;
            timers.set(id, { at: now + ms, fn });
            return id;
        },
        clear: (handle) => void timers.delete(handle as number),
    };
    return { timer, pending: () => [...timers.values()].map((t) => t.at).sort((a, b) => a - b), now: () => new Date(now) };
}

const run = (id: string) => ({ id, flowId: 'f', flowName: 'f', flowVersion: 1, status: 'running' }) as never;

describe('worker', () => {
    it('a later wake-up never replaces a nearer one; a nearer one replaces a later one', () => {
        const t = fakeTimer();
        const worker = new FlowWorker({ store: {} as never, engine: {} as never, clock: t.now, settings: { workerIntervalMs: 1_000_000, maxParallelRuns: 1 }, limits: () => 1, timer: t.timer });
        worker.start();
        const base = t.pending().length;
        worker.wake(5000);
        worker.wake(20_000);
        expect(t.pending().slice(0, base + 1)).toContain(5000);
        expect(t.pending().filter((at) => at === 20_000)).toHaveLength(0);
        worker.wake(100);
        expect(t.pending()).toContain(100);
        expect(t.pending()).not.toContain(5000);
    });

    it('a run claimed again under another token is held next to its earlier flight, not in its place', async () => {
        const t = fakeTimer();
        let calls = 0;
        const never = new Promise<void>(() => undefined);
        const store = { claimRuns: async () => (calls++ < 2 ? [run('r1')] : []) } as never;
        const engine = { advance: () => never } as never;
        const worker = new FlowWorker({ store, engine, clock: t.now, settings: { workerIntervalMs: 1_000_000, maxParallelRuns: 5 }, limits: () => 1, timer: t.timer });
        worker.start();
        await worker.tick();
        await worker.tick();
        expect(worker.running).toBe(2);
    });

    it('a claim that completes during shutdown starts nothing and releases what it claimed', async () => {
        const t = fakeTimer();
        let finish!: (runs: never[]) => void;
        const released: string[] = [];
        const started: string[] = [];
        const store = { claimRuns: () => new Promise((r) => (finish = r as never)), releaseClaim: async (id: string) => void released.push(id) } as never;
        const engine = { advance: async (r: { id: string }) => void started.push(r.id) } as never;
        const worker = new FlowWorker({ store, engine, clock: t.now, settings: { workerIntervalMs: 1_000_000, maxParallelRuns: 5 }, limits: () => 1, timer: t.timer });
        worker.start();
        const ticking = worker.tick();
        const draining = worker.drain();
        finish([run('r1'), run('r2')] as never[]);
        await ticking;
        await draining;
        expect(started).toEqual([]);
        expect(released.sort()).toEqual(['r1', 'r2']);
        expect(worker.running).toBe(0);
    });
});
