import { describe, it, expect } from 'vitest';
import { csvExporter, csvFileName, htmlExporter, jsonExporter, svgExporter, exportFileName, unzipStore, zipStore, crc32, renderMarkdown, runReport, ReportError, type ReportDefinition, type ReportRun } from '../../plugins/reports/index';

const NOW = Date.parse('2026-12-19T10:30:00Z');

const def: ReportDefinition = {
    id: 'ratebell.users',
    title: 'Users <report>',
    description: 'Who signs up',
    origin: 'code',
    version: 1,
    parameters: [{ key: 'range', label: 'Range', type: 'dateRange', default: 'last-7-days' }],
    datasets: [
        { id: 'signups', source: { kind: 'handler', handler: 'h' }, columns: [{ key: 'day', type: 'datetime', label: 'Day' }, { key: 'n', type: 'integer', label: 'Sign-ups' }, { key: 'secret', type: 'string', hidden: true }] },
        { id: 'plans', source: { kind: 'handler', handler: 'h' } },
    ],
    blocks: [
        { id: 'total', type: 'stat', dataset: 'signups', value: 'n', aggregate: 'sum', title: 'Total', compare: 'previous-period' },
        { id: 'trend', type: 'chart', dataset: 'signups', title: 'Sign-ups', width: 8, chart: { kind: 'line', x: 'day', bucket: 'day', series: [{ column: 'n' }] } },
        { id: 'plan', type: 'chart', dataset: 'plans', chart: { kind: 'donut', x: 'plan', series: [{ column: 'count' }] } },
        { id: 'table', type: 'table', dataset: 'plans', totals: ['count'], sort: { column: 'count', desc: true } },
        { id: 'note', type: 'text', markdown: '# Notes\n\nSee [the docs](https://example.com/docs) for **bold** and *italic* with `code` <script>alert(1)</script>.\n\n- one\n- two' },
    ],
};

async function run(): Promise<ReportRun> {
    return runReport({
        definition: def,
        now: NOW,
        maxRows: 100,
        timeoutMs: 5000,
        executeDataset: (ds) =>
            ds.id === 'signups'
                ? { columns: ['day', 'n', 'secret'], rows: [['2026-12-14T08:00:00Z', 3, 'x'], ['2026-12-16T08:00:00Z', 5, 'y']] }
                : { columns: ['plan', 'count'], rows: [['free', 10], ['pro, "plus"', 4], ['team', 2]] },
    });
}

