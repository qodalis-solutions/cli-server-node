/** Paging of the jobs list (q, status, tag, group; by name) and of the log lines of a run (level; oldest first). */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { ICliJob, ICliJobExecutionContext } from '@qodalis/cli-server-abstractions';
import { CliJobsBuilder, type CliJobsPluginResult } from '../../plugins/jobs/cli-jobs-builder';
import { InMemoryJobStorageProvider } from '../../plugins/jobs/in-memory-job-storage-provider';
import { expectPaged } from './paging-checks';

let plugin: CliJobsPluginResult | undefined;
afterEach(async () => {
    await plugin?.scheduler.stop();
    plugin = undefined;
});

class Noisy implements ICliJob {
    async executeAsync(context: ICliJobExecutionContext): Promise<void> {
        for (let i = 0; i < 6; i++) context.logger.info(`line ${i}`);
        context.logger.warning('careful');
        context.logger.error('broken');
    }
}

function build() {
    const b = new CliJobsBuilder();
    const names = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
    for (const [i, name] of names.entries()) b.addJob(new Noisy(), { name, interval: '999s', group: i < 2 ? 'Reports' : 'Sync', tags: i % 2 ? ['nightly'] : ['hourly'], description: `Job number ${i}` });
    plugin = b.build();
    const app = express();
    app.use(express.json());
    app.use(plugin.prefix, plugin.router);
    return { app, url: plugin.prefix };
}

describe('jobs list pages', () => {
    it('q, group, tag and status filters run before paging, by name; without page the array as before', async () => {
        const { app, url } = build();
        await expectPaged({ app, url, total: 5, idOf: (j) => j.id, compat: (body) => expect(Array.isArray(body) && body.length === 5).toBe(true) });
        expect((await request(app).get(`${url}?page=1&size=100`)).body.items.map((j: any) => j.name)).toEqual(['alpha', 'bravo', 'charlie', 'delta', 'echo']);
        await expectPaged({ app, url: `${url}?group=reports`, total: 2, idOf: (j) => j.id });
        await expectPaged({ app, url: `${url}?tag=nightly`, total: 2, idOf: (j) => j.id });
        await expectPaged({ app, url: `${url}?q=NUMBER`, total: 5, idOf: (j) => j.id });
        await expectPaged({ app, url: `${url}?q=charl`, total: 1, idOf: (j) => j.id });
        await expectPaged({ app, url: `${url}?status=active`, total: 5, idOf: (j) => j.id });
        expect((await request(app).get(`${url}?page=1&status=nope`)).status).toBe(400);
        expect((await request(app).get(`${url}?q=bravo`)).body).toHaveLength(5); // q alone does not change the compatibility answer
    });
});

