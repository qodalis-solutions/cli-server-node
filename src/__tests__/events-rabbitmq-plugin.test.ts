/** The events-rabbitmq plugin in a server: the entry mounts the transport; without url or a long secret it leaves the server on memory. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { eventsRabbitmqPluginEntry } from '@qodalis/cli-server-plugin-events-rabbitmq';
import { createCliServer } from '../create-cli-server';

const URL = process.env.QCLI_TEST_RABBITMQ;
const SECRET = 'a-secret-that-is-at-least-32-characters-long';
const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const c of closers.splice(0)) await c().catch(() => undefined);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const dataDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'qcli-events-rmq-'));
    dirs.push(dir);
    return dir;
};

describe('events-rabbitmq as a server plugin', () => {
    it('without the plugin the rabbitmq option fails the start; without a url, or with a short secret, the entry is needs-configuration and the server stays on memory', async () => {
        await expect(createCliServer({ dataDir: dataDir(), events: { transport: 'rabbitmq' } }).startEvents()).rejects.toThrow(/events-rabbitmq/);
        for (const options of [{ secret: SECRET }, { url: 'amqp://guest:guest@127.0.0.1:1', secret: 'short' }]) {
            const cli = createCliServer({ dataDir: dataDir() });
            cli.builder.addPlugin(eventsRabbitmqPluginEntry, options);
            const states = await cli.serverPlugins.ready();
            expect(states.find((s) => s.name === 'events-rabbitmq')?.status).toBe('needs-configuration');
            await cli.startEvents();
            expect(cli.eventBus.transportName).toBe('memory');
        }
    });

    it.skipIf(!URL)('with the url and a secret the bus runs over RabbitMQ and a group acts', async () => {
        const exchange = `t${Math.random().toString(36).slice(2, 10)}`;
        const cli = createCliServer({ dataDir: dataDir(), events: { transport: 'rabbitmq' }, instanceId: 'copy-1' });
        cli.builder.addPlugin(eventsRabbitmqPluginEntry, { url: URL, secret: SECRET, exchange });
        await cli.serverPlugins.ready();
        await cli.startEvents();
        closers.push(() => cli.eventBus.stop());
        expect(cli.eventBus.transportName).toBe('rabbitmq');
        const got: string[] = [];
        cli.eventBus.subscribe('app:*', (e) => void got.push(e.type), { group: 'test.plugin' });
        await new Promise((r) => setTimeout(r, 200));
        await cli.eventBus.publish('app:one', { n: 1 });
        const end = Date.now() + 5000;
        while (got.length < 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
        expect(got).toEqual(['app:one']);
        // clean the broker
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const amqp = require('amqplib') as typeof import('amqplib');
        await cli.eventBus.stop();
        const connection = await amqp.connect(URL!);
        const channel = await connection.createChannel();
        for (const q of ['test.plugin', 'test.plugin.dead', ...['5s', '30s', '3m', '18m'].map((s) => `test.plugin.retry.${s}`)]) await channel.deleteQueue(`${exchange}.${q}`).catch(() => undefined);
        await connection.close();
        const second = await amqp.connect(URL!);
        await (await second.createChannel()).deleteExchange(exchange).catch(() => undefined);
        await second.close();
    });
});
