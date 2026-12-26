/** Every official group has a title and the source of its plugin, also when the plugin was built with the server's own bus. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { EVENT_GROUP_DECLARATIONS } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder } from '../../plugins/flows/index';
import { CliJobsBuilder } from '../../plugins/jobs/index';
import { V1 } from './command-test-helpers';

const open: CliServerResult[] = [];
afterEach(() => {
    for (const cli of open.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

describe('official groups: title and source', () => {
    it('the shared list gives each group a title', () => {
        for (const [name, d] of Object.entries(EVENT_GROUP_DECLARATIONS)) expect(d.title.length, name).toBeGreaterThan(5);
    });

    it('GET /events/groups lists the plugin as the source and the title, for a plugin built with the host bus too', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        open.push(cli);
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).setTaskSweep(0).setSettings(() => ({ maxParallelRuns: 10, workerIntervalMs: 50 })).build();
        cli.mountPlugin(flows);
        cli.mountPlugin(new CliJobsBuilder().build(cli.eventBus));
        await flows.ready;
        await cli.startEvents();
        const items = (await request(cli.app).get(`${V1}/events/groups?size=100`).expect(200)).body.items as Array<{ group: string; source: string; title?: string }>;
        const by = (g: string) => items.find((i) => i.group === g);
        expect(by('jobs.events')).toMatchObject({ source: '@qodalis/cli-server-plugin-jobs', title: EVENT_GROUP_DECLARATIONS['jobs.events'].title });
        expect(by('flows.triggers')).toMatchObject({ source: '@qodalis/cli-server-plugin-flows', title: EVENT_GROUP_DECLARATIONS['flows.triggers'].title });
        expect(by('flows.waits')).toMatchObject({ source: '@qodalis/cli-server-plugin-flows', title: EVENT_GROUP_DECLARATIONS['flows.waits'].title });
        for (const g of items) expect(g.source, g.group).not.toBe('core');
        await flows.dispose();
    });
});
