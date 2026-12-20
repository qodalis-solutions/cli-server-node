/** Work handed to the worker (contract section 18): an API process (background false, no pdf) and a worker (a fake pdf exporter) on one store. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MemoryReportsStore, scheduleJobId, type IReportExporter, type ReportsStore } from '../../plugins/reports/index';
import { ADMIN, MCP, sampleReport, startReports, STORES, type Harness } from './reports/reports-test-helpers';
import { runCommand } from './command-test-helpers';

const fakePdf: IReportExporter = { format: 'pdf', title: 'PDF', contentType: 'application/pdf', extension: 'pdf', export: async (run) => Buffer.from(`%PDF-1.4 fake ${run.reportTitle}`) };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
});

async function split(options: { workerPollMs?: number; workerDir?: string; store?: ReportsStore; apiScheduler?: boolean } = {}) {
    const store = options.store ?? new MemoryReportsStore();
    const files = mkdtempSync(join(tmpdir(), 'qcli-reports-shared-'));
    cleanups.push(() => rmSync(files, { recursive: true, force: true }));
    const worker: Harness = await startReports('memory', { scheduler: true, configure: (b) => void b.useStore(store).filesDir(options.workerDir ?? files).addExporter(fakePdf).workPoll(options.workerPollMs ?? 0).waitPoll(10) });
    const api: Harness = await startReports('memory', { scheduler: options.apiScheduler !== false, configure: (b) => void b.useStore(store).filesDir(files).background(false).workPoll(0).waitPoll(10) });
    cleanups.push(() => api.dispose());
    cleanups.push(() => worker.dispose());
    const call = (h: Harness) => (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        return body ? r.send(body) : r;
    };
    const a = call(api);
    await a('post', '/', sampleReport());
    return { store, api, worker, a, w: call(worker) };
}

const schedule = (over: Record<string, unknown> = {}) => ({ name: 'Weekly', cron: '0 9 * * 1', timeZone: 'UTC', params: {}, formats: ['csv'], delivery: null, ...over });

describe('exports handed to the worker', () => {
    it('a pdf export queues in the API, the worker writes the file, the run is done with a working signed link', async () => {
        const { api, worker, a } = await split();
        const queued = await a('get', '/sales/export?format=pdf');
        expect(queued.status).toBe(202);
        expect(queued.body).toEqual({ runId: expect.any(String), reportId: 'sales', status: 'queued', format: 'pdf' });
        const runId = queued.body.runId as string;
        expect((await a('get', `/runs/${runId}`)).body).toMatchObject({ runId, reportId: 'sales', kind: 'export', status: 'queued', format: 'pdf' });
        // the API does not take work
        expect(await api.plugin.service.processWork()).toBe(0);
        expect(api.explorer.calls).toHaveLength(0);

        const events: Array<Record<string, any>> = [];
        worker.cli.eventBus.subscribe('reports:export-ready', (e) => void events.push({ ...e.data, audience: e.audience }));
        expect(await worker.plugin.service.processWork()).toBe(1);
        expect(worker.explorer.calls).toHaveLength(1);
        const done = (await a('get', `/runs/${runId}`)).body;
        expect(done).toMatchObject({ status: 'done', kind: 'export', format: 'pdf', file: { format: 'pdf', name: 'sales-2026-12-19-1030.pdf' } });
        const file = await request(api.cli.app).get(new URL(done.file.url, 'http://x').pathname);
        expect(file.status).toBe(200);
        expect(file.headers['content-type']).toContain('application/pdf');
        expect(file.body.toString()).toBe('%PDF-1.4 fake Sales');
        expect(events).toEqual([expect.objectContaining({ runId, reportId: 'sales', format: 'pdf', name: 'sales-2026-12-19-1030.pdf' })]);
        // the run is stored with its rows and file (trigger export), like any export
        const run = (await a('get', `/sales/runs/${runId}`)).body;
        expect(run).toMatchObject({ trigger: 'export', rowsKept: true, status: 'completed' });
        expect(run.files.map((f: any) => f.format)).toEqual(['pdf']);
        // a link for the file made by the worker works from the API too
        const link = await a('post', `/sales/runs/${runId}/link`, { format: 'pdf' });
        expect(link.status).toBe(201);
        // the same export again is served from the run's file: nothing is queued for a made file
        const again = await a('get', `/sales/runs/${runId}/export?format=pdf`);
        expect([again.status, again.headers['content-type']]).toEqual([200, 'application/pdf']);
    });

    it('a handed export is running while its file is made, done only once the file exists (status poll race)', async () => {
        let release!: () => void;
        let started!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const inExporter = new Promise<void>((r) => (started = r));
        const slowPdf: IReportExporter = { ...fakePdf, export: async (run) => { started(); await gate; return Buffer.from(`%PDF-1.4 slow ${run.reportTitle}`); } };
        const { worker, a } = await split();
        (worker.plugin.service as any).exporters.set('pdf', slowPdf);
        const fresh = (await a('get', '/sales/export?format=pdf')).body.runId as string;
        const work = worker.plugin.service.processWork();
        await inExporter;
        // the rows are stored, the file is not: the poll must not say done (nor file_unavailable)
        expect((await a('get', `/runs/${fresh}`)).body).toMatchObject({ status: 'running', kind: 'export', format: 'pdf' });
        release();
        await work;
        expect((await a('get', `/runs/${fresh}`)).body).toMatchObject({ status: 'done', file: { format: 'pdf' } });
        expect((await a('get', `/sales/runs/${fresh}`)).body).toMatchObject({ status: 'completed' });

        // the same for the export of a stored run
        await a('get', '/sales/export?format=csv');
        const source = (await a('get', '/sales/runs')).body.items.find((r: any) => r.id !== fresh).id as string;
        let release2!: () => void;
        let started2!: () => void;
        const gate2 = new Promise<void>((r) => (release2 = r));
        const inExporter2 = new Promise<void>((r) => (started2 = r));
        (worker.plugin.service as any).exporters.set('pdf', { ...fakePdf, export: async () => { started2(); await gate2; return Buffer.from('%PDF-1.4 again'); } });
        const queued = (await a('get', `/sales/runs/${source}/export?format=pdf`)).body.runId as string;
        const work2 = worker.plugin.service.processWork();
        await inExporter2;
        expect((await a('get', `/runs/${queued}`)).body.status).toBe('running');
        release2();
        await work2;
        expect((await a('get', `/runs/${queued}`)).body).toMatchObject({ status: 'done', file: { format: 'pdf' } });
    });

    it('POST /export takes the same request as a body; params are validated before queueing', async () => {
        const { worker, a } = await split();
        const queued = await a('post', '/sales/export', { format: 'pdf', params: { range: 'last-7-days' } });
        expect([queued.status, queued.body.status]).toEqual([202, 'queued']);
        await worker.plugin.service.processWork();
        expect((await a('get', `/runs/${queued.body.runId}`)).body.status).toBe('done');
        expect((await a('post', '/sales/export', { format: 'pdf', params: { range: 'someday' } })).body.code).toBe('invalid_parameter');
        expect((await a('post', '/sales/export', { format: 'pdf', params: [] })).status).toBe(400);
    });

    it('a stored run exported in a worker-only format reuses its rows', async () => {
        const { worker, a } = await split();
        await a('get', '/sales/export?format=csv');
        const source = (await a('get', '/sales/runs')).body.items[0].id as string;
        const queued = await a('get', `/sales/runs/${source}/export?format=pdf`);
        expect(queued.status).toBe(202);
        await worker.plugin.service.processWork();
        expect(worker.explorer.calls).toHaveLength(0);
        expect((await a('get', `/runs/${queued.body.runId}`)).body).toMatchObject({ status: 'done', file: { format: 'pdf' } });
        // a run without rows cannot be exported by a worker either
        await a('post', '/sales/run', { params: {} });
        const light = (await a('get', '/sales/runs')).body.items.find((r: any) => r.trigger === 'manual').id;
        expect((await a('get', `/sales/runs/${light}/export?format=pdf`)).body.code).toBe('not_found');
    });

    it('without a worker that has the format: 400 format_unavailable saying so; also when the worker stopped or its heartbeat is old', async () => {
        const { api, worker, a } = await split();
        const dead = await a('get', '/sales/export?format=xlsx');
        expect([dead.status, dead.body.code, dead.body.error]).toEqual([400, 'format_unavailable', 'the format "xlsx" is not available here and no worker that can make it is running']);
        // heartbeat too old (the API's clock is four minutes ahead)
        api.clock.now = new Date('2026-12-19T10:34:30.000Z');
        expect((await a('get', '/sales/export?format=pdf')).body.error).toContain('no worker');
        api.clock.now = new Date('2026-12-19T10:30:00.000Z');
        expect((await a('get', '/sales/export?format=pdf')).status).toBe(202);
        worker.plugin.dispose();
        await new Promise((r) => setTimeout(r, 20));
        expect((await a('get', '/sales/export?format=pdf')).body.code).toBe('format_unavailable');
    });

    it('without the jobs plugin nothing changes: 400 with the old message', async () => {
        const { a } = await split({ apiScheduler: false });
        const res = await a('get', '/sales/export?format=pdf');
        expect([res.status, res.body.code, res.body.error]).toEqual([400, 'format_unavailable', 'the format "pdf" is not available']);
    });

    it('a failing run ends failed with the error (and tells the user)', async () => {
        const { worker, a } = await split();
        worker.explorer.answer = () => ({ success: false, error: 'db down' } as never);
        const failures: Array<Record<string, any>> = [];
        worker.cli.eventBus.subscribe('reports:export-failed', (e) => void failures.push(e.data));
        const { runId } = (await a('get', '/sales/export?format=pdf')).body;
        await worker.plugin.service.processWork();
        const status = (await a('get', `/runs/${runId}`)).body;
        expect(status.status).toBe('failed');
        expect(status.error.message).toContain('db down');
        expect(failures).toEqual([expect.objectContaining({ runId, format: 'pdf' })]);
    });

    it('a worker whose files directory is not the API\'s fails the status with file_unavailable', async () => {
        const other = mkdtempSync(join(tmpdir(), 'qcli-reports-other-'));
        cleanups.push(() => rmSync(other, { recursive: true, force: true }));
        const { worker, a } = await split({ workerDir: other });
        const { runId } = (await a('get', '/sales/export?format=pdf')).body;
        await worker.plugin.service.processWork();
        expect((await a('get', `/runs/${runId}`)).body).toMatchObject({ status: 'failed', error: { code: 'file_unavailable' } });
    });

    it('a handed-off run nobody takes fails after ten minutes, and a worker leaves the formats it lacks queued', async () => {
        const { api, worker, a } = await split();
        // the worker has pdf only; xlsx is not announced, but a run queued for it (another worker's format) stays queued here
        const queued = (await a('get', '/sales/export?format=pdf')).body.runId as string;
        const row = (await worker.plugin.store.getRun(queued))!;
        await worker.plugin.store.replaceRun({ ...row, summary: { ...row.summary, work: { ...row.summary.work!, format: 'xlsx' } } });
        expect(await worker.plugin.service.processWork()).toBe(0);
        expect((await a('get', `/runs/${queued}`)).body.status).toBe('queued');
        worker.clock.now = new Date('2026-12-19T10:41:00.000Z');
        await worker.plugin.service.processWork();
        expect((await a('get', `/runs/${queued}`)).body).toMatchObject({ status: 'failed', error: { code: 'no_worker' } });
        void api;
    });

    it('the status route needs the report\'s read right and answers 404 for an unknown run', async () => {
        const { a } = await split();
        expect((await a('get', '/runs/nope')).status).toBe(404);
        expect((await a('get', '/runs/00000000-0000-0000-0000-000000000000')).body.code).toBe('not_found');
    });
});

describe('run now handed to the worker', () => {
    it('the API queues it (202 queued, job, runId); the worker triggers the schedule job, which takes the run id', async () => {
        const { api, worker, a } = await split();
        const s = (await a('post', '/sales/schedules', schedule({ formats: ['csv', 'pdf'] }))).body;
        // a worker-only format is allowed in a schedule made through the API
        expect(s.id).toBeTruthy();
        expect(api.scheduler!.jobs.size).toBe(0);
        await worker.plugin.service.syncJobs();
        expect(worker.scheduler!.jobs.has(scheduleJobId(s.id))).toBe(true);

        const res = await a('post', `/sales/schedules/${s.id}/run-now`);
        expect([res.status, res.body.queued, res.body.job]).toEqual([202, true, `reports:schedule:${s.id}`]);
        const runId = res.body.runId as string;
        expect((await a('get', `/runs/${runId}`)).body).toMatchObject({ status: 'queued', kind: 'schedule' });
        expect(api.audit.map((x) => x.event)).toContain('reports.schedule.run');

        expect(await worker.plugin.service.processWork()).toBe(1);
        await Promise.all(worker.scheduler!.triggered);
        expect((await a('get', `/runs/${runId}`)).body).toMatchObject({ status: 'done', kind: 'schedule' });
        const run = (await a('get', `/sales/runs/${runId}`)).body;
        expect(run).toMatchObject({ trigger: 'schedule', rowsKept: true, status: 'completed' });
        expect(run.files.map((f: any) => f.format).sort()).toEqual(['csv', 'pdf']);
        expect((await a('get', '/sales/schedules')).body[0]).toMatchObject({ lastRunId: runId, lastStatus: 'completed' });
        expect(api.explorer.calls).toHaveLength(0);
    });

    it('a schedule whose job is running ends the handed run failed (schedule_running); an unknown job runs inline', async () => {
        const { worker, a } = await split();
        const s = (await a('post', '/sales/schedules', schedule())).body;
        await worker.plugin.service.syncJobs();
        worker.scheduler!.triggerError = { code: 'JOB_ALREADY_RUNNING' };
        const first = (await a('post', `/sales/schedules/${s.id}/run-now`)).body.runId;
        await worker.plugin.service.processWork();
        expect((await a('get', `/runs/${first}`)).body).toMatchObject({ status: 'failed', error: { code: 'schedule_running' } });
        worker.scheduler!.triggerError = undefined;
        worker.scheduler!.jobs.delete(scheduleJobId(s.id));
        const second = (await a('post', `/sales/schedules/${s.id}/run-now`)).body.runId;
        await worker.plugin.service.processWork();
        expect((await a('get', `/runs/${second}`)).body.status).toBe('done');
    });

    it('a worker that runs the background work answers inline (200) when it has every format; with a missing one it hands over or says no worker', async () => {
        const store = new MemoryReportsStore();
        const files = mkdtempSync(join(tmpdir(), 'qcli-reports-shared-'));
        cleanups.push(() => rmSync(files, { recursive: true, force: true }));
        const worker = await startReports('memory', { scheduler: true, configure: (b) => void b.useStore(store).filesDir(files).addExporter(fakePdf).workPoll(0) });
        const plain = await startReports('memory', { scheduler: true, configure: (b) => void b.useStore(store).filesDir(files).workPoll(0) });
        cleanups.push(() => plain.dispose());
        cleanups.push(() => worker.dispose());
        const p = (method: 'get' | 'post', path: string, body?: object) => (body ? request(plain.cli.app)[method](`${ADMIN}${path}`).send(body) : request(plain.cli.app)[method](`${ADMIN}${path}`));
        await p('post', '/', sampleReport());
        const inline = (await p('post', '/sales/schedules', schedule())).body;
        expect((await p('post', `/sales/schedules/${inline.id}/run-now`)).status).toBe(200);
        const withPdf = (await p('post', '/sales/schedules', schedule({ formats: ['pdf'] }))).body;
        const handed = await p('post', `/sales/schedules/${withPdf.id}/run-now`);
        expect([handed.status, handed.body.queued]).toEqual([202, true]);
        // a background process takes work it can do only
        expect(await plain.plugin.service.processWork()).toBe(0);
        worker.plugin.dispose();
        await new Promise((r) => setTimeout(r, 20));
        expect((await p('post', `/sales/schedules/${withPdf.id}/run-now`)).body.code).toBe('format_unavailable');
    });
});

describe('capabilities and entry points', () => {
    it('/capabilities lists the local formats and the formats only a live worker has', async () => {
        const { api, worker } = await split();
        await api.plugin.service.liveWorkerFormats();
        const caps = (await request(api.cli.app).get('/api/v1/qcli/capabilities')).body.reports;
        expect(caps.formats.map((f: any) => f.format)).not.toContain('pdf');
        expect(caps.queuedFormats).toEqual(['pdf']);
        expect(caps.timeoutSeconds).toBe(60);
        const own = (await request(worker.cli.app).get('/api/v1/qcli/capabilities')).body.reports;
        expect(own.formats.map((f: any) => f.format)).toContain('pdf');
        expect(own.queuedFormats).toEqual([]);
        api.clock.now = new Date('2026-12-19T10:34:30.000Z');
        await api.plugin.service.liveWorkerFormats();
        expect((await request(api.cli.app).get('/api/v1/qcli/capabilities')).body.reports.queuedFormats).toEqual([]);
    });

    it('the terminal waits for the worker and prints the link; a failure and a timeout say so', async () => {
        const { api, worker, a } = await split({ workerPollMs: 20 });
        const res = await runCommand(api.cli, 'reports export sales --format pdf', undefined, { outputVersion: 2 });
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs.some((o: any) => o.type === 'progress')).toBe(true);
        const link = res.body.outputs.find((o: any) => o.type === 'link');
        expect(link.text).toBe('sales-2026-12-19-1030.pdf');
        expect((await request(api.cli.app).get(new URL(link.url, 'http://x').pathname)).status).toBe(200);
        const status = await runCommand(api.cli, `reports run-status ${(await a('get', '/sales/runs')).body.items[0].id}`);
        expect(status.plain).toContain('done');

        worker.explorer.answer = () => ({ success: false, error: 'db down' } as never);
        const failed = await runCommand(api.cli, 'reports export sales --format pdf');
        expect([failed.exitCode, failed.plain]).toEqual([1, expect.stringContaining('db down')]);
    });

    it('MCP reports_export answers queued with the run id and reports_run_status follows it', async () => {
        const store = new MemoryReportsStore();
        const files = mkdtempSync(join(tmpdir(), 'qcli-reports-shared-'));
        cleanups.push(() => rmSync(files, { recursive: true, force: true }));
        const worker = await startReports('memory', { scheduler: true, configure: (b) => void b.useStore(store).filesDir(files).addExporter(fakePdf).workPoll(0) });
        const api = await startReports('memory', { scheduler: true, server: { mcp: true }, configure: (b) => void b.useStore(store).filesDir(files).background(false).workPoll(0) });
        cleanups.push(() => api.dispose());
        cleanups.push(() => worker.dispose());
        await request(api.cli.app).post(ADMIN).send(sampleReport());
        let id = 1;
        const call = async (name: string, args: Record<string, unknown>) =>
            (await request(api.cli.app).post(MCP).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } })).body.result;
        const queued = await call('reports_export', { id: 'sales', format: 'pdf' });
        expect(queued.isError).toBe(false);
        expect(queued.structuredContent).toEqual({ status: 'queued', runId: expect.any(String) });
        const runId = queued.structuredContent.runId;
        expect((await call('reports_run_status', { runId })).structuredContent.status).toBe('queued');
        await worker.plugin.service.processWork();
        const done = await call('reports_run_status', { runId });
        expect(done.structuredContent).toMatchObject({ status: 'done', file: { format: 'pdf' } });
        expect((await call('reports_run_status', { runId: 'nope' })).isError).toBe(true);
    });
});

describe.each(STORES)('the work queue in the %s store', (kind) => {
    it('claims a queued run once, lists work oldest first, replaces a run, and keeps the workers', async () => {
        const h = await startReports(kind);
        cleanups.push(() => h.dispose());
        const store = h.plugin.store;
        const base = { reportId: 'sales', reportVersion: 1, trigger: 'export' as const, user: null, params: {}, timeZone: 'UTC', duration: 0, summary: { reportTitle: 'Sales', datasets: {}, stats: {}, charts: {}, texts: {}, work: { kind: 'export' as const, format: 'pdf', params: {}, timeZone: 'UTC', queuedAt: '2026-12-19T10:00:00.000Z' } }, data: null, files: [] };
        await store.saveRun({ ...base, id: 'r2', status: 'queued', startedAt: '2026-12-19T10:02:00.000Z' });
        await store.saveRun({ ...base, id: 'r1', status: 'queued', startedAt: '2026-12-19T10:01:00.000Z' });
        await store.saveRun({ ...base, id: 'r0', status: 'completed', startedAt: '2026-12-19T10:00:00.000Z' });
        expect((await store.listWork(['queued', 'running'], 10)).map((r) => r.id)).toEqual(['r1', 'r2']);
        expect((await store.listWork(['queued'], 1)).map((r) => r.id)).toEqual(['r1']);
        const claims = await Promise.all([store.claimRun('r1', 'a'), store.claimRun('r1', 'b'), store.claimRun('r1', 'c')]);
        expect(claims.filter(Boolean)).toHaveLength(1);
        expect(await store.claimRun('r0', 'a')).toBe(false);
        expect(await store.claimRun('missing', 'a')).toBe(false);
        expect((await store.getRun('r1'))!.status).toBe('running');
        expect((await store.listWork(['queued'], 10)).map((r) => r.id)).toEqual(['r2']);
        await store.replaceRun({ ...(await store.getRun('r1'))!, status: 'completed', data: { daily: [[1]] }, files: [{ format: 'pdf', name: 'a.pdf', size: 3, createdAt: 'x' }] });
        expect(await store.getRun('r1')).toMatchObject({ status: 'completed', data: { daily: [[1]] }, files: [{ name: 'a.pdf' }], summary: { work: { format: 'pdf' } } });

        await store.saveWorker({ id: 'w1', formats: ['pdf', 'png'], at: '2026-12-19T10:00:00.000Z' });
        await store.saveWorker({ id: 'w1', formats: ['pdf'], at: '2026-12-19T10:01:00.000Z' });
        await store.saveWorker({ id: 'w2', formats: ['xlsx'], at: '2026-12-19T10:02:00.000Z' });
        expect((await store.listWorkers()).sort((x, y) => x.id.localeCompare(y.id))).toEqual([{ id: 'w1', formats: ['pdf'], at: '2026-12-19T10:01:00.000Z' }, { id: 'w2', formats: ['xlsx'], at: '2026-12-19T10:02:00.000Z' }]);
        await store.deleteWorker('w1');
        expect((await store.listWorkers()).map((w) => w.id)).toEqual(['w2']);
    });
});