describe('exporters', () => {
    it('file names are <report-id>-<yyyy-MM-dd-HHmm>.<ext> in the run time zone', async () => {
        const r = await run();
        expect(exportFileName(r, 'csv')).toBe('ratebell.users-2026-12-19-1030.csv');
        expect(exportFileName({ ...r, timeZone: 'Europe/Chisinau' }, 'html')).toBe('ratebell.users-2026-12-19-1230.html');
        expect(exportFileName(r, 'svg', 'trend')).toBe('ratebell.users-trend-2026-12-19-1030.svg');
        expect(csvFileName(r, {})).toBe('ratebell.users-2026-12-19-1030.zip');
        expect(csvFileName(r, { dataset: 'plans' })).toBe('ratebell.users-plans-2026-12-19-1030.csv');
    });

    describe('csv', () => {
        it('one dataset: BOM, header of labels, RFC 4180 quoting, hidden columns skipped', async () => {
            const r = await run();
            const text = (await csvExporter.export(r, def, { dataset: 'plans' })).toString('utf8');
            expect(text).toBe('﻿plan,count\r\nfree,10\r\n"pro, ""plus""",4\r\nteam,2\r\n');
            const signups = (await csvExporter.export(r, def, { dataset: 'signups' })).toString('utf8');
            expect(signups).toBe('﻿Day,Sign-ups\r\n2026-12-14T08:00:00Z,3\r\n2026-12-16T08:00:00Z,5\r\n');
        });

        it('semicolon separator', async () => {
            const r = await run();
            const text = (await csvExporter.export(r, def, { dataset: 'plans', separator: 'semicolon' })).toString('utf8');
            expect(text).toBe('﻿plan;count\r\nfree;10\r\n"pro, ""plus""";4\r\nteam;2\r\n');
        });

        it('every dataset: a zip with one CSV each', async () => {
            const r = await run();
            const files = unzipStore(await csvExporter.export(r, def, {}));
            expect(files.map((f) => f.name)).toEqual(['signups.csv', 'plans.csv']);
            expect(files[1].data.toString('utf8')).toContain('team,2');
            expect(csvExporter.describe!(r, {}).extension).toBe('zip');
        });

        it('rejects an unknown dataset and a bad separator', async () => {
            const r = await run();
            await expect(Promise.resolve().then(() => csvExporter.export(r, def, { dataset: 'nope' }))).rejects.toBeInstanceOf(ReportError);
            await expect(Promise.resolve().then(() => csvExporter.export(r, def, { dataset: 'plans', separator: 'tab' }))).rejects.toMatchObject({ code: 'invalid_parameter' });
        });
    });

    describe('zip', () => {
        it('round-trips files with the right CRC and UTF-8 names', () => {
            const files = [{ name: 'a.txt', data: Buffer.from('hello') }, { name: 'țară/日本.csv', data: Buffer.from('x,y\r\n1,2') }, { name: 'empty', data: Buffer.alloc(0) }];
            const out = unzipStore(zipStore(files));
            expect(out.map((f) => [f.name, f.data.toString()])).toEqual(files.map((f) => [f.name, f.data.toString()]));
            expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
        });
    });

    it('json is the run', async () => {
        const r = await run();
        expect(JSON.parse((await jsonExporter.export(r, def, {})).toString())).toEqual(JSON.parse(JSON.stringify(r)));
    });

    describe('html', () => {
        it('is one self-contained page: no http in any src/href, no external references', async () => {
            const html = (await htmlExporter.export(await run(), def, {})).toString('utf8');
            expect(html).not.toMatch(/(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\//i);
            expect(html).not.toMatch(/(?:src|href)\s*=/i);
            expect(html).not.toMatch(/<link\b|<script\b|@import|url\(/i);
            expect(html).not.toMatch(/xmlns/);
            expect(html.startsWith('<!doctype html>')).toBe(true);
        });

        it('shows the title, parameters, run time, stats, tables, charts and text', async () => {
            const html = (await htmlExporter.export(await run(), def, {})).toString('utf8');
            expect(html).toContain('<title>Users &lt;report&gt;</title>');
            expect(html).toContain('<h1>Users &lt;report&gt;</h1>');
            expect(html).toContain('<b>Range:</b>');
            expect(html).toContain('2026-12-19 10:30 (UTC)');
            expect(html).toContain('class="value">8<');
            expect((html.match(/<svg/g) ?? []).length).toBe(2);
            expect(html).toContain('<table>');
            expect(html).toContain('pro, &quot;plus&quot;');
            expect(html).toContain('<tfoot>');
            expect(html).toContain('>16<');
            expect(html).toContain('@media print');
            expect(html).toContain('grid-column:span 8');
            expect(html.indexOf('>free<')).toBeLessThan(html.indexOf('>team<'));
        });

        it('hides hidden columns in tables', async () => {
            const d: ReportDefinition = { ...def, blocks: [{ id: 'all', type: 'table', dataset: 'signups' }] };
            const html = (await htmlExporter.export(await run(), d, {})).toString('utf8');
            expect(html).toContain('Sign-ups');
            expect(html).not.toContain('>secret<');
            expect(html).not.toContain('>x<');
        });

        it('renders markdown safely: escaped HTML, links as text', async () => {
            const html = (await htmlExporter.export(await run(), def, {})).toString('utf8');
            expect(html).toContain('<h1>Notes</h1>');
            expect(html).toContain('<strong>bold</strong>');
            expect(html).toContain('<em>italic</em>');
            expect(html).toContain('<code>code</code>');
            expect(html).toContain('<li>one</li>');
            expect(html).toContain('the docs (https://example.com/docs)');
            expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
            expect(html).not.toContain('<script');
        });

        it('shows dataset errors and still renders', async () => {
            const r = await runReport({ definition: def, now: NOW, maxRows: 10, timeoutMs: 1000, executeDataset: (ds) => (ds.id === 'plans' ? Promise.reject(new Error('db down <x>')) : { columns: ['day', 'n', 'secret'], rows: [] }) });
            const html = (await htmlExporter.export(r, def, {})).toString('utf8');
            expect(html).toContain('db down &lt;x&gt;');
            expect(r.status).toBe('partial');
        });
    });

    describe('svg', () => {
        it('exports one chart block', async () => {
            const r = await run();
            const svg = (await svgExporter.export(r, def, { block: 'trend' })).toString('utf8');
            expect(svg.startsWith('<?xml')).toBe(true);
            expect(svg).toContain('<svg xmlns=');
            expect(svg).toContain('>Sign-ups</text>');
        });
        it('needs a block when there are several charts, and a chart block', async () => {
            const r = await run();
            await expect(Promise.resolve().then(() => svgExporter.export(r, def, {}))).rejects.toMatchObject({ code: 'invalid_parameter' });
            await expect(Promise.resolve().then(() => svgExporter.export(r, def, { block: 'table' }))).rejects.toMatchObject({ code: 'not_found' });
            await expect(Promise.resolve().then(() => svgExporter.export(r, def, { block: 'zzz' }))).rejects.toMatchObject({ code: 'not_found' });
        });
    });
});

describe('renderMarkdown', () => {
    it('handles paragraphs, ordered lists, fences and headings', () => {
        expect(renderMarkdown('a\nb\n\n1. x\n2. y\n\n```\n<b>\n```\n\n### H')).toBe('<p>a b</p>\n<ol><li>x</li><li>y</li></ol>\n<pre><code>&lt;b&gt;</code></pre>\n<h3>H</h3>');
    });
    it('does not treat intra-word underscores as emphasis', () => {
        expect(renderMarkdown('snake_case_name')).toBe('<p>snake_case_name</p>');
    });
});
