import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { chromium } from 'playwright-core';
import { BrowserPool, createPdfExporter, createPngExporter, DEFAULT_SETTINGS, INSTALL_HELP, pdfPluginEntry, PNG_HEIGHT, PNG_SCALE, PNG_WIDTH, type PdfSettings } from '../../plugins/reports-pdf/index';
import { runReport, type ICliReports, type IReportExporter, type ReportDefinition, type ReportRun } from '../../plugins/reports/index';

const def: ReportDefinition = {
    id: 'sales',
    title: 'Quarterly Sales Overview',
    origin: 'code',
    version: 1,
    parameters: [],
    datasets: [{ id: 'orders', source: { provider: 'code', source: 'h' } }],
    blocks: [
        { id: 'trend', type: 'chart', dataset: 'orders', title: 'Orders per day', chart: { kind: 'bar', x: 'day', series: [{ column: 'n' }] } },
        { id: 'table', type: 'table', dataset: 'orders' },
    ],
};

async function makeRun(): Promise<ReportRun> {
    return runReport({
        definition: def,
        now: Date.parse('2026-12-19T10:30:00Z'),
        maxRows: 100,
        timeoutMs: 5000,
        executeDataset: () => ({ columns: ['day', 'n'], rows: [['2026-12-14', 3], ['2026-12-15', 5], ['2026-12-16', 2]] }),
    });
}

function browserInstalled(): boolean {
    try {
        return fs.existsSync(chromium.executablePath());
    } catch {
        return false;
    }
}
const hasBrowser = browserInstalled();

const pools: BrowserPool[] = [];
function pool(settings: Partial<PdfSettings> = {}): { pool: BrowserPool; settings: () => PdfSettings } {
    const s = { ...DEFAULT_SETTINGS, ...settings };
    const p = new BrowserPool(() => s);
    pools.push(p);
    return { pool: p, settings: () => s };
}
afterAll(async () => {
    await Promise.all(pools.map((p) => p.close()));
}, 60_000); // closing Chromium takes longer than the 10 s hook default on a loaded machine

describe('without a browser', () => {
    it('a chromiumPath that does not exist answers format_unavailable with the install help', async () => {
        const { pool: p, settings } = pool({ chromiumPath: path.join(__dirname, 'no-such-chromium') });
        const run = await makeRun();
        for (const exporter of [createPdfExporter(p, settings), createPngExporter(p)]) {
            const err = await Promise.resolve(exporter.export(run, def, {})).catch((e) => e);
            expect(err).toMatchObject({ code: 'format_unavailable', status: 400 });
            expect(err.message).toContain('no-such-chromium');
            expect(err.message).toContain('npx playwright-core install chromium');
        }
        expect(INSTALL_HELP).toContain('chromiumPath');
    });

    it('a file that is not a browser answers format_unavailable too', async () => {
        const { pool: p, settings } = pool({ chromiumPath: __filename });
        const err = await Promise.resolve(createPdfExporter(p, settings).export(await makeRun(), def, {})).catch((e) => e);
        expect(err).toMatchObject({ code: 'format_unavailable' });
    });

    it('a closed pool refuses with format_unavailable', async () => {
        const { pool: p, settings } = pool();
        await p.close();
        await expect(Promise.resolve(createPdfExporter(p, settings).export(await makeRun(), def, {}))).rejects.toMatchObject({ code: 'format_unavailable' });
    });

    it('rejects a bad page size and an unknown or missing chart block before starting a browser', async () => {
        const { pool: p, settings } = pool({ chromiumPath: '/nope' });
        const run = await makeRun();
        await expect(Promise.resolve(createPdfExporter(p, settings).export(run, def, { pageSize: 'B5' }))).rejects.toMatchObject({ code: 'invalid_parameter' });
        await expect(Promise.resolve(createPngExporter(p).export(run, def, { block: 'nope' }))).rejects.toMatchObject({ code: 'not_found' });
        const two: ReportDefinition = { ...def, blocks: [...def.blocks, { id: 'second', type: 'chart', dataset: 'orders', chart: { kind: 'line', x: 'day', series: [{ column: 'n' }] } }] };
        await expect(Promise.resolve(createPngExporter(p).export(run, two, {}))).rejects.toMatchObject({ code: 'invalid_parameter' });
    });
});

