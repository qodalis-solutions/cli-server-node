import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { ICliJob, ICliJobExecutionContext } from '@qodalis/cli-server-abstractions';
import { CliJobsBuilder, CliJobsPluginResult } from '../../plugins/jobs/cli-jobs-builder';
import { InMemoryJobStorageProvider } from '../../plugins/jobs/in-memory-job-storage-provider';
import { JOB_FILTERS } from '../../plugins/jobs/job-filters';
import { createCliVersionController } from '../controllers/cli-version-controller';

class Noop implements ICliJob {
    async executeAsync(context: ICliJobExecutionContext): Promise<void> {
        context.logger.info('ran');
    }
}
class Boom implements ICliJob {
    async executeAsync(): Promise<void> {
        throw new Error('boom');
    }
}

let plugin: CliJobsPluginResult | undefined;
afterEach(async () => {
    await plugin?.scheduler.stop();
    plugin = undefined;
});

function appOf(p: CliJobsPluginResult) {
    const app = express();
    app.use(p.prefix, p.router);
    return app;
}

describe('job filters (search, status, tag, group)', () => {
    it('announces the filters in /capabilities', async () => {
        const app = express();
        app.use('/api/qcli', createCliVersionController({ extraCapabilities: () => ({ jobs: { filters: JOB_FILTERS } }) }));
        const res = await request(app).get('/api/qcli/capabilities');
        expect(res.body.jobs.filters).toEqual(['search', 'status', 'tag', 'group', 'runStatus', 'jobState']);
    });

    it('answers stats for a one-letter search among 500 jobs without ids', async () => {
        const storage = new InMemoryJobStorageProvider();
        const builder = new CliJobsBuilder().setStorageProvider(storage);
        for (let i = 0; i < 500; i++) {
            builder.addJob(new Noop(), { name: i % 2 === 0 ? `alpha-${i}` : `beta-${i}`, interval: '999s' });
        }
        plugin = builder.build();
        const jobs = plugin.scheduler.getAll();
        expect(jobs).toHaveLength(500);
        for (const j of jobs.slice(0, 4)) {
            await storage.saveExecution({
                id: `e-${j.id}`, jobId: j.id, jobName: j.name, status: 'completed',
                startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), duration: 5, logs: [],
            } as any);
        }
        const res = await request(appOf(plugin)).get('/api/v1/qcli/jobs/stats?search=a');
        expect(res.status).toBe(200);
        expect(res.body.totals.total).toBe(4);
        const none = await request(appOf(plugin)).get('/api/v1/qcli/jobs/stats?search=zzzz');
        expect(none.body.totals.total).toBe(0);
        const exec = await request(appOf(plugin)).get('/api/v1/qcli/jobs/executions?search=alpha');
        expect(exec.body.total).toBe(2);
    });

    it('combines search, group, tags, status and job with AND', async () => {
        plugin = new CliJobsBuilder()
            .addJob(new Noop(), { name: 'rates', description: 'Fetch ECB', group: 'Finance', tags: ['bank', 'daily'], interval: '999s' })
            .addJob(new Noop(), { name: 'news', group: 'Content', tags: ['daily'], interval: '999s' })
            .addJob(new Boom(), { name: 'bad', group: 'Finance', interval: '999s', maxRetries: 0 })
            .build();
        const app = appOf(plugin);
        const id = (n: string) => plugin!.scheduler.getAll().find((j) => j.name === n)!.id;
        (plugin.scheduler as any)._running = true;
        await plugin.scheduler.triggerAsync(id('rates'));
        await plugin.scheduler.triggerAsync(id('bad'));
        await new Promise((r) => setTimeout(r, 150));

        const names = async (q: string) =>
            (await request(app).get(`/api/v1/qcli/jobs/stats?${q}`)).body.jobs.map((j: any) => j.jobName).sort();
        expect(await names('')).toEqual(['bad', 'rates']);
        expect(await names('search=ecb')).toEqual(['rates']); // description
        expect(await names('search=FINANCE')).toEqual(['bad', 'rates']); // group, any case
        expect(await names('group=finance&tag=bank')).toEqual(['rates']);
        expect(await names('tag=daily&tag=bank')).toEqual(['rates']);
        expect(await names('status=failing')).toEqual(['bad']);
        expect(await names('status=active&group=Finance&search=a')).toEqual(['bad', 'rates']);
        expect(await names(`job=${id('rates')}&group=Finance`)).toEqual(['rates']);
        expect(await names(`job=${id('news')}&group=Finance`)).toEqual([]);
        const bad = await request(app).get('/api/v1/qcli/jobs/stats?status=nope');
        expect(bad.status).toBe(400);

        const exec = await request(app).get('/api/v1/qcli/jobs/executions?status=failing');
        expect(exec.body.items.map((e: any) => e.jobName)).toEqual(['bad']);
        const byRun = await request(app).get('/api/v1/qcli/jobs/executions?status=failed&search=bad');
        expect(byRun.body.total).toBeGreaterThanOrEqual(1);
    });
});
