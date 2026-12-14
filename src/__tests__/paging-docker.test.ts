/** Paging of the Docker lists against the fake engine: containers (q, state, stack, all), images, volumes, networks, stacks, events (type). */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { DOCKER, startDocker, type DockerHarness } from './docker/docker-test-helpers';
import { expectPaged } from './paging-checks';

const harnesses: DockerHarness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe('docker lists page', () => {
    it('containers: q, state, stack and all filters, by name; without page the answer as before', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const url = `${DOCKER}/containers`;
        const plain = (await request(h.cli.app).get(url)).body;
        expect(Array.isArray(plain.containers)).toBe(true);
        const total = plain.containers.length;
        await expectPaged({ app: h.cli.app, url, total, idOf: (c) => c.id, compat: (body) => expect(body.containers).toHaveLength(total) });
        const names = (await request(h.cli.app).get(`${url}?page=1&size=100`)).body.items.map((c: any) => c.name);
        expect(names).toEqual([...names].sort());
        expect((await request(h.cli.app).get(`${url}?page=1&size=100`)).body.host).toBe('local');
        // filters run before paging
        const running = plain.containers.filter((c: any) => c.state === 'running').length;
        await expectPaged({ app: h.cli.app, url: `${url}?state=running`, total: running, idOf: (c) => c.id });
        const one = plain.containers[0];
        const byName = (await request(h.cli.app).get(`${url}?page=1&q=${one.name.toUpperCase()}`)).body;
        expect(byName.items.map((c: any) => c.id)).toContain(one.id);
        expect(byName.total).toBeLessThan(total + 1);
        const stack = plain.containers.find((c: any) => c.stack)?.stack as string;
        const inStack = plain.containers.filter((c: any) => c.stack === stack).length;
        await expectPaged({ app: h.cli.app, url: `${url}?stack=${stack}`, total: inStack, idOf: (c) => c.id });
        expect((await request(h.cli.app).get(`${url}?page=1&q=no-such-container-xyz`)).body).toMatchObject({ items: [], total: 0 });
        expect((await request(h.cli.app).get(`${url}?page=1&all=maybe`)).status).toBe(400);
    });

    it('stats for the ids of a page', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const page = (await request(h.cli.app).get(`${DOCKER}/containers?page=1&size=3&state=running`)).body.items;
        const stats = (await request(h.cli.app).get(`${DOCKER}/stats?ids=${page.map((c: any) => c.id).join(',')}`)).body;
        expect(stats.stats.map((s: any) => s.id).sort()).toEqual(page.map((c: any) => c.id).sort());
    });

    it.each([
        ['images', 'images', (r: any) => r.tags?.[0] ?? r.id, (r: any) => r.id],
        ['volumes', 'volumes', (r: any) => r.name, (r: any) => r.name],
        ['networks', 'networks', (r: any) => r.name, (r: any) => r.id],
        ['stacks', 'stacks', (r: any) => r.name, (r: any) => r.name],
    ])('%s: q filter, by name; without page the answer as before', async (path, key, text, idOf) => {
        const h = await startDocker();
        harnesses.push(h);
        const url = `${DOCKER}/${path}`;
        const plain = (await request(h.cli.app).get(url)).body;
        const total = plain[key].length;
        expect(total).toBeGreaterThanOrEqual(3);
        await expectPaged({ app: h.cli.app, url, total, idOf, compat: (body) => expect(body[key]).toHaveLength(total) });
        const needle = String(text(plain[key][0])).toUpperCase();
        const filtered = (await request(h.cli.app).get(`${url}?page=1&size=100&q=${encodeURIComponent(needle)}`)).body;
        expect(filtered.items.map(idOf)).toContain(idOf(plain[key][0]));
        expect(filtered.total).toBe(filtered.items.length);
        expect((await request(h.cli.app).get(`${url}?page=1&q=no-such-thing-xyz`)).body).toMatchObject({ items: [], total: 0 });
    });

    it('networks q also matches the subnets and the stack; volumes the stack; stacks the services', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const get = async (path: string, q: string) => (await request(h.cli.app).get(`${DOCKER}/${path}?page=1&size=100&q=${encodeURIComponent(q)}`)).body;
        const nets = (await request(h.cli.app).get(`${DOCKER}/networks`)).body.networks;
        const withSubnet = nets.find((n: any) => n.subnets.length);
        expect((await get('networks', withSubnet.subnets[0])).items.map((n: any) => n.id)).toContain(withSubnet.id);
        const withStack = nets.find((n: any) => n.stack);
        if (withStack) expect((await get('networks', withStack.stack)).items.map((n: any) => n.id)).toContain(withStack.id);
        const vols = (await request(h.cli.app).get(`${DOCKER}/volumes`)).body.volumes;
        const volStack = vols.find((v: any) => v.stack);
        if (volStack) expect((await get('volumes', volStack.stack)).items.map((v: any) => v.name)).toContain(volStack.name);
        const stacks = (await request(h.cli.app).get(`${DOCKER}/stacks`)).body.stacks;
        const withService = stacks.find((s: any) => s.services.length);
        expect((await get('stacks', withService.services[0])).items.map((s: any) => s.name)).toContain(withService.name);
    });

    it('events: newest first, filtered by type, paged; without page the events as before', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const url = `${DOCKER}/events`;
        const plain = (await request(h.cli.app).get(url)).body;
        expect(plain.events.length).toBeGreaterThan(2);
        await expectPaged({ app: h.cli.app, url, total: plain.events.length, idOf: (e) => JSON.stringify(e), compat: (body) => expect(body.events).toHaveLength(plain.events.length) });
        const type = plain.events[0].type as string;
        const ofType = plain.events.filter((e: any) => e.type === type).length;
        await expectPaged({ app: h.cli.app, url: `${url}?type=${type}`, total: ofType, idOf: (e) => JSON.stringify(e) });
        expect((await request(h.cli.app).get(`${url}?page=1&size=100`)).body.items.map((e: any) => e.time)).toEqual(plain.events.map((e: any) => e.time));
    });
});
