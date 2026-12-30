import { afterEach, expect, it } from 'vitest';
import { api, startSite, type Harness } from './site/site-test-helpers';

let h: Harness | undefined;
afterEach(async () => {
    await h?.dispose();
    h = undefined;
});

it('the site JSON carries maintenance: null, or { message } while it is on', async () => {
    h = await startSite('memory');
    const a = api(h);
    const site = await a.site({ pathPrefix: '/p' });
    expect(site.maintenance).toBeNull();
    expect((await a.get(`/sites/${site.id}`)).body.maintenance).toBeNull();
    await a.post(`/sites/${site.id}/maintenance`, { on: true, message: 'Back at noon' });
    expect((await a.get(`/sites/${site.id}`)).body.maintenance).toEqual({ message: 'Back at noon' });
    expect((await a.get('/sites')).body.items[0].maintenance).toEqual({ message: 'Back at noon' });
});
