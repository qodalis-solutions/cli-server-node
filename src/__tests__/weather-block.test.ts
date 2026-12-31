/**
 * The weather plugin's block pack for the site builder (`weather:forecast`) and the anonymous route it reads
 * (`GET /api/qd/weather/public/forecast`). Open-Meteo is never called: the fetch is injected.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QdWeatherBuilder, type WeatherFetch } from '@qodalis/server-plugin-weather';
import express from 'express';
import request from 'supertest';
import { WeatherCache } from '@qodalis/server-plugin-weather';
import { createQdServer } from '../create-qd-server';
import { createMinuteLimiter, createWeatherPublicRouter } from '../../plugins/weather/weather-public';
import { ADMIN, api, publish, startSite, type Harness } from './site/site-test-helpers';

const GEO = { results: [{ name: 'Paris', country: 'France', country_code: 'FR', latitude: 48.85, longitude: 2.35 }] };
const WX = {
    utc_offset_seconds: 3600,
    current: { time: '2026-12-03T11:15', temperature_2m: 12.4 },
    daily: { time: ['2026-12-03', '2026-12-04', '2026-12-05'], weather_code: [61, 0, 3], temperature_2m_max: [10, 20, 30], temperature_2m_min: [0, 5, 10], precipitation_probability_max: [80, 0, 10] },
};
const fakeFetch = (fail = false) => {
    const urls: string[] = [];
    const fn = vi.fn(async (url: string) => {
        urls.push(url);
        if (fail) throw new Error('upstream secret detail');
        return { ok: true, status: 200, statusText: 'OK', json: async () => (new URL(url).hostname === 'geocoding-api.open-meteo.com' ? GEO : WX) };
    });
    return { fn: fn as unknown as WeatherFetch, urls };
};

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});
async function start(fetchFn: WeatherFetch, mountWeather = true) {
    const h = await startSite('memory');
    harnesses.push(h);
    let weather: ReturnType<QdWeatherBuilder['build']> | undefined;
    if (mountWeather) {
        weather = new QdWeatherBuilder().setFetch(fetchFn).setConsoleDir(false).build();
        h.cli.mountPlugin(weather);
    }
    return { h, weather, a: api(h) };
}

describe('a switched-off pack and its public route', () => {
    it('Settings, Plugin blocks: while the pack weather is off its forecast route answers 404, switched on again it answers 200', async () => {
        const { fn } = fakeFetch();
        const { a } = await start(fn);
        expect((await a.agent.get('/api/qd/weather/public/forecast?city=Paris')).status).toBe(200);
        expect((await a.put('/block-packs/weather/disabled', { disabled: true })).body.disabled).toBe(true);
        const off = await a.agent.get('/api/qd/weather/public/forecast?city=Paris');
        expect([off.status, off.body]).toEqual([404, { error: 'not found' }]);
        expect((await a.put('/block-packs/weather/disabled', { disabled: false })).body.disabled).toBe(false);
        expect((await a.agent.get('/api/qd/weather/public/forecast?city=Paris')).status).toBe(200);
    });

    it('the gate of the site plugin (blocks.gate) is for any plugin\'s route: 404 while the pack is off or not registered', async () => {
        const { h } = await start(fakeFetch().fn, false);
        const blocks = (h.plugin as any).service.blocks;
        const seen: number[] = [];
        const res = () => ({ status: (code: number) => ({ json: () => void seen.push(code) }) });
        blocks.gate('weather')({}, res(), () => void seen.push(200));
        expect(seen).toEqual([404]);
    });
});

describe('the public forecast route', () => {
    it('answers without credentials, in metric or imperial, with a short cache and no CORS header; the place is looked up once whatever its spelling', async () => {
        const { fn, urls } = fakeFetch();
        const { a } = await start(fn);
        const res = await a.agent.get('/api/qd/weather/public/forecast?city=Paris');
        expect(res.status).toBe(200);
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
        expect(res.headers['cache-control']).toBe('public, max-age=300');
        expect(res.body).toMatchObject({ location: 'Paris, France', units: 'metric', days: [{ date: '2026-12-03', min: 0, max: 10, rain: 80 }, expect.anything(), expect.anything()] });
        const f = await a.agent.get('/api/qd/weather/public/forecast?city=%20PARIS%20&units=imperial');
        expect(f.body.days.map((d: any) => [d.min, d.max])).toEqual([[32, 50], [41, 68], [50, 86]]);
        expect((await a.agent.get('/api/qd/weather/public/forecast?city=pa%20%20ris')).status).toBe(200);
        expect(urls.filter((u) => /geocoding/.test(u)).map((u) => new URL(u).searchParams.get('name'))).toEqual(['Paris', 'pa ris']);
    });

    it('the limit counts the address by the shared helper: an IPv6 address by its /56, an IPv4-mapped one as IPv4', async () => {
        const { ipKey } = await import('@qodalis/server-abstractions');
        expect(ipKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
        expect(ipKey('2001:db8:1:2:3:4:5:6')).toBe(ipKey('2001:db8:1:2:ffff::1'));
        expect(ipKey('2001:db8:1:2:3:4:5:6')).not.toBe(ipKey('2001:db8:1:200::1'));
    });

    it('only the origin of a site on its own host name gets a CORS header (exactly that origin)', async () => {
        const { h, a } = await start(fakeFetch().fn);
        const site = await a.site({ pathPrefix: '' , hosts: ['www.example.test'] });
        await publish(a, site.id, [site.homePageId]);
        const withOrigin = (origin: string) => a.agent.get('/api/qd/weather/public/forecast?city=Paris').set('Origin', origin);
        expect((await withOrigin('https://www.example.test')).headers['access-control-allow-origin']).toBe('https://www.example.test');
        expect((await withOrigin('https://evil.example')).headers['access-control-allow-origin']).toBeUndefined();
        expect((await withOrigin('null')).headers['access-control-allow-origin']).toBeUndefined();
        void h;
    });

    it('refuses a missing, long or odd city, other units and a repeated parameter (400); an unknown place is 404 and remembered; an upstream failure is 502 without its text', async () => {
        const ok = await start(fakeFetch().fn);
        const get = (q: string) => ok.a.agent.get(`/api/qd/weather/public/forecast?${q}`);
        expect((await get('')).status).toBe(400);
        expect((await get(`city=${'x'.repeat(101)}`)).status).toBe(400);
        expect((await get('city=Paris;DROP')).status).toBe(400);
        expect((await get('city=12345')).status).toBe(400);
        expect((await get('city=Paris&units=kelvin')).status).toBe(400);
        expect((await get('city=a&city=b')).status).toBe(400);
        expect((await get(`city=${encodeURIComponent("Saint-Étienne, d'Or")}`)).status).toBe(200);
        const bad = await start(fakeFetch(true).fn);
        const res = await bad.a.agent.get('/api/qd/weather/public/forecast?city=Paris');
        expect(res.status).toBe(502);
        expect(JSON.stringify(res.body)).not.toContain('secret');
        // an unknown city costs one lookup, then the answer is remembered
        const urls: string[] = [];
        const none = vi.fn(async (url: string) => (urls.push(url), { ok: true, status: 200, statusText: 'OK', json: async () => ({}) }));
        const unknown = await start(none as unknown as WeatherFetch);
        expect((await unknown.a.agent.get('/api/qd/weather/public/forecast?city=Nowhereville')).status).toBe(404);
        expect((await unknown.a.agent.get('/api/qd/weather/public/forecast?city=nowhereville')).status).toBe(404);
        expect(urls).toHaveLength(1);
    });

    it('is limited per address (the sixty-first request is 429) and for everybody together by upstream lookups (a new city past the cap is 503, a known one is still answered)', async () => {
        const { a } = await start(fakeFetch().fn);
        let last = 0;
        for (let i = 0; i < 61; i++) last = (await a.agent.get('/api/qd/weather/public/forecast?city=Paris')).status;
        expect(last).toBe(429);
        let t = 0;
        const allowed = createMinuteLimiter(2, () => t);
        expect([allowed('a'), allowed('a'), allowed('a')]).toEqual([true, true, false]);
        t = 61_000;
        expect(allowed('a')).toBe(true);
        // the global cap, with the router alone
        const app = express();
        const cache = new WeatherCache({ fetch: fakeFetch().fn });
        let clock = 0;
        app.use(createWeatherPublicRouter(cache, () => 'London', { upstreamPerMinute: 2, now: () => clock, limitPerMinute: 1000 }));
        const get = (city: string) => request(app).get(`/forecast?city=${city}`);
        expect([(await get('Paris')).status, (await get('Berlin')).status, (await get('Madrid')).status, (await get('Paris')).status]).toEqual([200, 200, 503, 200]);
        clock = 61_000;
        expect((await get('Madrid')).status).toBe(200);
    });

    it('answers only while the pack is registered: a server without the site plugin has no such route', async () => {
        const bare = createQdServer();
        bare.mountPlugin(new QdWeatherBuilder().setFetch(fakeFetch().fn).setConsoleDir(false).build());
        expect((await request(bare.app).get('/api/qd/weather/public/forecast?city=Paris')).status).toBe(404);
        bare.eventSocketManager.dispose();
        bare.logSocketManager.dispose();
    });
});

describe('the block weather:forecast', () => {
    it('is registered when the site plugin is there, and is not when it is not (the plugin still works)', async () => {
        const { h, a } = await start(fakeFetch().fn);
        const pack = (await a.get('/block-packs/weather')).body;
        expect(pack).toMatchObject({ id: 'weather', scripts: true, publicRoutes: ['/api/qd/weather/public/'], blocks: [{ type: 'weather:forecast', needsStorage: false }] });
        expect(h.plugin.service.blocks.has('weather')).toBe(true);
        const alone = await startSite('memory');
        harnesses.push(alone);
        alone.cli.mountPlugin(new QdWeatherBuilder().setFetch(fakeFetch().fn).setConsoleDir(false).build());
        expect(alone.plugin.service.blocks.has('weather')).toBe(true);
        const bare = createQdServer();
        expect(() => bare.mountPlugin(new QdWeatherBuilder().setConsoleDir(false).build())).not.toThrow();
        bare.eventSocketManager.dispose();
        bare.logSocketManager.dispose();
    });

    it('a page with the block: the template has the city and units, the script is served and allowed with the public route, and it only reads text the route sends', async () => {
        const { a } = await start(fakeFetch().fn);
        const site = await a.site({ pathPrefix: '/p' });
        const page = await a.page(site.id, { title: 'Visit', path: '/visit' });
        const current = (await a.get(`/pages/${page.id}`)).body;
        const put = await a.put(`/pages/${page.id}`, { revision: current.revision, document: { version: 1, blocks: [{ id: 'w', type: 'weather:forecast', settings: { city: 'Paris "<b>"', units: 'imperial' } }] } });
        expect([put.status, put.body.error]).toEqual([200, undefined]);
        await publish(a, site.id, [site.homePageId, page.id]);
        const res = await a.agent.get('/p/visit');
        expect(res.text).toContain('class="weather-forecast"');
        expect(res.text).toContain('data-units="imperial"');
        expect(res.text).toContain('data-city="Paris &quot;&lt;b&gt;&quot;"');
        const script = [...res.text.matchAll(/<script\b[^>]*?\bsrc="([^"]+)"/g)].map((m) => m[1]).find((s) => /pack\.weather\./.test(s))!;
        expect(script).toBeTruthy();
        const policy = String(res.headers['content-security-policy']);
        expect(policy).toContain(script);
        expect(policy).not.toMatch(/sandbox/);
        expect(policy).toMatch(/connect-src [^;]*\/api\/qd\/weather\/public\//);
        const js = await a.agent.get(script);
        expect(js.status).toBe(200);
        expect(js.text).toContain('/api/qd/weather/public/forecast');
        expect(js.text).not.toMatch(/innerHTML|insertAdjacentHTML|eval\(/);
        expect(js.text).toMatch(/Intl\.DateTimeFormat/);
        expect(js.text).toContain('The forecast is not available right now.');
        expect(res.text).toContain('Forecast for Paris &quot;&lt;b&gt;&quot;');
        expect(js.text).toContain('is-loading');
        expect(res.text).toMatch(/pack\.weather\.[0-9a-f]{20}\.css/);
        // the block is in the catalogue of the site under the plugin's name
        const cat = (await a.get(`/catalog?site=${site.id}`)).body.blocks.find((b: any) => b.type === 'weather:forecast');
        expect(cat).toMatchObject({ pack: { id: 'weather', name: 'Weather' } });
        void ADMIN;
    });
});
