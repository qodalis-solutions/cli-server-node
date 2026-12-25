/** A finished run has released its slot before anyone hears of it: a handler or a waiter that triggers the job again is never skipped by the overlap policy. */
import { describe, it, expect } from 'vitest';
import type { ICliJob, ICliJobExecutionContext } from '@qodalis/cli-server-abstractions';
import { InMemoryJobStorageProvider } from '../../plugins/jobs/in-memory-job-storage-provider';
import { CliJobScheduler } from '../../plugins/jobs/cli-job-scheduler';
import { CliEventBus } from '../services/cli-event-bus';

class Quick implements ICliJob {
    runs = 0;
    constructor(private readonly fail = false) {}
    async executeAsync(_c: ICliJobExecutionContext): Promise<void> {
        this.runs++;
        if (this.fail) throw new Error('boom');
    }
}
const until = async (check: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) throw new Error('condition not reached');
        await new Promise((r) => setTimeout(r, 2));
    }
};

describe('slot released before the completion event', () => {
    for (const [type, fail] of [['job:completed', false], ['job:failed', true]] as const) {
        it(`a ${type} handler that triggers the job again is never skipped (10 times: a chain of events is cut at 16 hops)`, async () => {
            const scheduler = new CliJobScheduler(new InMemoryJobStorageProvider());
            const bus = new CliEventBus();
            scheduler.setEventBus(bus);
            const job = new Quick(fail);
            scheduler.register(job, { id: 'j', maxRetries: 0 });
            let skipped = 0;
            let again = 0;
            bus.subscribe(type, async (e) => {
                if ((e.data as { jobId?: string }).jobId !== 'j' || again >= 10) return;
                again++;
                try {
                    await scheduler.triggerAsync('j');
                } catch {
                    skipped++;
                }
            });
            await scheduler.triggerAsync('j');
            await until(() => again >= 10 && job.runs >= 11);
            await until(() => scheduler.get('j')?.activeRuns === 0);
            expect(skipped).toBe(0);
            expect(job.runs).toBe(11);
            await scheduler.stop();
        });
    }

    it('a waiter that sees the run finished (its execution completed) and triggers again is never skipped (10 times: a chain of events is cut at 16 hops)', async () => {
        const scheduler = new CliJobScheduler(new InMemoryJobStorageProvider());
        const job = new Quick();
        scheduler.register(job, { id: 'j', maxRetries: 0 });
        let skipped = 0;
        for (let i = 0; i < 50; i++) {
            await scheduler.triggerAsync('j');
            // the way `jobs.trigger` with wait polls: the newest execution reads as finished
            for (let t = 0; t < 2000; t++) {
                const newest = (await scheduler.queryExecutions({ jobIds: ['j'], limit: 1 })).items[0];
                if (newest && newest.status !== 'running') break;
                await new Promise((r) => setTimeout(r, 1));
            }
            try {
                await scheduler.triggerAsync('j');
            } catch {
                skipped++;
            }
            await until(() => scheduler.get('j')?.activeRuns === 0);
        }
        expect(skipped).toBe(0);
        await scheduler.stop();
    });
});
