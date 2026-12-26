/** Each Docker host is in the health list from the start (`docker:<host>`): unknown until the engine answered once, failing when it cannot be reached (contract 37). */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { DOCKER, startDocker, type DockerHarness } from './docker/docker-test-helpers';
import { EngineClient } from '../../plugins/docker/engine';

const harnesses: DockerHarness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe('docker health', () => {
    it('lists the local host at start as unknown, ok once the engine answered, failing when it cannot be reached, ok again after', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const entry = () => h.cli.serviceHealth.get('docker:local');
        expect(entry()).toMatchObject({ id: 'docker:local', name: 'Docker: local', state: 'unknown' });
        expect(entry()?.description).toBeTruthy();
        await request(h.cli.app).get(`${DOCKER}/containers`).expect(200);
        expect(entry()?.state).toBe('ok');
        const good = h.settings.endpoint;
        h.settings.endpoint = 'tcp://127.0.0.1:1';
        await request(h.cli.app).get(`${DOCKER}/containers`);
        expect(entry()).toMatchObject({ state: 'failing' });
        expect(entry()?.lastError).toMatch(/cannot reach Docker/);
        expect((await h.cli.attention.collectAsync(true)).items.map((i) => i.id)).toContain('service:docker:local');
        h.settings.endpoint = good;
        await request(h.cli.app).get(`${DOCKER}/containers`).expect(200);
        expect(entry()?.state).toBe('ok');
    });

    it('an engine that answers with an error is reachable: the entry stays ok', async () => {
        const h = await startDocker({ engine: { failRequests: [{ method: 'GET', path: /^\/containers\/json/, status: 500, message: 'boom' }] } });
        harnesses.push(h);
        await request(h.cli.app).get(`${DOCKER}/containers`);
        expect(h.cli.serviceHealth.get('docker:local')?.state).toBe('ok');
    });

    it('leaves the list when the plugin stops', async () => {
        const h = await startDocker();
        harnesses.push(h);
        await h.plugin.dispose();
        expect(h.cli.serviceHealth.get('docker:local')).toBeUndefined();
    });

    it('a host removed from the settings leaves the list at once, even when it was failing, and a late report does not bring it back', async () => {
        const h = await startDocker();
        harnesses.push(h);
        h.settings.hosts = { remote: { endpoint: 'tcp://127.0.0.1:1' } } as never;
        await request(h.cli.app).get(`${DOCKER}/hosts`);
        expect(h.cli.serviceHealth.get('docker:remote')?.state).toBe('failing');
        const client = h.plugin.service.host('remote').client;
        h.settings.hosts = {} as never;
        await request(h.cli.app).get(`${DOCKER}/containers`);
        expect(h.cli.serviceHealth.get('docker:remote')).toBeUndefined();
        client.reach!.failing('a request that was still in flight');
        expect(h.cli.serviceHealth.get('docker:remote')).toBeUndefined();
    });

    it('a request that timed out or was aborted on a working connection does not flip the entry; a refused connection does', async () => {
        const h = await startDocker({ engine: { hang: /^\/containers\/json/ } });
        harnesses.push(h);
        const failing: string[] = [];
        const client = new EngineClient('t', { endpoint: h.settings.endpoint } as never, 150);
        client.reach = { ok: () => undefined, failing: (e) => void failing.push(String(e)) };
        await expect(client.json('GET', '/containers/json')).rejects.toThrow(/timed out/);
        const abort = new AbortController();
        const streaming = client.stream('GET', '/containers/json', { signal: abort.signal });
        setTimeout(() => abort.abort(), 30);
        await expect(streaming).rejects.toThrow(/aborted/);
        expect(failing).toEqual([]);
        const refused = new EngineClient('r', { endpoint: 'tcp://127.0.0.1:1' } as never, 150);
        refused.reach = { ok: () => undefined, failing: (e) => void failing.push(String(e)) };
        await expect(refused.json('GET', '/version')).rejects.toThrow(/cannot reach/);
        expect(failing).toHaveLength(1);
    });
});
