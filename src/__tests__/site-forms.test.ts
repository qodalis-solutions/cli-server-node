/** Forms and submissions: definitions, the public post (honeypot, rate limit, validation, 303 targets, JSON mode), moderation, CSV, retention, notifications. */
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN, PUBLIC, api, doc, formBlock, publish, startSite, STORES, type Harness } from './site/site-test-helpers';

describe.each(STORES)('site: forms (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const FIELDS = [
        { name: 'name', label: 'Name', type: 'text', required: true },
        { name: 'email', label: 'Email', type: 'email', required: true },
        { name: 'topic', label: 'Topic', type: 'select', required: false, options: ['Sales', 'Support'] },
        { name: 'message', label: 'Message', type: 'textarea', required: false },
        { name: 'news', label: 'Newsletter', type: 'checkbox', required: false },
    ];
    const start = async (configure?: Parameters<typeof startSite>[1], formBody: Record<string, unknown> = {}) => {
        h = await startSite(kind, configure);
        const a = api(h);
        const site = await a.site();
        const created = await a.post(`/sites/${site.id}/forms`, { name: 'Contact', fields: FIELDS, notify: true, ...formBody });
        expect(created.status).toBe(201);
        const form = created.body;
        const contact = await a.page(site.id, { title: 'Contact', slug: 'contact', document: { version: 1, blocks: [formBlock('contact-form', form.id)] } });
        await publish(a, site.id, [site.homePageId, contact.id]);
        const post = (body: Record<string, string>, accept?: string) => {
            const r = a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form');
            if (accept) r.set('Accept', accept);
            return r.send(body);
        };
        return { a, site, form, contact, post };
    };
    const VALID = { name: 'Ana', email: 'ana@example.com', _page: '/contact', _block: 'contact-form' };

    it('creates a form with its defaults and the counts; the list is paged', async () => {
        const { a, site, form } = await start();
        expect(form).toMatchObject({ name: 'Contact', submitLabel: 'Send', consentLabel: null, notify: true, retentionDays: 0, submissionCount: 0, newCount: 0 });
        expect(form.successMessage).toEqual(expect.any(String));
        expect(form.fields).toHaveLength(5);
        expect((await a.get(`/sites/${site.id}/forms`)).body).toMatchObject({ total: 1, items: [{ id: form.id }] });
        expect((await a.get(`/sites/${site.id}/forms?page=0`)).status).toBe(400);
    });

    it.each([
        ['no fields', { fields: [] }, 'fields'],
        ['31 fields', { fields: Array.from({ length: 31 }, (_, i) => ({ name: `f${i}`, label: 'F', type: 'text' })) }, 'fields'],
        ['a reserved name', { fields: [{ name: 'website', label: 'W', type: 'text' }] }, 'fields[0].name'],
        ['_consent as a name', { fields: [{ name: '_consent', label: 'W', type: 'text' }] }, 'fields[0].name'],
        ['a name with a capital', { fields: [{ name: 'Name', label: 'W', type: 'text' }] }, 'fields[0].name'],
        ['a name that starts with a digit', { fields: [{ name: '1a', label: 'W', type: 'text' }] }, 'fields[0].name'],
        ['a name twice', { fields: [{ name: 'a', label: 'A', type: 'text' }, { name: 'a', label: 'B', type: 'text' }] }, 'fields[1].name'],
        ['an unknown type', { fields: [{ name: 'a', label: 'A', type: 'file' }] }, 'fields[0].type'],
        ['a select without options', { fields: [{ name: 'a', label: 'A', type: 'select' }] }, 'fields[0].options'],
        ['51 options', { fields: [{ name: 'a', label: 'A', type: 'select', options: Array.from({ length: 51 }, (_, i) => `o${i}`) }] }, 'fields[0].options'],
        ['a missing label', { fields: [{ name: 'a', type: 'text' }] }, 'label'],
    ])('refuses a form with %s (400)', async (_l, body, field) => {
        const { a, site } = await start();
        const res = await a.post(`/sites/${site.id}/forms`, { name: 'Bad', ...body });
        expect(res.status).toBe(400);
        expect(res.body.field).toBe(field);
    });

    it('updates a form and deletes it; a form used by a page is 409 in_use with the usage', async () => {
        const { a, site, form, contact } = await start();
        const updated = await a.put(`/forms/${form.id}`, { submitLabel: 'Go', retentionDays: 30 });
        expect(updated.body).toMatchObject({ submitLabel: 'Go', retentionDays: 30, fields: form.fields });
        const inUse = await a.del(`/forms/${form.id}`);
        expect([inUse.status, inUse.body.code]).toEqual([409, 'in_use']);
        expect(inUse.body.usage.pages).toEqual([{ id: contact.id, title: 'Contact', path: '/contact' }]);
        const free = (await a.post(`/sites/${site.id}/forms`, { name: 'Free', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        expect((await a.del(`/forms/${free.id}`)).status).toBe(204);
        expect((await a.get(`/forms/${free.id}`)).status).toBe(404);
    });

    it('a page that references a form of another site is an invalid document', async () => {
        const { a, form } = await start();
        const other = await a.site({ name: 'Other', pathPrefix: '/other' });
        const res = await a.post(`/sites/${other.id}/pages`, { title: 'X', document: { version: 1, blocks: [formBlock('f', form.id)] } });
        expect([res.status, res.body.code]).toEqual([400, 'invalid_document']);
    });

    it('a valid post is stored, answered 303 to the page with #block-sent; Data holds the values (checkbox as a boolean, optional empty dropped)', async () => {
        const { a, post, form, site } = await start();
        const res = await post({ ...VALID, topic: 'Sales', news: 'on' }).redirects(0);
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe('/demo/contact#contact-form-sent');
        expect(res.headers['cache-control']).toBe('no-store');
        const list = (await a.get(`/forms/${form.id}/submissions`)).body;
        expect(list.total).toBe(1);
        expect(list.items[0]).toMatchObject({ status: 'new', pagePath: '/contact', data: { name: 'Ana', email: 'ana@example.com', topic: 'Sales', news: true } });
        expect(list.items[0].data.message).toBeUndefined();
        expect(list.items[0].ipHash).toBeUndefined();
        expect((await a.get(`/forms/${form.id}`)).body).toMatchObject({ submissionCount: 1, newCount: 1 });
        expect((await a.get('/stats')).body.newSubmissions).toBe(1);
        expect(site.id).toBeDefined();
    });

    it('a checkbox that is absent is false', async () => {
        const { a, post, form } = await start();
        await post(VALID).redirects(0);
        expect((await a.get(`/forms/${form.id}/submissions`)).body.items[0].data.news).toBe(false);
    });

    it('unknown fields are dropped', async () => {
        const { a, post, form } = await start();
        await post({ ...VALID, evil: 'x', __proto__x: 'y' }).redirects(0);
        const data = (await a.get(`/forms/${form.id}/submissions`)).body.items[0].data;
        expect(Object.keys(data).sort()).toEqual(['email', 'name', 'news']);
    });

    it('_page that is not a path of the active version sends the visitor to the site root; a bad _block gives no fragment', async () => {
        const { post } = await start();
        const res = await post({ ...VALID, _page: '/nowhere', _block: 'bad block!' }).redirects(0);
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe('/demo');
        const home = await post({ ...VALID, _page: '/', _block: 'hero-1' }).redirects(0);
        expect(home.headers.location).toBe('/demo#hero-1-sent');
        const external = await post({ ...VALID, _page: '//evil.example.com/x' }).redirects(0);
        expect(external.headers.location).toBe('/demo#contact-form-sent');
    });

    it('a site at the root redirects to / and to its pages', async () => {
        h = await startSite(kind);
        const a = api(h);
        const site = await a.site({ pathPrefix: '' });
        const form = (await a.post(`/sites/${site.id}/forms`, { name: 'F', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        const page = await a.page(site.id, { title: 'Hi', slug: 'hi', document: { version: 1, blocks: [formBlock('b1', form.id)] } });
        await publish(a, site.id, [site.homePageId, page.id]);
        const res = await a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').send({ a: 'x', _page: '/hi', _block: 'b1' }).redirects(0);
        expect(res.headers.location).toBe('/hi#b1-sent');
        const home = await a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').send({ a: 'x', _page: '/' }).redirects(0);
        expect(home.headers.location).toBe('/');
    });

    it('a filled honeypot (website) is stored as spam and answered as a success; no event, no notification', async () => {
        const { a, post, form } = await start();
        const res = await post({ ...VALID, website: 'http://spam.example' }).redirects(0);
        expect([res.status, res.headers.location]).toEqual([303, '/demo/contact#contact-form-sent']);
        const spam = (await a.get(`/forms/${form.id}/submissions?status=spam`)).body;
        expect(spam.total).toBe(1);
        expect((await a.get(`/forms/${form.id}/submissions?status=new`)).body.total).toBe(0);
        expect(h.notes.notify).toHaveLength(0);
        // spam is answered as a success in JSON mode too, and an invalid spam post is not an error
        const json = await post({ website: 'x' }, 'application/json');
        expect([json.status, json.body]).toEqual([201, { ok: true }]);
    });

    it('validates: required, email, select option, length (code points), number/date/url/tel; the browser path goes back with #block-error', async () => {
        const { a, post, site } = await start();
        const missing = await post({ _page: '/contact', _block: 'contact-form' }).redirects(0);
        expect([missing.status, missing.headers.location]).toEqual([303, '/demo/contact#contact-form-error']);
        const json = await post({ name: 'Ana' }, 'application/json');
        expect([json.status, json.body.code, json.body.field]).toEqual([400, 'required', 'email']);
        expect((await post({ ...VALID, email: 'nope' }, 'application/json')).body.field).toBe('email');
        expect((await post({ ...VALID, topic: 'Other' }, 'application/json')).body.field).toBe('topic');
        expect((await post({ ...VALID, message: 'x'.repeat(5001) }, 'application/json')).body.field).toBe('message');
        expect((await post({ ...VALID, name: 'x'.repeat(2001) }, 'application/json')).body.field).toBe('name');
        // 2000 code points of an astral character are fine (counted as code points, not UTF-16 units)
        expect((await post({ ...VALID, name: '😀'.repeat(2000) }, 'application/json')).status).toBe(201);
        const typed = (await a.post(`/sites/${site.id}/forms`, { name: 'Typed', fields: [{ name: 'n', label: 'N', type: 'number' }, { name: 'd', label: 'D', type: 'date' }, { name: 'u', label: 'U', type: 'url' }, { name: 't', label: 'T', type: 'tel' }, { name: 'c', label: 'C', type: 'text', maxLength: 3 }] })).body;
        const send = (body: Record<string, string>) => a.agent.post(`${PUBLIC}/forms/${typed.id}`).type('form').set('Accept', 'application/json').send(body);
        for (const [body, field] of [
            [{ n: 'abc' }, 'n'],
            [{ d: '2026-13-45' }, 'd'],
            [{ d: '30/12/2026' }, 'd'],
            [{ u: 'ftp://x' }, 'u'],
            [{ t: 'call me' }, 't'],
            [{ c: 'abcd' }, 'c'],
        ] as Array<[Record<string, string>, string]>) {
            const res = await send(body);
            expect([JSON.stringify(body), res.status, res.body.field]).toEqual([JSON.stringify(body), 400, field]);
        }
        expect((await send({ n: '12.5', d: '2026-12-30', u: 'https://example.com', t: '+40 721 000 000', c: 'abc' })).status).toBe(201);
    });

    it('a form with a consent label needs _consent; Data then holds _consent: true', async () => {
        const { a, form } = await start(undefined, { consentLabel: 'I agree to be contacted' });
        const send = (body: Record<string, string>) => a.agent.post(`${PUBLIC}/forms/${form.id}`).type('form').set('Accept', 'application/json').send(body);
        const refused = await send({ ...VALID });
        expect([refused.status, refused.body.field, refused.body.code]).toEqual([400, '_consent', 'required']);
        expect((await send({ ...VALID, _consent: 'on' })).status).toBe(201);
        expect((await a.get(`/forms/${form.id}/submissions`)).body.items[0].data._consent).toBe(true);
    });

    it('rate limit: more than submissionsPerHour from one address is 429 too_many_requests; another hour is another count', async () => {
        const { a, post, form } = await start({ configure: (b) => b.submissionsPerHour(2) });
        expect((await post(VALID, 'application/json')).status).toBe(201);
        expect((await post(VALID, 'application/json')).status).toBe(201);
        const third = await post(VALID, 'application/json');
        expect([third.status, third.body.code]).toEqual([429, 'too_many_requests']);
        const browser = await post(VALID).redirects(0);
        expect([browser.status, browser.headers.location]).toEqual([303, '/demo/contact#contact-form-error']);
        // an hour later
        h.clock.now = new Date(Date.now() + 3_700_000);
        expect((await post(VALID, 'application/json')).status).toBe(201);
        expect((await a.get(`/forms/${form.id}/submissions`)).body.total).toBe(3);
    });

    it('no such form is 404 for the browser too; a body over 64 KB is refused', async () => {
        const { a, post } = await start();
        const res = await a.agent.post(`${PUBLIC}/forms/01ARZ3NDEKTSV4RRFFQ69G5FAV`).type('form').send({ a: 'x' });
        expect([res.status, res.body.code]).toEqual([404, 'not_found']);
        const big = await post({ ...VALID, message: 'x'.repeat(70 * 1024) }, 'application/json');
        expect(big.status).toBe(413);
    });

    it('JSON mode: 201 { ok: true }', async () => {
        const { post } = await start();
        const res = await post(VALID, 'application/json');
        expect([res.status, res.body]).toEqual([201, { ok: true }]);
    });

    it('publishes site:form-submitted and notifies the holders of site:forms when the form has notify', async () => {
        const events: any[] = [];
        const { post, form, site } = await start();
        h.cli.eventBus.subscribe('site:form-submitted', (e: any) => events.push(e));
        await post(VALID).redirects(0);
        await new Promise((r) => setTimeout(r, 20));
        expect(events).toHaveLength(1);
        expect(events[0].data ?? events[0]).toMatchObject({ siteId: site.id, formId: form.id, submissionId: expect.any(String) });
        expect(h.notes.notify).toHaveLength(1);
        expect(h.notes.notify[0]).toMatchObject({ kind: 'site.form.submission', requiredPermission: 'site:forms' });
    });

    it('no notification when the form has no notify', async () => {
        const { post } = await start(undefined, { notify: false });
        await post(VALID).redirects(0);
        expect(h.notes.notify).toHaveLength(0);
    });

    it('moderation: mark read or spam, filter by status, delete; bad status is 400; missing is 404', async () => {
        const { a, post, form } = await start();
        await post(VALID).redirects(0);
        await post({ ...VALID, name: 'Bo' }).redirects(0);
        const [first, second] = (await a.get(`/forms/${form.id}/submissions`)).body.items;
        expect(first.data.name).toBe('Bo'); // newest first
        const read = await a.agent.patch(`${ADMIN}/submissions/${first.id}`).send({ status: 'read' });
        expect([read.status, read.body.status]).toEqual([200, 'read']);
        expect((await a.get(`/forms/${form.id}/submissions?status=new`)).body.total).toBe(1);
        expect((await a.get(`/forms/${form.id}`)).body).toMatchObject({ submissionCount: 2, newCount: 1 });
        expect((await a.agent.patch(`${ADMIN}/submissions/${first.id}`).send({ status: 'bogus' })).status).toBe(400);
        expect((await a.agent.patch(`${ADMIN}/submissions/${first.id}`).send({})).status).toBe(400);
        expect((await a.get(`/forms/${form.id}/submissions?status=bogus`)).status).toBe(400);
        expect((await a.del(`/submissions/${second.id}`)).status).toBe(204);
        expect((await a.del(`/submissions/${second.id}`)).status).toBe(404);
        expect(h.audit.map((e) => e.event)).toEqual(expect.arrayContaining(['site.form.create', 'site.submission.delete']));
    });

    it('exports a CSV: the field columns, formulas neutralised, quotes escaped', async () => {
        const { a, post, form } = await start();
        await post({ ...VALID, name: '=SUM(1,2)', message: 'say "hi", ok' }).redirects(0);
        const res = await a.get(`/forms/${form.id}/submissions/export`);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/text\/csv/);
        expect(res.headers['content-disposition']).toMatch(/attachment; filename=".*\.csv"/);
        const [header, row] = res.text.trim().split(/\r?\n/);
        expect(header).toContain('name');
        expect(header).toContain('email');
        expect(row).toContain(`"'=SUM(1,2)"`);
        expect(row).toContain('"say ""hi"", ok"');
    });

    it('the job removes submissions older than the form\'s retention (0 keeps them)', async () => {
        const { a, post, form, site } = await start(undefined, { retentionDays: 30 });
        const keep = (await a.post(`/sites/${site.id}/forms`, { name: 'Keep', fields: [{ name: 'a', label: 'A', type: 'text' }], retentionDays: 0 })).body;
        await post(VALID).redirects(0);
        await a.agent.post(`${PUBLIC}/forms/${keep.id}`).type('form').send({ a: 'x' });
        h.clock.now = new Date(Date.now() + 31 * 86_400_000);
        expect(await h.plugin.service.purgeSubmissions()).toBe(1);
        expect((await a.get(`/forms/${form.id}/submissions`)).body.total).toBe(0);
        expect((await a.get(`/forms/${keep.id}/submissions`)).body.total).toBe(1);
    });

    it('deleting a form deletes its submissions; deleting the site does too', async () => {
        const { a, post, site } = await start();
        const free = (await a.post(`/sites/${site.id}/forms`, { name: 'Free', fields: [{ name: 'a', label: 'A', type: 'text' }] })).body;
        await a.agent.post(`${PUBLIC}/forms/${free.id}`).type('form').send({ a: 'x' });
        const before = (await a.get('/stats')).body.newSubmissions;
        await a.del(`/forms/${free.id}`);
        expect((await a.get('/stats')).body.newSubmissions).toBe(before - 1);
        await post(VALID).redirects(0);
        await a.del(`/sites/${site.id}`);
        expect((await a.get('/stats')).body.newSubmissions).toBe(0);
    });
});