describe('executions page', () => {
    it('page/size with status, job, q, since and until filters, newest first, jobId and jobName on every item; limit/offset keep working', async () => {
        const storage = new InMemoryJobStorageProvider();
        const b = new CliJobsBuilder().setStorageProvider(storage);
        b.addJob(new Noisy(), { id: 'sync', name: 'Sync rates', interval: '999s', tags: ['hourly'] });
        b.addJob(new Noisy(), { id: 'mail', name: 'Send mail', interval: '999s' });
        plugin = b.build();
        const app = express();
        app.use(plugin.prefix, plugin.router);
        const base = Date.parse('2026-12-01T00:00:00Z');
        for (let i = 0; i < 9; i++) {
            await storage.saveExecution({ id: `e${i}`, jobId: i % 3 === 0 ? 'mail' : 'sync', jobName: i % 3 === 0 ? 'Send mail' : 'Sync rates', status: i % 4 === 0 ? 'failed' : 'completed', startedAt: new Date(base + i * 3_600_000).toISOString(), logs: [], retryAttempt: 0 } as never);
        }
        const url = `${plugin.prefix}/executions`;
        await expectPaged({ app, url, total: 9, idOf: (e) => e.id, compat: (body) => expect([body.items.length, body.total, body.limit, body.offset]).toEqual([9, 9, 20, 0]) });
        const all = (await request(app).get(`${url}?page=1&size=100`)).body;
        expect(Object.keys(all)).toEqual(['items', 'total', 'byStatus']);
        expect(all.items.map((e: any) => e.id)).toEqual(['e8', 'e7', 'e6', 'e5', 'e4', 'e3', 'e2', 'e1', 'e0']);
        expect(all.items.every((e: any) => e.jobId && e.jobName)).toBe(true);
        await expectPaged({ app, url: `${url}?status=failed`, total: 3, idOf: (e) => e.id });
        // byStatus ignores `status` but follows the other filters
        const counts = async (qs: string) => (await request(app).get(`${url}?page=1&${qs}`)).body.byStatus;
        expect(await counts('')).toEqual({ running: 0, completed: 6, failed: 3, cancelled: 0, timed_out: 0 });
        expect(await counts('status=failed')).toEqual({ running: 0, completed: 6, failed: 3, cancelled: 0, timed_out: 0 });
        expect(await counts('job=mail')).toEqual({ running: 0, completed: 2, failed: 1, cancelled: 0, timed_out: 0 });
        expect(await counts('job=mail&status=completed')).toEqual({ running: 0, completed: 2, failed: 1, cancelled: 0, timed_out: 0 });
        expect(await counts('q=nothing-matches')).toEqual({ running: 0, completed: 0, failed: 0, cancelled: 0, timed_out: 0 });
        expect((await request(app).get(url)).body.byStatus).toBeUndefined();
        // runStatus (repeatable or comma-separated) filters the runs, not byStatus; unknown values are a 400
        await expectPaged({ app, url: `${url}?runStatus=failed`, total: 3, idOf: (e) => e.id });
        await expectPaged({ app, url: `${url}?runStatus=failed&runStatus=running`, total: 3, idOf: (e) => e.id });
        await expectPaged({ app, url: `${url}?runStatus=completed,failed`, total: 9, idOf: (e) => e.id });
        expect(await counts('runStatus=failed')).toEqual({ running: 0, completed: 6, failed: 3, cancelled: 0, timed_out: 0 });
        expect(await counts('job=mail&runStatus=completed')).toEqual({ running: 0, completed: 2, failed: 1, cancelled: 0, timed_out: 0 });
        expect((await request(app).get(`${url}?page=1&runStatus=failed&since=${new Date(base + 6 * 3_600_000).toISOString()}`)).body.total).toBe(1);
        const bad = await request(app).get(`${url}?page=1&runStatus=nope`);
        expect([bad.status, bad.body.field]).toEqual([400, 'runStatus']);
        // status as a job state still selects jobs; byStatus follows it
        // jobState is always the job's state: `running` selects running jobs, not running runs
        expect((await request(app).get(`${url}?page=1&jobState=paused`)).body).toMatchObject({ items: [], total: 0 });
        expect((await request(app).get(`${url}?page=1&jobState=active`)).body.total).toBe(9);
        expect((await request(app).get(`${url}?page=1&jobState=running`)).body.total).toBe(0);
        expect((await request(app).get(`${url}?page=1&jobState=all&status=failed`)).body.total).toBe(3);
        expect((await request(app).get(`${url}?page=1&jobState=active&job=mail&status=failed`)).body.total).toBe(1);
        expect(await counts('jobState=paused')).toEqual({ running: 0, completed: 0, failed: 0, cancelled: 0, timed_out: 0 });
        expect(await counts('jobState=active&job=mail')).toEqual({ running: 0, completed: 2, failed: 1, cancelled: 0, timed_out: 0 });
        const badState = await request(app).get(`${url}?page=1&jobState=nope`);
        expect([badState.status, badState.body.field]).toEqual([400, 'jobState']);
        expect((await counts('status=paused'))).toEqual({ running: 0, completed: 0, failed: 0, cancelled: 0, timed_out: 0 });
        await expectPaged({ app, url: `${url}?job=mail`, total: 3, idOf: (e) => e.id });
        await expectPaged({ app, url: `${url}?q=SYNC`, total: 6, idOf: (e) => e.id });
        await expectPaged({ app, url: `${url}?q=hourly&status=completed`, total: 4, idOf: (e) => e.id });
        const range = `since=${new Date(base + 2 * 3_600_000).toISOString()}&until=${new Date(base + 6 * 3_600_000).toISOString()}`;
        const inRange = (await request(app).get(`${url}?page=1&size=100&${range}`)).body;
        expect(inRange.items.map((e: any) => e.id)).toEqual(['e5', 'e4', 'e3', 'e2']);
        expect(inRange.total).toBe(4);
        expect((await request(app).get(`${url}?page=1&until=nope`)).status).toBe(400);
        expect((await request(app).get(`${url}?limit=2&offset=1`)).body).toMatchObject({ total: 9, limit: 2, offset: 1 });
    });
});

