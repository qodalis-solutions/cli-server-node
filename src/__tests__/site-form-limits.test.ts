/**
 * Form posts are limited like button presses: an IPv6 address counts by its /56 (and a /48 bucket), the form has a total per hour of its own, and a post over a limit stores nothing and
 * starts nothing (no event, no notification).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { STORES, api, startSite, publish, type Harness } from './site/site-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(kind: (typeof STORES)[number], perAddress: number, perForm: number) {
    const h = await startSite(kind, { configure: (b) => b.submissionsPerHour(perAddress).submissionsPerFormPerHour(perForm) });
    harnesses.push(h);
    const a = api(h);
    const site = await a.site({ name: 'Shop', pathPrefix: '/s' });
    await publish(a, site.id, [site.homePageId]);
    const form = (await a.post(`/sites/${site.id}/forms`, { name: 'Guestbook', fields: [{ name: 'who', label: 'Who', type: 'text', required: true }], notify: true })).body;
    const post = async (ip: string, extra: Record<string, unknown> = {}) => {
        try {
            await h.plugin.service.submitForm(form.id, { who: 'Ada', ...extra }, ip);
            return 201;
        } catch (err) {
            return (err as { status?: number }).status ?? 500;
        }
    };
    const stored = async () => (await h.plugin.store.listSubmissions(form.id, undefined, 0, 500)).total;
    return { h, post, stored, form };
}

describe.each(STORES)('form limits (%s store)', (kind) => {
    it('an IPv6 address counts by its /56: other /64s of the same /56 share the budget, another /56 has its own', async () => {
        const { post, stored } = await start(kind, 3, 1000);
        // three posts from three /64s of one /56, then a fourth /64 of it: refused
        for (const net of ['101', '102', '103']) expect([net, await post(`2001:db8:1:${net}::1`)]).toEqual([net, 201]);
        expect(await post('2001:db8:1:104::1')).toBe(429);
        expect(await stored()).toBe(3);
        // another /56 is another visitor
        expect(await post('2001:db8:2:101::1')).toBe(201);
    });

    it('the /48 bucket is wider: many /56s of one /48 end in refusals, whatever each /56 is allowed', async () => {
        const { post } = await start(kind, 2, 10_000);
        let refused = 0;
        for (let i = 0; i < 40; i++) if ((await post(`2001:db8:7:${(i + 1).toString(16)}00::1`)) === 429) refused++;
        expect(refused).toBeGreaterThan(0);
    });

    it('a form has a total per hour: the next post from any address stores nothing and starts nothing; the trap\'s posts count too', async () => {
        const { h, post, stored } = await start(kind, 100, 4);
        const before = h.events.length;
        expect(await post('10.0.0.1')).toBe(201);
        expect(await post('10.0.0.2', { website: 'bot' })).toBe(201); // the trap: kept apart as spam, still a post
        expect(await post('10.0.0.3')).toBe(201);
        expect(await post('10.0.0.4')).toBe(201);
        const eventsAfterFour = h.events.length;
        expect(await post('10.0.0.5')).toBe(429);
        expect(await stored()).toBe(4);
        expect(h.events.length).toBe(eventsAfterFour);
        expect(h.notes.notify.length).toBeLessThanOrEqual(eventsAfterFour - before + 4);
        void before;
    });
});
