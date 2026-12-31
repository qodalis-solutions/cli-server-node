/**
 * The real Plugin store's answers for site themes, one literal per shape (read from plugins-store `routes.ts` and `catalog.ts`): what this server does with each when it installs
 * a theme and when it checks the trust of one it has. A change of the store's answers must change this file first.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { QdSiteBuilder, type QdSitePluginResult } from '../../plugins/site/index';
import { FakeServerNet, cleanupServerHosts, startServer, type ServerHost } from './server-marketplace-test-helpers';
import { hasEngineThemes, themeFiles, withVersion } from './site/theme-fixtures';
import { ADMIN } from './site/site-test-helpers';

afterEach(() => cleanupServerHosts());
const d = hasEngineThemes ? describe : describe.skip;
const NAME = '@acme/site-theme-harbor';

async function start(net: FakeServerNet) {
    let site!: QdSitePluginResult;
    const h: ServerHost = await startServer({
        net,
        configure: (cli) => {
            cli.builder.setFileStorageProvider(new InMemoryFileStorageProvider());
            site = new QdSiteBuilder().background(false).setConsoleDir(false).setBundledThemesDir(false).build();
            cli.mountPlugin(site);
        },
    });
    await site.ready;
    return { h, site, post: (path: string, body: object = {}) => request(h.cli.app).post(`${ADMIN}${path}`).send(body), get: (path: string) => request(h.cli.app).get(`${ADMIN}${path}`), check: () => (site as any).service.themeStore.checkTrust() as Promise<void> };
}

d('what the real store answers for /resolve', () => {
    const published = () => {
        const net = new FakeServerNet();
        net.publishTheme(NAME, { themeId: 'harbor', verified: true, reviewed: true, versions: [{ version: '1.0.0', files: themeFiles('harbor', withVersion('1.0.0')), hasScripts: true }] });
        return net;
    };
    const answers: Record<string, { body: unknown; install: [number, string | undefined]; trustKept: boolean }> = {
        'a version that exists but is not listed (unlisted, flagged, rejected or the plugin taken down)': { body: { matches: [{ name: NAME, version: '1.0.0', listed: false, status: 'unlisted' }] }, install: [404, 'theme_not_found'], trustKept: false },
        'a package or a version the store does not know': { body: { matches: [] }, install: [404, 'theme_not_found'], trustKept: true },
        'a version that does not fit this server (the older shape for an unlisted one too): compatible false, no version': { body: { matches: [{ name: NAME, shortName: 'harbor', kind: 'site-theme', compatible: false, version: null, reason: 'version 1.0.0 is not listed' }] }, install: [409, 'theme_incompatible'], trustKept: false },
        'another package with the same short name': { body: { matches: [{ name: '@other/site-theme-harbor', shortName: 'harbor', kind: 'site-theme', version: '1.0.0', compatible: true }] }, install: [404, 'theme_not_found'], trustKept: true },
        'a list that is not a list': { body: { matches: 'nothing' }, install: [503, 'store_unavailable'], trustKept: true },
        'something that is not an answer': { body: ['x'], install: [503, 'store_unavailable'], trustKept: true },
    };
    for (const [what, a] of Object.entries(answers)) {
        it(`${what}: install ${a.install.join(' ')}, trust ${a.trustKept ? 'kept (unconfirmed)' : 'withdrawn'}`, async () => {
            const net = published();
            const env = await start(net);
            expect((await env.post('/themes/store/install', { name: NAME })).body.trusted).toBe(true);
            net.resolveAnswer = () => ({ status: 200, body: a.body });
            const res = await env.post('/themes/store/install', { name: NAME, version: '1.0.0', replace: true });
            expect([res.status, res.body.code]).toEqual(a.install);
            await env.check();
            const now = (await env.get('/themes/harbor')).body;
            expect(now.trusted).toBe(a.trustKept);
            expect(typeof now.trust.unconfirmedSince === 'string').toBe(a.trustKept);
        });
    }

    it('a 404 of the store is "no such theme": the install is theme_not_found, the check keeps the trust and notes that it is unconfirmed', async () => {
        const net = published();
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        net.resolveAnswer = () => ({ status: 404, body: { error: 'not found' } });
        expect((await env.post('/themes/store/install', { name: NAME, version: '1.0.0', replace: true })).body.code).toBe('theme_not_found');
        await env.check();
        const kept = (await env.get('/themes/harbor')).body;
        expect([kept.trusted, kept.trust.unconfirmedSince]).toEqual([true, expect.any(String)]);
    });

    it('the positive answer (the item of the exact version) keeps the trust', async () => {
        const net = published();
        const env = await start(net);
        await env.post('/themes/store/install', { name: NAME });
        await env.check();
        expect((await env.get('/themes/harbor')).body.trusted).toBe(true);
    });
});
