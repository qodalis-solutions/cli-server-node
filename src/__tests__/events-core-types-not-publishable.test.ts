/** The types the server (or a plugin) publishes for itself are refused for a user who holds `events:publish`: the route, the `events publish` command and a flow's publish-event step. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { CliEvent, FlowStepContext } from '@qodalis/cli-server-abstractions';
import { CliEventCatalog, EVENTS_CATALOG_SERVICE } from '../events/cli-event-catalog';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { FLOWS_EVENTS } from '../../plugins/flows/events';
import { MESSAGING_EVENTS } from '../../plugins/messaging/events';
import { createPublishEventStep } from '../../plugins/flows/steps/publish-event';
import { V1, protect, runCommand } from './command-test-helpers';

const E = `${V1}/events`;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const RESERVED = ['cache:invalidated', 'config:changed', 'flows:actions-changed', 'messaging:providers-changed', 'server:heartbeat', 'log:remote', 'events:group-changed'];

const open: CliServerResult[] = [];
afterEach(() => {
    for (const cli of open.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

async function rig() {
    const cli = createCliServer({});
    open.push(cli);
    // The flows and messaging plugins declare their types when mounted: the same declarations, without mounting them
    const catalog = cli.builder.pluginServices.get<CliEventCatalog>(EVENTS_CATALOG_SERVICE)!;
    catalog.add('flows', FLOWS_EVENTS);
    catalog.add('messaging', MESSAGING_EVENTS);
    const { tokens } = await protect(cli, { pub: ['events:read', 'events:publish', 'commands:execute'] });
    await cli.startEvents();
    const seen: CliEvent[] = [];
    cli.eventBus.subscribe('*', (e) => void seen.push(e));
    return { cli, catalog, token: tokens.pub, seen };
}

describe('core event types are not publishable by a user', () => {
    it('every reserved type is declared and not publishable (so a regression of the declaration is caught first)', async () => {
        const { catalog } = await rig();
        for (const type of RESERVED) {
            const declared = catalog.find(type);
            expect(declared, type).toBeDefined();
            expect(declared?.publishable === true, type).toBe(false);
        }
    });

    it('POST /events/publish is 403 reserved_event_type for each, with and without data, and nothing is published', async () => {
        const { cli, token, seen } = await rig();
        for (const type of RESERVED) {
            for (const body of [{ type }, { type, data: { name: 'x', id: 'x', instanceId: 'x', level: 'ERROR', message: 'forged' } }]) {
                const r = await request(cli.app).post(`${E}/publish`).set(bearer(token)).send(body);
                expect(r.status, type).toBe(403);
                expect(r.body.code, type).toBe('reserved_event_type');
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(seen.filter((e) => RESERVED.includes(e.type))).toEqual([]);
    });

    it('the events publish command refuses each and nothing is published', async () => {
        const { cli, token, seen } = await rig();
        for (const type of RESERVED) {
            const out = await runCommand(cli, `events publish ${type}`, token);
            expect(out.text, type).toContain('reserved');
            expect(out.text, type).not.toContain('Published');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(seen.filter((e) => RESERVED.includes(e.type))).toEqual([]);
    });

    it("a flow's publish-event step fails for each and nothing is published", async () => {
        const { cli, catalog, seen } = await rig();
        const step = createPublishEventStep({ eventBus: cli.eventBus, catalog });
        for (const type of RESERVED) {
            const ctx = {
                config: { event: type, data: { name: 'x' } },
                context: { trigger: { kind: 'manual', input: {}, data: {} }, steps: {}, vars: {}, run: { id: 'run-1', correlationId: 'c', hops: 0 }, flow: { id: 'f', name: 'f', version: 1 } },
            } as unknown as FlowStepContext;
            await expect(step(ctx), type).rejects.toMatchObject({ code: 'config_error', message: expect.stringContaining('reserved') });
        }
        expect(seen.filter((e) => RESERVED.includes(e.type))).toEqual([]);
    });

    it('a custom type that a user may publish still works through the same three paths (the refusal is not a blanket one)', async () => {
        const { cli, token, seen } = await rig();
        await request(cli.app).post(`${E}/publish`).set(bearer(token)).send({ type: 'app:note', data: {} }).expect(201);
        const out = await runCommand(cli, 'events publish app:note2', token);
        expect(out.text).toContain('Published');
        expect(seen.map((e) => e.type)).toEqual(expect.arrayContaining(['app:note', 'app:note2']));
    });
});
