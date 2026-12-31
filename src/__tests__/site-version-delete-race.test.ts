/**
 * A version is deleted under the same per-site lock as publish and activation, and the store itself refuses to delete the version a site points at: a delete racing an activation
 * never leaves the site pointing at a version that is gone.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { STORES, api, publish, startSite, type Harness } from './site/site-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe.each(STORES)('deleting a version (%s store)', (kind) => {
    it('the store refuses to delete the active version (a conflict), and a delete racing an activation of the same version leaves the site on a version that exists', async () => {
        const h = await startSite(kind, { server: { allowedHosts: ['*'] } });
        harnesses.push(h);
        const a = api(h);
        const site = await a.site({ name: 'Shop', pathPrefix: '' });
        const v1 = await publish(a, site.id, [site.homePageId]);
        const v2 = await publish(a, site.id, [site.homePageId]);
        const store = h.plugin.service.store;
        // the store alone: the active version (v2) cannot go, the other can
        await expect(store.deleteVersion(v2.id)).rejects.toMatchObject({ what: 'active version' });
        expect(await store.getVersion(v2.id)).toBeDefined();
        // the API says 409 for the active version
        const active = await a.agent.delete(`/api/v1/qd/site/versions/${v2.id}`);
        expect([active.status, active.body.code]).toEqual([409, 'active_version']);
        // many races of "activate v1" against "delete v1" (and back): the active version always exists
        for (let i = 0; i < 8; i++) {
            const [target, other] = i % 2 === 0 ? [v1, v2] : [v2, v1];
            if (!(await store.getVersion(target.id)) || !(await store.getVersion(other.id))) break;
            await Promise.all([a.agent.post(`/api/v1/qd/site/versions/${target.id}/activate`).send({}), a.agent.delete(`/api/v1/qd/site/versions/${target.id}`)]);
            const now = await store.getSite(site.id);
            expect(await store.getVersion(now!.activeVersionId!)).toBeDefined();
        }
    });
});
