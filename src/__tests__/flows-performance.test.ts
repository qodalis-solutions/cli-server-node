/**
 * Contract section 9a (performance), the rules that need a whole server: statements per run for inline and other steps, one
 * statement to claim a batch, no document read on the trigger path, the step catalog and schema built once per registry
 * signature, the start queue bound and batch size, lists reading no definition. The store-level counts are in
 * flows-store.test.ts (`statements of the SQL store`), the engine's in flows-engine.test.ts (`checkpoints and counted calls`)
 * and the trigger index in flows-triggers.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { startFlowsRig, type FlowsRig } from '../../scripts/flows-harness';
import { SYSTEM_CALLER } from '../../plugins/flows/index';
import { INSERT_BATCH_SIZE, MAX_PENDING_STARTS } from '../../plugins/flows/triggers';

const V1 = '/api/v1/qcli/flows';
const open: FlowsRig[] = [];
afterEach(async () => {
    for (const r of open.splice(0)) await r.close();
});
const rig = async (options: Parameters<typeof startFlowsRig>[0] = {}) => {
    const r = await startFlowsRig(options);
    open.push(r);
    return r;
};

const kind = (sql: string) => sql.trim().split(/\s+/)[0].toUpperCase();
const touch = {
    type: 'perf.touch',
    title: 'Touch',
    group: 'perf',
    ports: ['out'],
    configSchema: { type: 'object', properties: {} },
    async execute() {
        return { port: 'out', output: { ok: true } };
    },
};
const inlineTouch = { ...touch, type: 'perf.pure', inline: true };

function chain(type: string, count: number, trigger: object = { id: 'trigger', type: 'trigger.manual', config: {} }) {
    const nodes: object[] = [trigger];
    const edges: object[] = [];
    let prev = 'trigger';
    for (let i = 0; i < count; i++) {
        nodes.push({ id: `s${i}`, type, config: {} });
        edges.push({ id: `e${i}`, from: prev, to: `s${i}`, port: 'out' });
        prev = `s${i}`;
    }
    nodes.push({ id: 'done', type: 'control.end', config: {} });
    edges.push({ id: 'last', from: prev, to: 'done', port: 'out' });
    return { schema: 1, nodes, edges };
}

async function runOnce(r: FlowsRig, flowId: string) {
    r.reset();
    const { runId } = await r.flows.service.startRun(flowId, {}, SYSTEM_CALLER);
    const run = await r.flows.service.waitForRun(SYSTEM_CALLER, runId, { pollMs: 10, timeoutMs: 20_000 });
    expect(run.status).toBe('completed');
    // The worker may still be finishing its last write
    await new Promise((resolve) => setTimeout(resolve, 50));
    return [...r.statements];
}

/** Polls until `done` is true. */
async function until(done: () => Promise<boolean>, ms = 10_000): Promise<void> {
    const stop = Date.now() + ms;
    while (!(await done())) {
        if (Date.now() > stop) throw new Error('timed out');
        await new Promise((r) => setTimeout(r, 25));
    }
}

