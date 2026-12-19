/** A stat is formatted like the Console does: block format over column format, the column's decimals and currency (or the currency column's first row). */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { htmlExporter, runReport, scheduleJobId, type ReportDefinition } from '../../plugins/reports/index';
import { startMessaging, FakeProvider, type Harness as MessagingHarness } from './messaging/messaging-test-helpers';
import { ADMIN, sampleReport, startReports, type Harness } from './reports/reports-test-helpers';

const def: ReportDefinition = {
    id: 'money',
    title: 'Money',
    origin: 'code',
    version: 1,
    parameters: [],
    datasets: [
        { id: 'd', source: { provider: 'code', source: 'h' }, columns: [{ key: 'amount', type: 'number', format: 'currency', currency: 'EUR' }, { key: 'usd', type: 'number', format: 'currency', currencyColumn: 'cur' }, { key: 'cur', type: 'string' }] },
    ],
    blocks: [
        { id: 'eur', type: 'stat', dataset: 'd', value: 'amount', aggregate: 'sum', title: 'EUR' },
        { id: 'byrow', type: 'stat', dataset: 'd', value: 'usd', aggregate: 'sum', title: 'ByRow' },
        { id: 'pct', type: 'stat', dataset: 'd', value: 'amount', aggregate: 'first', title: 'Pct', format: 'percent' },
    ],
};

describe('stat formatting', () => {
    it('the HTML export shows the currency of the stat column or of its currency column', async () => {
        const run = await runReport({ definition: def, now: Date.parse('2026-12-19T10:30:00Z'), maxRows: 100, timeoutMs: 5000, executeDataset: () => ({ columns: ['amount', 'usd', 'cur'], rows: [[11692.35, 5, 'USD']] }) });
        const html = (await htmlExporter.export(run, def, {})).toString('utf8');
        expect(html).toContain('11,692.35 EUR');
        expect(html).toContain('5.00 USD');
        expect(html).toContain('11,692.4%');
    });

    describe('messaging delivery', () => {
        const harnesses: Harness[] = [];
        const messagings: MessagingHarness[] = [];
        afterEach(async () => {
            while (harnesses.length) await harnesses.pop()!.dispose();
            while (messagings.length) await messagings.pop()!.dispose();
        });

        it('the message shows the currency of the stat', async () => {
            const p = new FakeProvider('p1');
            const m = await startMessaging('memory', { configure: (b) => void b.addProvider(p, 10) });
            messagings.push(m);
            const service = m.plugin.service as any;
            const h = await startReports('memory', { scheduler: true, messaging: service });
            harnesses.push(h);
            h.explorer.answer = () => ({ columns: ['day', 'amount'], rows: [['2026-12-14T10:00:00Z', 11692.35]] });
            const api = (method: 'post', path: string, body: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
            await api('post', '/', sampleReport({ datasets: [{ id: 'daily', source: { provider: 'data-explorer', source: 'main', query: 'select day, amount from sales' }, columns: [{ key: 'day', type: 'datetime' }, { key: 'amount', type: 'number', format: 'currency', currency: 'EUR' }] }] }));
            const s = (await api('post', '/sales/schedules', { name: 'W', cron: '0 9 * * 1', timeZone: 'UTC', params: {}, formats: ['csv'], delivery: { kind: 'messaging', channel: 'email', to: ['a@b.co'], attach: false } })).body;
            await h.scheduler!.run(scheduleJobId(s.id));
            await service.tick();
            expect(p.sent[0].text).toContain('Total: 11,692.35 EUR');
            expect(p.sent[0].html).toContain('<b>11,692.35 EUR</b>');
        });
    });
});
