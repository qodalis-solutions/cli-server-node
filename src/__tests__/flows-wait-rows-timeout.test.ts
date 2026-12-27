/**
 * A step that parks on events and leaves by its timeout drops the event-wait rows of that visit at once, not when the run ends
 * (a plugin's step with `ctx.events.wait`, and `control.waitForEvent`), on the memory and the SQL store.
 */
import Database from 'better-sqlite3';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import type { FlowStepType } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { SqlFlowsStore } from '../../plugins/flows/sql-store';
import type { FlowsStore } from '../../plugins/flows/store';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T | undefined> | T | undefined, ms = 8000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
        const v = await read();
        if (v) return v;
        if (Date.now() > end) throw new Error('timed out waiting');
        await sleep(20);
    }
}

const hold: FlowStepType = {
    type: 'demo.hold',
    title: 'Hold',
    group: 'Demo',
    ports: ['out', 'timeout'],
    configSchema: { type: 'object', properties: { key: { type: 'string' }, timeout: { type: 'string' } }, required: ['key'] },
    parksOnEvents: true,
    async execute(ctx) {
        const ms = ctx.config.timeout === '1s' ? 1000 : 600_000;
        const until = new Date(ctx.now().getTime() + ms).toISOString();
        await ctx.events!.wait([{ event: 'demo:ping' }], { until });
        return { wait: { signal: true, until, note: { event: 'demo:ping' } } };
    },
    resolveWait: () => ({ port: 'out', output: {} }),
};

const stores: Array<[string, () => { store: FlowsStore; close: () => void }]> = [
    ['memory', () => ({ store: new MemoryFlowsStore(), close: () => undefined })],
    [
        'sqlite',
        () => {
            const db = new Database(':memory:');
            return { store: new SqlFlowsStore({ connection: sqliteConnection(db) }), close: () => db.close() };
        },
    ],
];

const open: Array<{ cli: CliServerResult; flows: CliFlowsPluginResult; close: () => void }> = [];
afterEach(async () => {
    for (const w of open.splice(0)) {
        await w.flows.dispose();
        w.cli.eventSocketManager.dispose();
        w.cli.logSocketManager.dispose();
        w.close();
    }
});

describe.each(stores)('event-wait rows after a timeout (%s store)', (_label, make) => {
    it.each([
        ['a plugin step', { type: 'demo.hold', config: { key: 'a', timeout: '1s' } }],
        ['control.waitForEvent', { type: 'control.waitForEvent', config: { event: 'demo:ping', timeout: '1s' } }],
    ])('%s: the rows of the visit are gone once it left by timeout, while the run goes on waiting', async (_name, step) => {
        const { store, close } = make();
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const demo = { prefix: '/api/v1/qcli/demo', router: express.Router(), flowSteps: { plugin: 'demo', steps: [hold] } };
        const flows = new CliFlowsBuilder().useStore(store).setConsoleDir(false).setSettings(() => ({ maxParallelRuns: 10, workerIntervalMs: 50 })).build();
        cli.mountPlugin(demo);
        cli.mountPlugin(flows);
        await flows.ready;
        await cli.startEvents();
        open.push({ cli, flows, close });
        // step waits 1 s and times out; then `second` waits ten minutes, so the run is still alive when the rows are read
        const created = await flows.service.create(SYSTEM_CALLER, {
            name: 'f',
            definition: {
                schema: 1,
                nodes: [
                    { id: 'trigger', type: 'trigger.manual', config: {} },
                    { id: 'first', ...step },
                    { id: 'second', type: 'demo.hold', config: { key: 'b' } },
                    { id: 'end', type: 'control.end', config: {} },
                ],
                edges: [
                    { id: 'e1', from: 'trigger', to: 'first', port: 'out' },
                    { id: 'e2', from: 'first', to: 'second', port: 'timeout' },
                    { id: 'e3', from: 'second', to: 'end', port: 'out' },
                ],
            } as never,
        });
        await flows.service.publish(SYSTEM_CALLER, created.id, {});
        const { runId } = await flows.service.startRun('f', {}, SYSTEM_CALLER);
        await until(async () => (await flows.store.eventWaitsOfTypes(['demo:ping'])).some((r) => r.stepId === 'first') || undefined);
        // `second` parked: its row exists, and the rows of `first` were deleted when it left by timeout
        await until(async () => (await flows.store.eventWaitsOfTypes(['demo:ping'])).some((r) => r.stepId === 'second') || undefined);
        const rows = await flows.store.eventWaitsOfTypes(['demo:ping']);
        expect((await flows.service.run(SYSTEM_CALLER, runId)).status).toBe('waiting');
        expect(rows.filter((r) => r.runId === runId).map((r) => r.stepId)).toEqual(['second']);
    });
});
