/** Cached public answers are dropped where the content changes (the store's write path), not where a change is audited: comments count (contract 22). */
import { afterEach, expect, it } from 'vitest';
import request from 'supertest';
import { ADMIN, PUBLIC, startContent, type Harness } from './content/content-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

it('a comment posted by a reader (nothing audited) drops the cached public answers', async () => {
    const h = await startContent('memory', { configure: (b) => b.cacheSeconds(90).commenter(((req: { headers: Record<string, string> }) => ({ userId: 'u1', name: req.headers['x-site-user'] ?? 'Ann' })) as never) });
    harnesses.push(h);
    const article = (await request(h.cli.app).post(`${ADMIN}/articles`).send({ kind: 'article', title: 'Commented', status: 'published' })).body;
    const list = () => request(h.cli.app).get(`${PUBLIC}/articles`);
    await list();
    await new Promise((r) => setTimeout(r, 30));
    expect((await list()).headers['x-cache']).toBe('HIT');
    const before = h.audit.length;
    const posted = await request(h.cli.app).post(`${PUBLIC}/articles/${article.slug}/comments`).send({ body: 'hello' });
    expect(posted.status).toBe(201);
    expect(h.audit.length).toBe(before); // a pending comment writes no audit entry
    expect((await list()).headers['x-cache']).toBe('MISS');
});
