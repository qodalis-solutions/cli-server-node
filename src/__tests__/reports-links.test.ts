/** Download links are absolute without `publicBaseUrl`: built from the request's origin (API, terminal, MCP); scheduled deliveries need the setting. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { scheduleJobId } from '../../plugins/reports/index';
import { startMessaging, FakeProvider, type Harness as MessagingHarness } from './messaging/messaging-test-helpers';
import { ADMIN, MCP, startReports, sampleReport, type Harness } from './reports/reports-test-helpers';
import { runCommand } from './command-test-helpers';

// These tests send domain Host headers to servers without sign-in: they accept every host name (the host rule has its own tests in allowed-hosts.test.ts)
process.env.QCLI_ALLOWED_HOSTS = '*';


const harnesses: Harness[] = [];
const messagings: MessagingHarness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
    while (messagings.length) await messagings.pop()!.dispose();
});

async function start(options: Parameters<typeof startReports>[1] = {}) {
    const h = await startReports('memory', options);
    harnesses.push(h);
    await request(h.cli.app).post(ADMIN).send(sampleReport());
    return h;
}

async function makeLink(h: Harness, headers: Record<string, string> = {}) {
    await request(h.cli.app).get(`${ADMIN}/sales/export?format=csv`);
    const runId = (await request(h.cli.app).get(`${ADMIN}/sales/runs`)).body.items[0].id;
    return (await request(h.cli.app).post(`${ADMIN}/sales/runs/${runId}/link`).set(headers).send({ format: 'csv' })).body.url as string;
}

describe('absolute download links', () => {
    it('the API builds the link from the request: its scheme and host, and the link works', async () => {
        const h = await start();
        const url = await makeLink(h, { Host: 'qcli.example.com:8443' });
        expect(url).toMatch(/^http:\/\/qcli\.example\.com:8443\/api\/qcli\/reports\/files\/[\w.-]+$/);
        const local = await makeLink(h);
        expect(local).toMatch(/^http:\/\/(127\.0\.0\.1|\[::1\]):\d+\/api\/qcli\/reports\/files\//);
        expect((await request(h.cli.app).get(new URL(local).pathname)).status).toBe(200);
    });

    it('honours the server\'s trust proxy setting, like other absolute URLs', async () => {
        const trusted = await start({ server: { trustProxy: 1 } });
        expect(await makeLink(trusted, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'cli.example.com' })).toMatch(/^https:\/\/cli\.example\.com\/api\/qcli\/reports\/files\//);
        const untrusted = await start();
        expect(await makeLink(untrusted, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'evil.example.com' })).not.toContain('evil.example.com');
    });

    it('drops the default port from the origin', async () => {
        const h = await start({ server: { trustProxy: 1 } });
        expect(await makeLink(h, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'cli.example.com:443' })).toMatch(/^https:\/\/cli\.example\.com\/api/);
        expect(await makeLink(h, { 'X-Forwarded-Proto': 'http', 'X-Forwarded-Host': 'cli.example.com:80' })).toMatch(/^http:\/\/cli\.example\.com\/api/);
        expect(await makeLink(h, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'cli.example.com:8443' })).toMatch(/^https:\/\/cli\.example\.com:8443\/api/);
    });

    it('publicBaseUrl wins over the request', async () => {
        const h = await start({ configure: (b) => void b.publicBaseUrl('https://public.example.com/') });
        expect(await makeLink(h, { Host: 'internal:8047' })).toMatch(/^https:\/\/public\.example\.com\/api\/qcli\/reports\/files\//);
    });

    it('terminal export and MCP export answer absolute links too', async () => {
        const h = await start({ server: { mcp: true, trustProxy: 1 } });
        const cmd = await runCommand(h.cli, 'reports export sales --format csv --dataset daily', undefined, { outputVersion: 2, headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'cli.example.com' } });
        const link = cmd.body.outputs.find((o: any) => o.type === 'link');
        expect(link.url).toMatch(/^https:\/\/cli\.example\.com\/api\/qcli\/reports\/files\//);
        const rpc = await request(h.cli.app).post(MCP).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream').set('X-Forwarded-Proto', 'https').set('X-Forwarded-Host', 'cli.example.com').send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'reports_export', arguments: { id: 'sales', format: 'csv', dataset: 'daily' } } });
        expect(rpc.body.result.structuredContent.url).toMatch(/^https:\/\/cli\.example\.com\/api\/qcli\/reports\/files\//);
    });
});

describe('scheduled delivery without publicBaseUrl', () => {
    async function withMessaging(supports: boolean) {
        const p = new FakeProvider('p1');
        p.attachments = supports;
        const m = await startMessaging('memory', { configure: (b) => void b.addProvider(p, 10) });
        messagings.push(m);
        const warnings: string[] = [];
        const h = await start({ scheduler: true, messaging: m.plugin.service as any, configure: (b) => void b.setLogger({ warn: (x) => void warnings.push(x) }) });
        const s = (await request(h.cli.app).post(`${ADMIN}/sales/schedules`).send({ name: 'W', cron: '0 9 * * 1', formats: ['csv'], delivery: { kind: 'messaging', channel: 'email', to: ['a@b.co'], attach: true } })).body;
        return { h, p, s, warnings, service: m.plugin.service as any };
    }

    it('attaches the files when the provider can, with no warning', async () => {
        const { h, p, s, warnings, service } = await withMessaging(true);
        await h.scheduler!.run(scheduleJobId(s.id));
        await service.tick();
        expect(p.sent[0].attachments).toHaveLength(1);
        expect(warnings).toEqual([]);
    });

    it('otherwise sends the text without links and warns once', async () => {
        const { h, p, s, warnings, service } = await withMessaging(false);
        await h.scheduler!.run(scheduleJobId(s.id));
        await h.scheduler!.run(scheduleJobId(s.id));
        await service.tick();
        expect(p.sent).toHaveLength(2);
        for (const sent of p.sent) {
            expect(sent.text).toContain('sales-2026-12-19-1030.csv');
            expect(sent.text).not.toMatch(/https?:|\/api\/qcli/);
        }
        expect(warnings.filter((w) => w.includes('publicBaseUrl'))).toHaveLength(1);
    });
});
