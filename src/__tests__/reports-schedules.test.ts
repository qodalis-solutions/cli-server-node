/** Schedules as jobs, their runs and delivery (hook, messaging with attachments or links), the API/worker split, retention. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { existsSync } from 'fs';
import { join } from 'path';
import { CliReportsBuilder, MemoryReportsStore, scheduleJobId, type DeliveredFile, type ReportRun, type ReportSchedule } from '../../plugins/reports/index';
import { startMessaging, FakeProvider, type Harness as MessagingHarness } from './messaging/messaging-test-helpers';
import { ADMIN, FakeExplorer, FakeScheduler, sampleReport, startReports, type Harness } from './reports/reports-test-helpers';

const harnesses: Harness[] = [];
const messagings: MessagingHarness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
    while (messagings.length) await messagings.pop()!.dispose();
});

const schedule = (over: Record<string, unknown> = {}) => ({ name: 'Weekly', cron: '0 9 * * 1', timeZone: 'Europe/Chisinau', params: { range: 'last-7-days' }, formats: ['csv', 'html'], delivery: null, ...over });

async function start(options: Parameters<typeof startReports>[1] = {}) {
    const h = await startReports('memory', { scheduler: true, ...options });
    harnesses.push(h);
    const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        return body ? r.send(body) : r;
    };
    await api('post', '/', sampleReport());
    return { h, api };
}

describe('schedules', () => {
    it('without the jobs plugin they answer 409 jobs_unavailable', async () => {
        const { api } = await start({ scheduler: false });
        for (const [m, p] of [['get', '/sales/schedules'], ['post', '/sales/schedules']] as const) {
            const res = await api(m, p, m === 'post' ? schedule() : undefined);
            expect([res.status, res.body.code]).toEqual([409, 'jobs_unavailable']);
        }
    });

    it('each enabled schedule is a job reports:schedule:<id> (group reports, tags, skip overlap), kept in step with the schedule', async () => {
        const { h, api } = await start();
        const created = await api('post', '/sales/schedules', schedule());
        expect(created.status).toBe(201);
        const id = created.body.id;
        const job = h.scheduler!.jobs.get(scheduleJobId(id))!;
        expect(job.options).toMatchObject({ id: `reports:schedule:${id}`, group: 'reports', tags: ['reports', 'report:sales'], schedule: '0 9 * * 1', timeZone: 'Europe/Chisinau', overlapPolicy: 'skip', maxRetries: 0, enabled: true });
        expect((await api('get', '/sales/schedules')).body).toHaveLength(1);

        await api('put', `/sales/schedules/${id}`, { cron: '30 8 * * *' });
        expect(h.scheduler!.updates).toEqual([[`reports:schedule:${id}`, { schedule: '30 8 * * *', timeZone: 'Europe/Chisinau' }]]);
        await api('put', `/sales/schedules/${id}`, { enabled: false });
        expect(job.paused).toBe(true);
        await api('put', `/sales/schedules/${id}`, { enabled: true });
        expect(job.paused).toBe(false);

        expect((await api('delete', `/sales/schedules/${id}`)).status).toBe(204);
        expect(h.scheduler!.jobs.size).toBe(0);
        expect(h.audit.map((a) => a.event)).toEqual(expect.arrayContaining(['reports.schedule.create', 'reports.schedule.update', 'reports.schedule.delete']));

        // a disabled schedule starts paused; deleting the report removes its schedules and jobs
        const off = (await api('post', '/sales/schedules', schedule({ enabled: false }))).body;
        expect(h.scheduler!.jobs.get(scheduleJobId(off.id))!.paused).toBe(true);
        await api('delete', '/sales');
        expect(h.scheduler!.jobs.size).toBe(0);
    });

    it('validates the schedule', async () => {
        const { api } = await start();
        const bad = async (over: Record<string, unknown>, code: string, path?: string) => {
            const res = await api('post', '/sales/schedules', schedule(over));
            expect([res.status, res.body.code, ...(path ? [res.body.path] : [])], JSON.stringify(over)).toEqual([400, code, ...(path ? [path] : [])]);
        };
        await bad({ name: '' }, 'invalid_definition', 'name');
        await bad({ cron: '* * * *' }, 'invalid_definition', 'cron');
        await bad({ cron: '99 9 * * 1' }, 'invalid_definition', 'cron');
        await bad({ timeZone: 'Mars/Phobos' }, 'invalid_definition', 'timeZone');
        await bad({ formats: [] }, 'invalid_definition', 'formats');
        await bad({ formats: ['pdf'] }, 'format_unavailable');
        await bad({ params: { range: 'someday' } }, 'invalid_parameter');
        await bad({ delivery: { kind: 'sms' } }, 'invalid_definition', 'delivery.kind');
        await bad({ delivery: { kind: 'messaging', channel: 'email', to: [] } }, 'invalid_definition', 'delivery.to');
        expect((await api('get', '/sales/schedules/nope')).status).toBe(404);
        expect((await api('put', '/sales/schedules/nope', {})).body.code).toBe('not_found');
    });

    it('a scheduled run resolves presets now in the schedule time zone, keeps rows, makes each format and records the outcome', async () => {
        const { h, api } = await start();
        const s = (await api('post', '/sales/schedules', schedule())).body;
        h.clock.now = new Date('2026-12-21T07:00:00.000Z');
        const props = await h.scheduler!.run(scheduleJobId(s.id));
        expect(props.status).toBe('completed');
        const runId = String(props.runId);
        const run = (await api('get', `/sales/runs/${runId}`)).body;
        expect(run).toMatchObject({ trigger: 'schedule', rowsKept: true, user: 'schedule:Weekly', timeZone: 'Europe/Chisinau' });
        expect(run.params.range).toEqual({ from: '2026-12-14T22:00:00.000Z', to: '2026-12-21T22:00:00.000Z' });
        expect(run.files.map((f: any) => f.format).sort()).toEqual(['csv', 'html']);
        expect(existsSync(join(h.dir, 'files', runId, 'sales-2026-12-21-0900.html'))).toBe(true);
        const stored = (await api('get', '/sales/schedules')).body[0] as ReportSchedule;
        expect(stored).toMatchObject({ lastRunId: runId, lastStatus: 'completed', lastRunAt: '2026-12-21T07:00:00.000Z' });
        // run-now does the same inline
        const now = await api('post', `/sales/schedules/${s.id}/run-now`);
        expect([now.status, now.body.trigger]).toEqual([200, 'schedule']);
        expect(h.audit.some((a) => a.event === 'reports.schedule.run')).toBe(true);
    });

    it('a failed run fails the job and records it; partial is not a failure', async () => {
        const { h, api } = await start();
        const s = (await api('post', '/sales/schedules', schedule())).body;
        h.explorer.answer = () => ({ success: false, error: 'db down' } as never);
        await expect(h.scheduler!.run(scheduleJobId(s.id))).rejects.toThrow(/db down/);
        expect((await api('get', '/sales/schedules')).body[0]).toMatchObject({ lastStatus: 'failed' });
    });

    it('run-now answers 500 run_failed for a failed run and 502 delivery_failed for a failed delivery, and still records lastStatus', async () => {
        const { h, api } = await start();
        const failing = (await api('post', '/sales/schedules', schedule())).body;
        h.explorer.answer = () => ({ success: false, error: 'db down' } as never);
        const run = await api('post', `/sales/schedules/${failing.id}/run-now`);
        expect([run.status, run.body.code]).toEqual([500, 'run_failed']);
        expect(run.body.error).toMatch(/db down/);
        expect((await api('get', '/sales/schedules')).body[0]).toMatchObject({ lastStatus: 'failed' });

        h.explorer.answer = () => ({ columns: ['day', 'amount'], rows: [['2026-12-14T10:00:00Z', 10]] });
        const undelivered = (await api('post', '/sales/schedules', schedule({ name: 'Hooked', delivery: { kind: 'hook' } }))).body;
        const delivery = await api('post', `/sales/schedules/${undelivered.id}/run-now`);
        expect([delivery.status, delivery.body.code]).toEqual([502, 'delivery_failed']);
        expect(delivery.body.error).toMatch(/delivery hook/);
        expect((await api('get', '/sales/schedules')).body.find((x: { id: string }) => x.id === undelivered.id)).toMatchObject({ lastStatus: 'delivery_failed' });
    });

    it('hook delivery: the host gets the run, the files (bytes, signed links) and the schedule', async () => {
        const delivered: Array<{ run: ReportRun; files: DeliveredFile[]; schedule: ReportSchedule }> = [];
        const { h, api } = await start({ configure: (b) => b.useDelivery({ deliver: (run, files, schedule) => void delivered.push({ run, files, schedule }) }).publicBaseUrl('https://qcli.test') });
        const s = (await api('post', '/sales/schedules', schedule({ delivery: { kind: 'hook' } }))).body;
        expect((await request(h.cli.app).get('/api/v1/qcli/capabilities')).body.reports.delivery).toEqual(['hook']);
        await h.scheduler!.run(scheduleJobId(s.id));
        expect(delivered).toHaveLength(1);
        const [d] = delivered;
        expect(d.schedule.id).toBe(s.id);
        expect(d.files.map((f) => [f.format, f.name])).toEqual([['csv', 'sales-2026-12-19-1230.csv'], ['html', 'sales-2026-12-19-1230.html']]);
        expect(d.files[0].bytes.toString('utf8')).toContain('Day,Amount');
        expect(d.files[1].url).toMatch(/^https:\/\/qcli\.test\/api\/qcli\/reports\/files\//);
        // the link in the delivery works
        expect((await request(h.cli.app).get(d.files[1].url.replace('https://qcli.test', ''))).status).toBe(200);
    });

    it('a hook schedule without a registered hook fails the job (delivery_failed); delivery null only stores', async () => {
        const { h, api } = await start();
        const s = (await api('post', '/sales/schedules', schedule({ delivery: { kind: 'hook' } }))).body;
        await expect(h.scheduler!.run(scheduleJobId(s.id))).rejects.toThrow(/delivery hook/);
        expect((await api('get', '/sales/schedules')).body[0].lastStatus).toBe('delivery_failed');
        await api('put', `/sales/schedules/${s.id}`, { delivery: null });
        expect((await h.scheduler!.run(scheduleJobId(s.id))).status).toBe('completed');
    });

    describe('messaging delivery', () => {
        async function withMessaging(supports: boolean) {
            const p = new FakeProvider('p1');
            p.attachments = supports;
            const m = await startMessaging('memory', { configure: (b) => void b.addProvider(p, 10) });
            messagings.push(m);
            const service = m.plugin.service as any;
            const r = await start({ messaging: service, configure: (b) => void b.publicBaseUrl('https://qcli.test') });
            return { ...r, p, service };
        }

        it('attaches the files when the provider supports attachments (default template: subject, stats, file names)', async () => {
            const { h, api, p, service } = await withMessaging(true);
            const s = (await api('post', '/sales/schedules', schedule({ delivery: { kind: 'messaging', channel: 'email', to: ['ana@example.com'], attach: true } }))).body;
            expect((await request(h.cli.app).get('/api/v1/qcli/capabilities')).body.reports).toMatchObject({ delivery: ['messaging'], attachments: true });
            await h.scheduler!.run(scheduleJobId(s.id));
            await service.tick();
            expect(p.sent).toHaveLength(1);
            const sent = p.sent[0];
            expect(sent).toMatchObject({ channel: 'email', to: ['ana@example.com'], subject: 'Sales — 2026-12-19' });
            expect(sent.text).toContain('Total: 15');
            expect(sent.text).toContain('sales-2026-12-19-1230.csv');
            expect(sent.text).not.toContain('https://');
            expect((sent.attachments as any[]).map((a) => [a.name, a.contentType])).toEqual([['sales-2026-12-19-1230.csv', 'text/csv'], ['sales-2026-12-19-1230.html', 'text/html']]);
            expect(Buffer.from((sent.attachments as any[])[0].content, 'base64').toString('utf8')).toContain('2026-12-14T10:00:00Z,10');
        });

        it('sends signed links instead when the provider cannot send attachments, or attach is false', async () => {
            const { h, api, p, service } = await withMessaging(false);
            const s = (await api('post', '/sales/schedules', schedule({ delivery: { kind: 'messaging', channel: 'email', to: ['ana@example.com'], attach: true } }))).body;
            await h.scheduler!.run(scheduleJobId(s.id));
            await service.tick();
            const sent = p.sent[0];
            expect(sent.attachments ?? []).toHaveLength(0);
            const links = (sent.text!.match(/https:\/\/qcli\.test\/api\/qcli\/reports\/files\/\S+/g) ?? []);
            expect(links).toHaveLength(2);
            expect((await request(h.cli.app).get(links[0].replace('https://qcli.test', ''))).status).toBe(200);
        });

        it('user:<id> recipients go to the user, addresses to the addresses; a missing messaging plugin fails the delivery', async () => {
            const calls: any[] = [];
            const spy = { send: async (m: any) => void calls.push(m), supportsAttachments: () => false, registerTemplate: () => undefined };
            const { h, api } = await start({ messaging: spy });
            const s = (await api('post', '/sales/schedules', schedule({ delivery: { kind: 'messaging', channel: 'chat', to: ['user:u1', '@room', 'user:u2'], attach: false } }))).body;
            await h.scheduler!.run(scheduleJobId(s.id));
            expect(calls.map((c) => [c.channel, c.to, c.userId, c.template])).toEqual([['chat', ['@room'], undefined, 'reports.run.delivered'], ['chat', undefined, 'u1', 'reports.run.delivered'], ['chat', undefined, 'u2', 'reports.run.delivered']]);
            const none = await start();
            const s2 = (await none.api('post', '/sales/schedules', schedule({ delivery: { kind: 'messaging', channel: 'email', to: ['a@b.co'], attach: false } }))).body;
            await expect(none.h.scheduler!.run(scheduleJobId(s2.id))).rejects.toThrow(/messaging plugin/);
        });
    });

    it('split API and worker: only the process with background work registers the jobs; it reloads on reports.schedules.changed and on its timer', async () => {
        const store = new MemoryReportsStore();
        const apiH = await startReports('memory', { scheduler: true, configure: (b) => void b.useStore(store).background(false) });
        harnesses.push(apiH);
        const workerScheduler = new FakeScheduler();
        const worker = new CliReportsBuilder().useStore(store).useJobs(workerScheduler).useDataExplorer(new FakeExplorer()).setConsoleDir(false).build();
        await worker.ready;
        worker.setEventBus(apiH.cli.eventBus);
        const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
            const r = request(apiH.cli.app)[method](`${ADMIN}${path}`);
            return body ? r.send(body) : r;
        };
        await api('post', '/', sampleReport());
        const s = (await api('post', '/sales/schedules', schedule())).body;
        expect(apiH.scheduler!.jobs.size).toBe(0);
        await new Promise((r) => setTimeout(r, 20));
        expect([...workerScheduler.jobs.keys()]).toEqual([scheduleJobId(s.id)]);
        await api('delete', `/sales/schedules/${s.id}`);
        await new Promise((r) => setTimeout(r, 20));
        expect(workerScheduler.jobs.size).toBe(0);
        // a reload (the 5-minute timer does the same call) picks up a change made while no event arrived
        await store.saveSchedule({ ...(s as ReportSchedule), id: 'late' });
        await worker.service.syncJobs();
        expect([...workerScheduler.jobs.keys()]).toEqual([scheduleJobId('late')]);
        worker.dispose();
    });

    it('the cleanup also runs at start and drops the files of old runs (retention setting)', async () => {
        const { h, api } = await start({ settings: { runRetentionDays: 1 } });
        await api('get', '/sales/export?format=json');
        h.clock.now = new Date('2026-12-21T00:00:00.000Z');
        expect(await h.plugin.service.cleanup()).toBe(1);
        expect((await api('get', '/sales/runs')).body.total).toBe(0);
        expect(await h.plugin.service.cleanup()).toBe(0);
    });
});
