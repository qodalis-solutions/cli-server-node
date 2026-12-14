/** Second review round: job search by tag, restore keeping status, source jobs paused/removed, ids, comment sort. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { CliJobsBuilder } from '../../plugins/jobs/cli-jobs-builder';
import { ADMIN, PUBLIC, STORES, sleep, startContent, type Harness } from './content/content-test-helpers';

const harnesses: Harness[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
    while (stops.length) await stops.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe('jobs search', () => {
    it('matches id, name, description, group and tags, ignoring case; group is case-insensitive', async () => {
        const jobs = new CliJobsBuilder()
            .addJob({ executeAsync: async () => {} }, { name: 'rates', description: 'Fetch', group: 'Finance', tags: ['Bank', 'daily'], interval: '999s' })
            .addJob({ executeAsync: async () => {} }, { name: 'news', group: 'Content', tags: ['feed'], interval: '999s' })
            .build();
        stops.push(() => jobs.scheduler.stop());
        const express = (await import('express')).default;
        const app = express();
        app.use(jobs.prefix, jobs.router);
        const names = async (q: string) => (await request(app).get(`/api/v1/qcli/jobs/stats?${q}`)).body.jobs.map((j: any) => j.jobName).sort();
        const ids = Object.fromEntries(jobs.scheduler.getAll().map((j) => [j.name, j.id]));
        for (const id of Object.values(ids)) {
            await (jobs.scheduler as any)._storage.saveExecution({ id: `e-${id}`, jobId: id, jobName: id, status: 'completed', startedAt: new Date().toISOString(), logs: [] });
        }
        expect(await names('search=BANK')).toEqual(['rates']);
        expect(await names('search=feed')).toEqual(['news']);
        expect(await names('search=daily&group=finance')).toEqual(['rates']);
        expect(await names('group=CONTENT')).toEqual(['news']);
    });
});

describe.each(STORES)('review round 2 (%s)', (kind) => {
    it('restoring a revision brings back the content, categories, tags and terms but keeps the status and schedule', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const api = (m: 'post' | 'put', p: string, b?: object) => request(h.cli.app)[m](`${ADMIN}${p}`).send(b);
        const cat = (await api('post', '/categories', { name: 'C' })).body;
        const a = (await api('post', '/articles', { kind: 'article', title: 'V1', body: 'one', tags: ['a'], terms: { x: ['1'] }, categories: [cat.id] })).body;
        await api('put', `/articles/${a.id}`, { status: 'published' });
        const published = (await request(h.cli.app).get(`${ADMIN}/articles/${a.id}`)).body;
        await api('put', `/articles/${a.id}`, { title: 'V2', body: 'two', tags: ['b'], terms: { y: ['2'] }, categories: [] });
        const restored = (await api('post', `/articles/${a.id}/revisions/1/restore`)).body;
        expect(restored).toMatchObject({ title: 'V1', body: 'one', tags: ['a'], terms: { x: ['1'] }, categories: [cat.id], status: 'published', publishedAt: published.publishedAt, revision: 4 });
        // a scheduled article stays scheduled with its time
        const at = new Date(h.clock.now.getTime() + 86_400_000).toISOString();
        const s = (await api('post', '/articles', { kind: 'article', title: 'S1', body: 'x', status: 'scheduled', publishAt: at })).body;
        await api('put', `/articles/${s.id}`, { body: 'y', status: 'draft', publishAt: null });
        await api('put', `/articles/${s.id}`, { status: 'scheduled', publishAt: at });
        const back = (await api('post', `/articles/${s.id}/revisions/1/restore`)).body;
        expect(back).toMatchObject({ body: 'x', status: 'scheduled', publishAt: at });
    });

    it('every entity gets an uppercase ULID', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const ulid = /^[0-9A-HJKMNP-TV-Z]{26}$/;
        const api = (m: 'post' | 'put', p: string, b?: object) => request(h.cli.app)[m](`${ADMIN}${p}`).send(b);
        const art = (await api('post', '/articles', { kind: 'article', title: 'Ids', status: 'published' })).body;
        const cat = (await api('post', '/categories', { name: 'Ids' })).body;
        const src = (await api('post', '/sources', { name: 'Ids', feedUrl: 'https://f.example/x.xml' })).body;
        await api('put', '/settings', { allowGuests: true });
        const com = (await request(h.cli.app).post(`${PUBLIC}/articles/${art.slug}/comments`).send({ body: 'x', authorName: 'g' })).body;
        for (const id of [art.id, cat.id, src.id, com.id]) expect(id).toMatch(ulid);
    });

    it('comments sort: newest (default) or reported (most reports first, then oldest); anything else is 400', async () => {
        const h = await startContent(kind);
        harnesses.push(h);
        const art = (await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 'Sort', status: 'published' })).body;
        await request(h.cli.app).put(`${ADMIN}/settings`).send({ allowGuests: true, autoApproveUsers: true, reportThreshold: 100 });
        const ids: string[] = [];
        for (const n of ['a', 'b', 'c', 'd']) {
            h.clock.now = new Date(h.clock.now.getTime() + 1000);
            ids.push((await request(h.cli.app).post(`${PUBLIC}/articles/${art.slug}/comments`).send({ body: n, authorName: n })).body.id);
        }
        // approve all, then report c twice (two addresses) and b once
        await request(h.cli.app).post(`${ADMIN}/comments/bulk`).send({ ids, action: 'approve' });
        const report = (id: string, ip: string) => h.plugin.service.reportComment(id, { reason: 'x' }, { signedIn: false, can: () => true, ip });
        await report(ids[2], '1.1.1.1');
        await report(ids[2], '2.2.2.2');
        await report(ids[1], '1.1.1.1');
        const bodies = async (q: string) => (await request(h.cli.app).get(`${ADMIN}/comments?${q}`)).body.items.map((c: any) => c.body);
        expect(await bodies('')).toEqual(['d', 'c', 'b', 'a']);
        expect(await bodies('sort=newest')).toEqual(['d', 'c', 'b', 'a']);
        expect(await bodies('sort=reported')).toEqual(['c', 'b', 'a', 'd']);
        expect(await bodies('sort=reported&size=2&page=2')).toEqual(['a', 'd']);
        expect((await request(h.cli.app).get(`${ADMIN}/comments?sort=oldest`)).body.field).toBe('sort');
    });

    it("a disabled source's job is paused, resumed when enabled, and removed with the source", async () => {
        const jobs = new CliJobsBuilder().build();
        stops.push(() => jobs.scheduler.stop());
        const h = await startContent(kind, { jobs: jobs.scheduler as any, configure: (b) => b.addSource({ id: 'off', feedUrl: 'https://f.example/off.xml', enabled: false }).addSource({ id: 'on', feedUrl: 'https://f.example/on.xml' }) });
        harnesses.push(h);
        const status = (id: string) => jobs.scheduler.get(`content-import:${id}`)?.status;
        await sleep(20);
        expect([status('off'), status('on')]).toEqual(['paused', 'active']);
        const api = (m: 'post' | 'put' | 'delete', p: string, b?: object) => request(h.cli.app)[m](`${ADMIN}${p}`).send(b);
        await api('put', '/sources/off', { enabled: true });
        await sleep(20);
        expect(status('off')).toBe('active');
        await api('put', '/sources/off', { enabled: false });
        await sleep(20);
        expect(status('off')).toBe('paused');
        // a source made disabled in the Console
        await api('post', '/sources', { id: 'made', name: 'M', feedUrl: 'https://f.example/m.xml', enabled: false });
        await sleep(20);
        expect(status('made')).toBe('paused');
        expect((await api('delete', '/sources/made')).status).toBe(204);
        expect(status('made')).toBeUndefined();
        // and the same id may be created again
        await api('post', '/sources', { id: 'made', name: 'M', feedUrl: 'https://f.example/m.xml' });
        expect(status('made')).toBe('active');
    });
});
