/** The choice providers of the Docker plugin: `docker.hosts` and `docker.containers` (param `host`), for docker:read. */
import { afterEach, describe, expect, it } from 'vitest';
import { cliConfigContext } from '@qodalis/cli-server-abstractions';
import { startDocker, type DockerHarness } from './docker/docker-test-helpers';

const harnesses: DockerHarness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});
const as = (permissions: string[]) => cliConfigContext({ permissions }, 'api');
const start = async (options: Parameters<typeof startDocker>[0] = {}) => {
    const h = await startDocker(options);
    harnesses.push(h);
    return h;
};

describe('docker.hosts', () => {
    it('lists local first (the default) and the valid hosts; a host with an invalid name or no endpoint is left out', async () => {
        const h = await start();
        h.settings.hosts = { west: { endpoint: 'tcp://10.0.0.5:2376' }, 'Bad Name': { endpoint: 'tcp://x:1' }, noend: {} as never };
        const res = await h.cli.builder.choices.list('docker.hosts', { params: {}, caller: as(['docker:read']) });
        expect(res.items.map((i) => i.value)).toEqual(['local', 'west']);
        expect(res.items[0]).toMatchObject({ badge: 'default' });
        expect(res.items[1].description).toBe('tcp://10.0.0.5:2376');
        expect(JSON.stringify(res)).not.toContain('tlsKey');
    });

    it('answers an empty list to a caller without docker:read (the setting form still works for config:read)', async () => {
        const h = await start();
        expect(await h.cli.builder.choices.list('docker.hosts', { params: {}, caller: as(['commands:execute']) })).toEqual({ items: [], total: 0 });
        expect((await h.cli.builder.choices.list('docker.hosts', { params: {}, caller: as(['config:read']) })).total).toBe(1);
    });
});

describe('docker.containers', () => {
    it('lists the containers of the host (stopped ones too) by name without a leading slash, with the image and the state', async () => {
        const h = await start();
        const res = await h.cli.builder.choices.list('docker.containers', { params: {}, caller: as(['docker:read']) });
        expect(res.total).toBeGreaterThanOrEqual(8);
        const web = res.items.find((i) => i.value === 'web')!;
        expect(web).toBeTruthy();
        expect(web.value.startsWith('/')).toBe(false);
        expect(web.description).toBeTruthy();
        expect((await h.cli.builder.choices.list('docker.containers', { params: {}, q: 'we', caller: as(['docker:read']) })).items.every((i) => i.value.includes('we') || (i.label ?? '').includes('we'))).toBe(true);
    });

    it('a hidden container is not listed; an unknown or unreachable host is an empty list, not an error; no docker:read is an empty list', async () => {
        const h = await start({ settings: { hide: ['web'] } });
        const res = await h.cli.builder.choices.list('docker.containers', { params: { host: 'local' }, caller: as(['docker:read']) });
        expect(res.items.some((i) => i.value === 'web')).toBe(false);
        expect(await h.cli.builder.choices.list('docker.containers', { params: { host: 'nowhere' }, caller: as(['docker:read']) })).toEqual({ items: [], total: 0 });
        h.settings.hosts = { dead: { endpoint: 'tcp://127.0.0.1:1' } };
        expect(await h.cli.builder.choices.list('docker.containers', { params: { host: 'dead' }, caller: as(['docker:read']) })).toEqual({ items: [], total: 0 });
        expect(await h.cli.builder.choices.list('docker.containers', { params: {}, caller: as([]) })).toEqual({ items: [], total: 0 });
    });
});
