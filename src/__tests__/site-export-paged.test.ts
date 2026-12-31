/** The submissions export reads the form in pages (never all of it at once), oldest first, with no row twice and none missed. */
import { afterEach, describe, expect, it } from 'vitest';
import { EXPORT_PAGE } from '../../plugins/site/service';
import { STORES, api, startSite, type Harness } from './site/site-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe.each(STORES)('the submissions export (%s store)', (kind) => {
    it('reads pages of at most EXPORT_PAGE rows after the last one seen, never loads them all, and the CSV has every row once, oldest first', async () => {
        const h = await startSite(kind, { server: { allowedHosts: ['*'] } });
        harnesses.push(h);
        const a = api(h);
        const site = await a.site({ name: 'Shop', pathPrefix: '' });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'who', label: 'Who', type: 'text' }] })).body;
        const store = h.plugin.service.store as any;
        const total = EXPORT_PAGE * 2 + 37;
        for (let i = 0; i < total; i++) {
            // two rows share a second on purpose: the position is (createdAt, id)
            const at = new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(i / 2))).toISOString();
            await store.saveSubmission({ id: `S${String(i).padStart(6, '0')}`, formId: form.id, siteId: site.id, createdAt: at, data: { who: `n${i}` }, pagePath: '', ipHash: '', status: 'new' });
        }
        const takes: number[] = [];
        const realAfter = store.submissionsAfter.bind(store);
        store.submissionsAfter = (...args: unknown[]) => (takes.push(args[2] as number), realAfter(...args));
        let all = 0;
        const realAll = store.allSubmissions.bind(store);
        store.allSubmissions = (...args: unknown[]) => (all++, realAll(...args));
        const res = await a.agent.get(`/api/v1/qd/site/forms/${form.id}/submissions/export`);
        expect(res.status).toBe(200);
        const lines = res.text.split('\r\n').filter(Boolean);
        expect(lines).toHaveLength(total + 1);
        expect(lines.slice(1).map((l) => l.split(',')[0])).toEqual(Array.from({ length: total }, (_, i) => `S${String(i).padStart(6, '0')}`));
        expect(all).toBe(0);
        expect(takes.length).toBe(3);
        expect(Math.max(...takes)).toBe(EXPORT_PAGE);
    }, 120000);

    it('a refused caller still gets a plain error (nothing is sent before the first page is read)', async () => {
        const h = await startSite(kind, { server: { allowedHosts: ['*'] } });
        harnesses.push(h);
        const a = api(h);
        expect((await a.agent.get('/api/v1/qd/site/forms/nope/submissions/export')).status).toBe(404);
    });
});
