/**
 * THE CONTRACT, part 13: the last review rules (ports copy them). Store rules run on both stores; the column widths are checked on the SQL the migration writes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { changeOf } from '../../plugins/site/builder';
import { StoreConflictError } from '../../plugins/site/model';
import { siteMigrations } from '../../plugins/site/sql-store';
import { api, publish, startSite, STORES, PUBLIC, type Harness } from './site/site-test-helpers';

const docOf = (...blocks: unknown[]) => ({ version: 1, blocks });

describe.each(STORES)('site contract 13 (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async (configure?: Parameters<typeof startSite>[1] extends infer O ? (O extends { configure?: infer C } ? C : never) : never) => {
        h = await startSite(kind, { configure });
        return api(h);
    };

    it('13a an urlencoded body with more than 200 parameters is 413 too_large in the site\'s error shape (public form post)', async () => {
        const a = await start();
        const site = await a.site();
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const body = Array.from({ length: 201 }, (_, i) => `p${i}=1`).join('&');
        const res = await a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').send(body);
        expect([res.status, res.body.code]).toEqual([413, 'too_large']);
        expect(typeof res.body.error).toBe('string');
        const ok = await a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').send(Array.from({ length: 199 }, (_, i) => `p${i}=1`).join('&') + '&a=x');
        expect(ok.status).toBeLessThan(400);
    });

    it('13b the store refuses a move that leaves two pages of one parent with the same slug (StoreConflictError "page slug"), all or nothing; the API answers 409 slug_taken', async () => {
        const a = await start();
        const site = await a.site();
        const parent = await a.page(site.id, { title: 'P', slug: 'p' });
        const x1 = await a.page(site.id, { title: 'X', slug: 'x' });
        const x2 = await a.page(site.id, { title: 'X', slug: 'x', parentId: parent.id });
        const store = h.plugin.service.store;
        await expect(store.movePages([{ id: x2.id, parentId: x1.parentId ?? '', position: 5, touch: false }], new Date().toISOString(), null)).rejects.toMatchObject({ name: 'StoreConflictError', what: 'page slug' });
        expect((await store.getPage(x2.id))!.parentId).toBe(parent.id);
        const res = await a.post(`/pages/${x2.id}/move`, { parentId: null });
        expect([res.status, res.body.code]).toEqual([409, 'slug_taken']);
        // a move that does not collide is applied
        await store.movePages([{ id: x2.id, parentId: parent.id, position: 3, touch: false }], new Date().toISOString(), null);
        expect((await store.getPage(x2.id))!.position).toBe(3);
    });

    it('13d a conflict names the right thing: a page created with a slug that is taken is "page slug", with an id that exists "page"; a version number that exists is "version number", a duplicate file path "version file"', async () => {
        const a = await start();
        const site = await a.site();
        const page = await a.page(site.id, { title: 'A', slug: 'a' });
        const store = h.plugin.service.store;
        const stored = (await store.getPage(page.id))!;
        const slugTaken = { ...stored, id: '01ARZ3NDEKTSV4RRFFQ69G5FAA' };
        await expect(store.savePage(slugTaken, { create: true, keepRevisions: 5 })).rejects.toMatchObject({ what: 'page slug' });
        await expect(store.savePage({ ...stored, slug: 'other' }, { create: true, keepRevisions: 5 })).rejects.toMatchObject({ what: 'page' });
        const dup = await a.post(`/sites/${site.id}/pages`, { title: 'A', slug: 'a' });
        expect([dup.status, dup.body.code]).toEqual([409, 'slug_taken']);
        const versions = (await a.get(`/sites/${site.id}/versions`)).body;
        expect(versions.total).toBe(0);
        const base = (number: number, id: string) => ({
            siteId: site.id,
            version: { id, siteId: site.id, number, createdAt: new Date().toISOString(), createdBy: null, engineVersion: '1', routes: [], fileCount: 2, note: '' },
            files: [{ path: '/index', contentType: 'text/html', status: 200, content: 'x', etag: '"a"' }, { path: '/b', contentType: 'text/html', status: 200, content: 'x', etag: '"a"' }],
            publish: [], unpublish: [], redirectsToSave: [], redirectIdsToDelete: [], keepVersions: 20,
        });
        await store.commitPublish(base(1, '01ARZ3NDEKTSV4RRFFQ69G5FB1'));
        await expect(store.commitPublish(base(1, '01ARZ3NDEKTSV4RRFFQ69G5FB2'))).rejects.toMatchObject({ what: 'version number' });
        const twice = base(2, '01ARZ3NDEKTSV4RRFFQ69G5FB3');
        twice.files[1].path = '/index';
        await expect(store.commitPublish(twice)).rejects.toMatchObject({ what: 'version file' });
        expect(StoreConflictError).toBeDefined();
    });

    it('13f the site:changed event: kind and action come from the audit name `site.<kind>.<action>`; `site.publish` is kind site, action publish', async () => {
        for (const [event, kind, action] of [
            ['site.page.update', 'page', 'update'], ['site.page.move', 'page', 'move'], ['site.publish', 'site', 'publish'], ['site.site.create', 'site', 'create'], ['site.version.activate', 'version', 'activate'],
            ['site.submission.delete', 'submission', 'delete'], ['site.dataset.create', 'dataset', 'create'], ['other', 'site', 'other'],
        ]) expect(changeOf(event)).toEqual({ kind, action });
        const a = await start();
        const events: any[] = [];
        h.cli.eventBus.subscribe('site:changed', (e: any) => events.push(e.data ?? e));
        const site = await a.site();
        const page = await a.page(site.id, { title: 'P', slug: 'p' });
        await publish(a, site.id, [site.homePageId, page.id]);
        await new Promise((r) => setTimeout(r, 20));
        expect(events.map((e) => [e.kind, e.action])).toEqual(expect.arrayContaining([['site', 'create'], ['page', 'create'], ['site', 'publish']]));
        expect(events.every((e) => typeof e.siteId === 'string' && e.siteId)).toBe(true);
    });

    it('13g a form field named id or createdAt may not be a public field (400 on publicFields); the collection always has the submission\'s id as key', async () => {
        const a = await start();
        const site = await a.site();
        const fields = [{ name: 'id', label: 'Id', type: 'text' }, { name: 'who', label: 'Who', type: 'text' }];
        for (const publicFields of [['id'], ['createdAt'], ['who', 'id']]) {
            const res = await a.post(`/sites/${site.id}/forms`, { name: 'F', fields, publicFields });
            expect([publicFields.join(), res.status, res.body.field]).toEqual([publicFields.join(), 400, 'publicFields']);
        }
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields, publicFields: ['who'] })).body;
        expect(form.publicFields).toEqual(['who']);
        const coll = (await a.get(`/sites/${site.id}/data/collections`)).body.items.find((c: any) => c.source === 'forms');
        expect(coll.keyField).toBe('id');
        expect(coll.fields.map((f: any) => f.name)).toEqual(['who', 'id', 'createdAt']);
        expect((await a.post(`/sites/${site.id}/forms`, { name: 'F', fields, publicFields: ['createdAt'] })).body.field).toBe('publicFields');
        const updated = await a.put(`/forms/${form.id}`, { publicFields: ['id'] });
        expect([updated.status, updated.body.field]).toEqual([400, 'publicFields']);
    });
});

describe('site contract 13c: column widths of the SQL tables', () => {
    it('13c ContentType, ETag and Language are 100 wide (a content type is up to 100 characters, an ETag is 34, a language tag 35) on PostgreSQL, MySQL and SQL Server; no other column is narrower than its validation limit', async () => {
        for (const dialect of ['postgres', 'mysql', 'mssql'] as const) {
            const sql: string[] = [];
            const session = { dialect, query: async () => [], exec: async (s: string) => void sql.push(s) };
            const steps = await siteMigrations().load();
            for (const step of steps) await step.up(session as any);
            const ddl = sql.join('\n');
            const width = dialect === 'mssql' ? 'nvarchar(100)' : 'varchar(100)';
            for (const column of ['ContentType', 'ETag', 'Language']) {
                const matches = [...ddl.matchAll(new RegExp(`["\`\\[]?${column}["\`\\]]? ([a-z]+\\(\\d+\\))`, 'g'))].map((m) => m[1]);
                expect([dialect, column, matches.length > 0, matches.every((m) => m === width)]).toEqual([dialect, column, true, true]);
            }
            // identifiers: the column of an id is 32 wide and ids (data sets 1-32) fit it
            expect(ddl).toMatch(/Id["`\]]? (n?varchar)\(32\)/);
        }
    });
});
