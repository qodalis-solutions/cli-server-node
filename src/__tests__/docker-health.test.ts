/** Each Docker host is in the health list from the start (`docker:<host>`): unknown until the engine answered once, failing when it cannot be reached (contract 37). */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { DOCKER, startDocker, type DockerHarness } from './docker/docker-test-helpers';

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
});