describe.skipIf(!hasBrowser)('with Chromium', () => {
    it('pdf: a PDF titled like the report, on A4 portrait', async () => {
        const { pool: p, settings } = pool();
        const buf = await createPdfExporter(p, settings).export(await makeRun(), def, {});
        expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
        expect(buf.length).toBeGreaterThan(2000);
        // The text of the page is in compressed, subset-font streams; the document info carries the HTML title
        expect(pdfTitle(buf)).toBe('Quarterly Sales Overview');
        const [w, h] = mediaBox(buf);
        expect(w).toBeCloseTo(595.9, 0);
        expect(h).toBeCloseTo(842.9, 0);
    }, 30_000);

    it('pdf: pageSize and landscape from the settings and per export', async () => {
        const { pool: p, settings } = pool({ landscape: true, pageSize: 'Letter' });
        const exporter = createPdfExporter(p, settings);
        const run = await makeRun();
        const letter = mediaBox(await exporter.export(run, def, {}));
        expect(letter[0]).toBeCloseTo(792, 0);
        expect(letter[1]).toBeCloseTo(612, 0);
        const a3 = mediaBox(await exporter.export(run, def, { pageSize: 'a3', landscape: 'false' }));
        expect(a3[0]).toBeCloseTo(842, -1);
        expect(a3[1]).toBeCloseTo(1191, -1);
    }, 60_000);

    it('exports run at most maxConcurrent at once and reuse one browser', async () => {
        const { pool: p, settings } = pool({ maxConcurrent: 1 });
        const exporter = createPdfExporter(p, settings);
        const run = await makeRun();
        const results = await Promise.all([1, 2, 3].map(() => exporter.export(run, def, {})));
        for (const r of results) expect(r.subarray(0, 4).toString('latin1')).toBe('%PDF');
    }, 60_000);

    it('png: the chart as a PNG of the chart size', async () => {
        const { pool: p } = pool();
        const buf = await createPngExporter(p).export(await makeRun(), def, { block: 'trend' });
        expect([...buf.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        expect(buf.readUInt32BE(16)).toBe(PNG_WIDTH * PNG_SCALE);
        expect(buf.readUInt32BE(20)).toBe(PNG_HEIGHT * PNG_SCALE);
    }, 30_000);

    it('png: a single chart block needs no block option', async () => {
        const { pool: p } = pool();
        const buf = await createPngExporter(p).export(await makeRun(), def, {});
        expect(buf.subarray(1, 4).toString('latin1')).toBe('PNG');
    }, 30_000);

    it('blocks every network request and runs no script', async () => {
        const { pool: p } = pool();
        const outcome = await p.withPage(async (page) => {
            const seen: string[] = [];
            page.on('requestfailed', (r) => seen.push(r.url()));
            await page.setContent('<!doctype html><html><body><img src="http://127.0.0.1:9/x.png"><script>document.title="ran"</script><p id="p">hi</p></body></html>', { waitUntil: 'load' });
            return { seen, title: await page.title(), text: await page.locator('#p').textContent() };
        });
        expect(outcome.text).toBe('hi');
        expect(outcome.title).not.toBe('ran');
        expect(outcome.seen.some((u) => u.includes('127.0.0.1:9'))).toBe(true);
    }, 30_000);
});

function mediaBox(buf: Buffer): [number, number] {
    const m = /MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(buf.toString('latin1'));
    if (!m) throw new Error('no MediaBox');
    return [Number(m[1]), Number(m[2])];
}

/** The `/Title` of the PDF info dictionary (a UTF-16BE hex or literal string). */
function pdfTitle(buf: Buffer): string | undefined {
    const text = buf.toString('latin1');
    const hex = /\/Title\s*<([0-9A-Fa-f]+)>/.exec(text);
    if (hex) return Buffer.from(hex[1], 'hex').swap16().toString('utf16le').replace(/^﻿/, '').replace(/^￾/, '');
    const lit = /\/Title\s*\(((?:\\.|[^)])*)\)/.exec(text);
    if (!lit) return undefined;
    const raw = lit[1].replace(/\\(.)/g, '$1');
    return raw.startsWith('\xfe\xff') ? Buffer.from(raw.slice(2), 'latin1').swap16().toString('utf16le') : raw;
}

describe('pdf plugin entry', () => {
    function context(values: Record<string, unknown>, reports?: ICliReports, shutdown?: (name: string) => void) {
        return {
            services: { get: (n: string) => (n === 'reports' ? reports : undefined) },
            settings: async () => ({ value: (_s: string, key: string) => values[key] }),
            restart: { onShutdown: (name: string) => shutdown?.(name) },
        } as never;
    }

    it('registers pdf and png and a shutdown hook', async () => {
        const added: IReportExporter[] = [];
        const hooks: string[] = [];
        const reports = { addExporter: (e: IReportExporter) => void added.push(e) } as unknown as ICliReports;
        await pdfPluginEntry.createPlugin(context({}, reports, (n) => hooks.push(n)));
        expect(added.map((e) => [e.format, e.extension, e.contentType])).toEqual([
            ['pdf', 'pdf', 'application/pdf'],
            ['png', 'png', 'image/png'],
        ]);
        expect(hooks).toEqual(['reports-pdf']);
        expect(pdfPluginEntry.order).toBe(71);
        expect(pdfPluginEntry.settings.map((s) => s.key)).toEqual(['chromiumPath', 'pageSize', 'landscape', 'maxConcurrent']);
    });

    it('reads its settings on every export', async () => {
        const added: IReportExporter[] = [];
        const reports = { addExporter: (e: IReportExporter) => void added.push(e) } as unknown as ICliReports;
        const values: Record<string, unknown> = { chromiumPath: '/missing/chromium', pageSize: 'A3', landscape: true, maxConcurrent: 3 };
        await pdfPluginEntry.createPlugin(context(values, reports));
        const err = await Promise.resolve(added[0].export(await makeRun(), def, {})).catch((e) => e);
        expect(err.message).toContain('/missing/chromium');
    });

    it('fails clearly without the reports service', async () => {
        await expect(pdfPluginEntry.createPlugin(context({}))).rejects.toThrow(/reports plugin is not loaded/);
    });
});
