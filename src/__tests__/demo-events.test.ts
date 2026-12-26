/** The demo's events: declared with audiences, `demo fail-event` ends as a dead letter that can be replayed or discarded. */
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createCliServer } from '../create-cli-server';
import { MemoryEventTransport } from '../events/memory-event-transport';
import { DemoModule } from '../../demo/src/demo-module';
import { DEMO_EVENTS, registerDemoEvents } from '../../demo/src/demo-events';
import type { CliEventCatalog } from '../events/cli-event-catalog';
import { runCommand } from './command-test-helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function demo() {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    cli.builder.addModule(new DemoModule());
    cli.eventBus.useTransport(new MemoryEventTransport({ retryDelay: () => 5 }));
    await cli.startEvents();
    registerDemoEvents(cli.builder.pluginServices.get<CliEventCatalog>('events.catalog')!, cli.eventBus);
    return cli;
}

describe('the demo events', () => {
    it('every demo type is declared with an audience and a schema; demo:ping is publishable, the others are not', async () => {
        const cli = await demo();
        const catalog = cli.builder.pluginServices.get<CliEventCatalog>('events.catalog')!;
        for (const e of DEMO_EVENTS) {
            const entry = catalog.find(e.type)!;
            expect(entry.source).toBe('demo');
            expect(entry.audience).toBeDefined();
            expect(entry.schema).toBeDefined();
        }
        expect(catalog.find('demo:ping')?.publishable).toBe(true);
        expect(catalog.find('demo:order-placed')?.publishable).toBeUndefined();
        expect(catalog.find('demo:order-placed')?.audience).toEqual({ permission: 'demo:read' });
    });

    it('demo fail-event: the group fails, retries, and the event is a dead letter that can be replayed (fails again) and discarded', async () => {
        const cli = await demo();
        expect((await runCommand(cli, 'demo fail-event')).exitCode).toBe(0);
        await sleep(150);
        const dead = await request(cli.app).get('/api/v1/qcli/events/dead-letters?group=demo.always-fails').expect(200);
        expect(dead.body.total).toBe(1);
        expect(dead.body.items[0]).toMatchObject({ attempts: 3, error: 'the demo group always fails', event: { type: 'demo:fail' } });
        expect((await request(cli.app).post('/api/v1/qcli/events/dead-letters/replay').send({ group: 'demo.always-fails' }).expect(200)).body).toMatchObject({ replayed: 1, more: false });
        await sleep(150);
        expect((await request(cli.app).get('/api/v1/qcli/events/dead-letters?group=demo.always-fails')).body.total).toBe(1);
        expect((await request(cli.app).post('/api/v1/qcli/events/dead-letters/discard').send({ group: 'demo.always-fails' }).expect(200)).body).toMatchObject({ discarded: 1, more: false });
        expect((await runCommand(cli, 'demo order')).exitCode).toBe(0);
    });
});