describe('flows performance (contract section 9a)', () => {
    it('statements per run: 50 inline steps are one checkpoint transaction, 10 steps with side effects a checkpoint before and after each', async () => {
        const r = await rig({ configure: (b) => b.addStep(touch).addStep(inlineTouch) });
        const pure = await r.publish('pure', chain('perf.pure', 50), false);
        const slow = await r.publish('slow', chain('perf.touch', 10), false);
        const pureStatements = await runOnce(r, pure.id);
        const slowStatements = await runOnce(r, slow.id);
        const begins = (list: string[]) => list.filter((s) => kind(s) === 'BEGIN').length;
        // The start of the run, its claim and the checkpoint at the end: the 50 pure steps cost no round trip of their own
        expect(begins(pureStatements)).toBe(3);
        // + the reads of the event waits for the events the run published (batch group flows.waits: no timer, a call reads once for what is ready)
        // A quiet machine needs 32. The count includes this test's own polls of the run (two reads each) and one read of the
        // event waits per batch, and a loaded machine adds one of either: the bound leaves room for that, far below one per step
        expect(pureStatements.length).toBeLessThanOrEqual(36);
        expect(pureStatements.filter((s) => /INSERT INTO "QcliFlowRunSteps"/.test(s))).toHaveLength(1);
        // A step with side effects: a checkpoint before it (its running row) and one when it finishes, the last two merge with the end
        expect(begins(slowStatements)).toBeGreaterThanOrEqual(10);
        expect(begins(slowStatements)).toBeLessThanOrEqual(2 * 10 + 3);
        expect(begins(slowStatements)).toBeGreaterThan(begins(pureStatements) + 8);
    });

    it('claiming a batch is one UPDATE however many runs it takes', async () => {
        const r = await rig();
        await r.flows.worker.drain();
        const flow = await r.publish('batch', chain('control.set', 0), false);
        for (let i = 0; i < 10; i++) await r.flows.service.startRun(flow.id, {}, SYSTEM_CALLER);
        r.reset();
        const claimed = await r.flows.store.claimRuns(new Date().toISOString(), 10, { token: 't', leaseUntil: new Date(Date.now() + 60_000).toISOString() }, () => 100);
        expect(claimed).toHaveLength(10);
        expect(r.statements.filter((s) => kind(s) === 'UPDATE')).toHaveLength(1);
        expect(r.statements.filter((s) => kind(s) === 'BEGIN')).toHaveLength(1);
    });

    it('the trigger path reads no document: matching events cost one dedup read, one insert and one counter update per batch', async () => {
        // The worker polls every 200 ms by default and the test now waits for the deliveries: keep it out of the statements
        const r = await rig({ workerIntervalMs: 3_600_000, maxParallelRuns: 0 });
        await r.flows.worker.drain();
        for (let i = 0; i < 5; i++) {
            await r.publish(`on-ping-${i}`, chain('control.set', 0, { id: 'trigger', type: 'trigger.event', config: { event: 'perf:ping' } }));
        }
        r.reset();
        for (let i = 0; i < 100; i++) await r.cli.eventBus.publish('perf:ping', { i });
        // The runs are stored inside the group's deliveries (contract 21.4): wait for them, not for a background writer
        await until(async () => (await r.flows.store.listRuns({ paging: { page: 1, size: 1, skip: 0 } } as never)).total === 500);
        await r.flows.triggers.flush();
        expect(r.flows.triggers.dropped).toBe(0);
        // (without the test's own polling of the run count)
        const statements = [...r.statements].filter((s) => !/^SELECT COUNT\(\*\) AS "N" FROM "QcliFlowRuns"/.test(s) && !/ORDER BY "CreatedAt" DESC, "Id" DESC LIMIT/.test(s));
        expect((await r.flows.store.listRuns({ paging: { page: 1, size: 1, skip: 0 } } as never)).total).toBe(500);
        // Reads: the dedup keys of a batch, and the grouped counters of the flows it touched; never a flow, version or run row
        // (the waits group reads its own table once per call of its batch handler: not the trigger path)
        const reads = statements.filter((s) => kind(s) === 'SELECT' && !/QcliFlowEventWaits/.test(s));
        for (const sql of reads) expect(sql).toMatch(/^SELECT ("DedupKey" FROM "QcliFlowRuns"|"FlowId", "Status", COUNT)/);
        // The runs are written inside the deliveries (contract 21.4): each delivered batch costs one dedup read, one insert and one counter read,
        // and the memory transport hands the events over in batches, not one by one
        const inserts = statements.filter((s) => /^INSERT INTO "QcliFlowRuns"/.test(s)).length;
        const dedupReads = reads.filter((s) => /^SELECT "DedupKey"/.test(s)).length;
        const counterReads = reads.length - dedupReads;
        const batches = dedupReads;
        expect(batches).toBeGreaterThan(0);
        expect(batches).toBeLessThan(100);
        // a batch of runs is one multi-row insert, or two when the driver's parameter limit splits it
        expect(inserts).toBeGreaterThanOrEqual(batches);
        expect(inserts).toBeLessThanOrEqual(batches * 2);
        expect(counterReads).toBe(batches);
        expect(statements.join('\n')).not.toMatch(/QcliFlowVersions/);
        // one transaction per delivered batch
        expect(statements.filter((s) => kind(s) === 'BEGIN').length).toBeLessThanOrEqual(batches + 2);
    });

    it('a burst of 10,500 events is stored in batches of at most 100, inside the deliveries, without a start dropped', async () => {
        expect(MAX_PENDING_STARTS).toBe(10_000);
        expect(INSERT_BATCH_SIZE).toBe(100);
        const r = await rig();
        await r.flows.worker.drain();
        await r.publish('burst', { ...chain('control.set', 0, { id: 'trigger', type: 'trigger.event', config: { event: 'perf:burst' } }), limits: { maxQueued: 100_000 } });
        const sizes: number[] = [];
        const insert = r.flows.store.insertRuns.bind(r.flows.store);
        r.flows.store.insertRuns = async (runs) => (sizes.push(runs.length), insert(runs));
        for (let i = 0; i < 10_500; i++) await r.cli.eventBus.publish('perf:burst', { i });
        await until(async () => sizes.reduce((a, b) => a + b, 0) === 10_500, 50_000);
        // the deliveries wait for their inserts, so the start queue never fills (it protects the schedule writer)
        expect(r.flows.triggers.dropped).toBe(0);
        expect(r.flows.triggers.peakPending).toBeLessThanOrEqual(200);
        expect(Math.max(...sizes)).toBeLessThanOrEqual(100);
    }, 60_000);

    it('a backlog is drained without waiting for the poll: 200 queued runs finish while the poll interval is a minute', async () => {
        const r = await rig({ workerIntervalMs: 60_000, maxParallelRuns: 10 });
        const flow = await r.publish('backlog', chain('control.set', 0), false);
        await r.flows.worker.drain();
        for (let i = 0; i < 200; i++) await r.flows.service.startRun(flow.id, {}, SYSTEM_CALLER);
        r.flows.worker.start();
        r.flows.worker.wake();
        const started = Date.now();
        await r.idle(20_000);
        expect(Date.now() - started).toBeLessThan(10_000);
        expect((await r.flows.store.listRuns({ paging: { page: 1, size: 1, skip: 0 }, status: ['completed'] } as never)).total).toBe(200);
    }, 30_000);

    it('GET /steps and GET /schema are built once per registry signature and answer 304 to their ETag', async () => {
        const r = await rig();
        const catalog = vi.spyOn(r.flows.registry, 'catalog');
        const first = await request(r.cli.app).get(`${V1}/steps`);
        for (let i = 0; i < 5; i++) await request(r.cli.app).get(`${V1}/steps`);
        const stepsBuilds = catalog.mock.calls.length;
        expect(stepsBuilds).toBeLessThanOrEqual(1);
        const schema = await request(r.cli.app).get(`${V1}/schema`);
        const afterFirstSchema = catalog.mock.calls.length;
        for (let i = 0; i < 5; i++) await request(r.cli.app).get(`${V1}/schema`);
        expect(catalog.mock.calls.length).toBe(afterFirstSchema);
        expect((await request(r.cli.app).get(`${V1}/steps`).set('If-None-Match', first.headers.etag)).status).toBe(304);
        expect((await request(r.cli.app).get(`${V1}/schema`).set('If-None-Match', schema.headers.etag)).status).toBe(304);
        expect(catalog.mock.calls.length).toBe(afterFirstSchema);
        // A registry change builds them again, once
        r.flows.registry.register(touch as never, 'perf');
        await request(r.cli.app).get(`${V1}/steps`);
        await request(r.cli.app).get(`${V1}/steps`);
        expect(catalog.mock.calls.length).toBe(afterFirstSchema + 1);
    });

    it('the lists of flows and runs read no definition, state, trigger, input or output column', async () => {
        const r = await rig();
        const flow = await r.publish('listed', chain('control.set', 0), false);
        await r.flows.service.startRun(flow.id, {}, SYSTEM_CALLER);
        await r.flows.triggers.flush();
        await new Promise((resolve) => setTimeout(resolve, 300));
        r.reset();
        expect((await request(r.cli.app).get(`${V1}?size=50`)).status).toBe(200);
        expect((await request(r.cli.app).get(`${V1}/runs?size=50`)).status).toBe(200);
        const listing = r.statements.join('\n');
        expect(listing).not.toMatch(/DraftJson|DraftDefinitionJson|DefinitionJson|StateJson|TriggerJson|InputJson|OutputJson/);
        expect(r.statements.filter((s) => kind(s) === 'SELECT').length).toBeLessThanOrEqual(6);
    });
});