describe('jobs facets', () => {
    it('counts total, states, tags and groups; each facet takes the filters except its own', async () => {
        const { app, url } = build();
        const f = async (qs = '') => (await request(app).get(`${url}/facets${qs}`)).body;
        const all = await f();
        expect(all.total).toBe(5);
        expect(all.byStatus).toEqual({ active: 5, running: 0, paused: 0, stopped: 0, failing: 0 });
        expect(all.tags).toEqual([{ tag: 'hourly', count: 3 }, { tag: 'nightly', count: 2 }]);
        expect(all.groups).toEqual([{ group: 'Reports', count: 2 }, { group: 'Sync', count: 3 }]);
        // group filter: total and tags follow it, the groups facet does not
        const reports = await f('?group=reports');
        expect(reports.total).toBe(2);
        expect(reports.tags).toEqual([{ tag: 'hourly', count: 1 }, { tag: 'nightly', count: 1 }]);
        expect(reports.groups).toEqual(all.groups);
        // tag filter: total and groups follow it, the tags facet does not
        const nightly = await f('?tag=nightly');
        expect([nightly.total, nightly.groups, nightly.tags]).toEqual([2, [{ group: 'Reports', count: 1 }, { group: 'Sync', count: 1 }], all.tags]);
        // q applies to every facet
        const q = await f('?q=charl');
        expect([q.total, q.byStatus.active, q.tags, q.groups]).toEqual([1, 1, [{ tag: 'hourly', count: 1 }], [{ group: 'Sync', count: 1 }]]);
        // status: total follows it, byStatus does not
        const paused = await f('?status=paused');
        expect([paused.total, paused.byStatus.active]).toEqual([0, 5]);
        expect((await request(app).get(`${url}/facets?status=nope`)).status).toBe(400);
        // the facets route is not taken for a job id
        expect((await request(app).get(`${url}/facets`)).body.total).toBe(5);
    });
});

describe('run log lines page', () => {
    it('pages the lines of a run oldest first, filtered by level; without page the execution as before', async () => {
        const { app, url } = build();
        const job = (await request(app).get(`${url}?page=1&size=1`)).body.items[0];
        await request(app).post(`${url}/${job.id}/trigger`).expect(200);
        let exec: any;
        for (let i = 0; i < 200 && exec?.status !== 'completed'; i++) {
            await new Promise((r) => setTimeout(r, 20));
            exec = (await request(app).get(`${url}/${job.id}/history`)).body.items?.[0];
        }
        expect(exec).toBeTruthy();
        const detail = `${url}/${job.id}/history/${exec.id}`;
        await expectPaged({ app, url: detail, total: 8, idOf: (l) => JSON.stringify(l), compat: (body) => expect([body.id, Array.isArray(body.logs), body.logs.length]).toEqual([exec.id, true, 8]) });
        const lines = (await request(app).get(`${detail}?page=1&size=100`)).body.items.map((l: any) => l.message);
        expect(lines).toEqual(['line 0', 'line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'careful', 'broken']);
        await expectPaged({ app, url: `${detail}?level=info`, total: 6, idOf: (l) => JSON.stringify(l) });
        await expectPaged({ app, url: `${detail}?level=error`, total: 1, idOf: (l) => JSON.stringify(l) });
    });
});
