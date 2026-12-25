/**
 * A smoke measurement of the flows plugin (not part of `npm test`): `npm run smoke:flows [-- --flows 200 --events 2000 --steps 50 --runs 500]`.
 * Scenario 1: N flows enabled on one event type, M events published, time until every run completed.
 * Scenario 2: one flow of K inline steps run R times. SQLite file store, statements counted, memory read before and after.
 */
import { startFlowsRig, type FlowsRig } from './flows-harness';
import { SYSTEM_CALLER } from '../plugins/flows/index';

const arg = (name: string, fallback: number): number => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? Number(process.argv[i + 1]) : fallback;
};
const FLOWS = arg('flows', 200);
const EVENT_COUNT = arg('events', 2000);
const STEPS = arg('steps', 50);
const RUNS = arg('runs', 500);
// --events-transport rabbitmq runs the bus over RabbitMQ (the broker URL in QCLI_TEST_RABBITMQ)
// --events-transport database [--events-db sqlite|postgres] runs the bus over the database transport (postgres: the URL in QCLI_TEST_POSTGRES)
const flagValue = (name: string): string | undefined => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
};
const EVENTS_OPTION = flagValue('events-transport') === 'rabbitmq' ? ({ transport: 'rabbitmq', dialect: 'sqlite', brokerUrl: process.env.QCLI_TEST_RABBITMQ } as const) : flagValue('events-transport') === 'database' ? ({ transport: 'database', dialect: flagValue('events-db') === 'postgres' ? 'postgres' : 'sqlite', url: process.env.QCLI_TEST_POSTGRES ?? process.env.FLOWS_TEST_PG, ...(flagValue('events-batch-ms') !== undefined ? { batchWindowMs: Number(flagValue('events-batch-ms')) } : {}) } as const) : undefined;
// --burst publishes every event without waiting (the start queue overflows and drops by design); the default paces the publisher
const BURST = process.argv.includes('--burst');
const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;
const memory = () => {
    global.gc?.();
    const m = process.memoryUsage();
    return { rss: m.rss, heap: m.heapUsed };
};

async function eventScenario(): Promise<void> {
    const rig = await startFlowsRig({ maxParallelRuns: 20, keepStatements: false, events: EVENTS_OPTION });
    try {
        const definition = (n: number) => ({
            schema: 1,
            limits: { maxQueued: 100_000 },
            nodes: [
                { id: 'trigger', type: 'trigger.event', config: { event: 'smoke:ping' } },
                { id: 'set', type: 'control.set', config: { values: { n, v: '{{ trigger.data.i }}' } } },
                { id: 'done', type: 'control.end', config: {} },
            ],
            edges: [
                { id: 'e1', from: 'trigger', to: 'set', port: 'out' },
                { id: 'e2', from: 'set', to: 'done', port: 'out' },
            ],
        });
        for (let i = 0; i < FLOWS; i++) await rig.publish(`smoke-${i}`, definition(i));
        const before = memory();
        rig.reset();
        const started = process.hrtime.bigint();
        let peakWait = 0;
        // The backlog of each group of the events transport, sampled while the run goes on
        const peakPending: Record<string, number> = {};
        const sampler = setInterval(() => void rig.cli.eventBus.transportStats().then((st) => st.groups.forEach((g) => (peakPending[g.group] = Math.max(peakPending[g.group] ?? 0, g.pending + g.inFlight)))).catch(() => undefined), 250);
        for (let i = 0; i < EVENT_COUNT; i++) {
            // Paced: keep the start queue at half its bound, so nothing is dropped and the run rate is what the store sustains
            while (!BURST && rig.flows.triggers.queuedStarts > 5000) await new Promise((r) => setTimeout(r, 2));
            await rig.cli.eventBus.publish('smoke:ping', { i });
            peakWait = Math.max(peakWait, rig.flows.triggers.queuedStarts);
        }
        const publishMs = Number(process.hrtime.bigint() - started) / 1e6;
        await rig.idle(600_000);
        const totalMs = Number(process.hrtime.bigint() - started) / 1e6;
        await rig.drain();
        clearInterval(sampler);
        const drainedMs = Number(process.hrtime.bigint() - started) / 1e6;
        const runs = (await rig.flows.store.listRuns({ paging: { page: 1, size: 1, skip: 0 }, status: ['completed'] } as never)).total;
        const after = memory();
        const byKind = { ...rig.kinds };
        const statementCount = Object.values(byKind).reduce((a, b) => a + b, 0);
        console.log(`\nScenario 1: ${FLOWS} flows on one event type, ${EVENT_COUNT} events -> ${FLOWS * EVENT_COUNT} runs expected`);
        console.log(`  ${BURST ? 'burst publish loop (no waiting)' : 'paced publish loop (incl. waits)'}:  ${publishMs.toFixed(0)} ms for ${EVENT_COUNT} events`);
        console.log(`  all runs completed:               ${totalMs.toFixed(0)} ms, ${runs} completed, dropped ${rig.flows.triggers.dropped}`);
        console.log(`  throughput:                       ${((runs / totalMs) * 1000).toFixed(0)} runs/s`);
        console.log(`  peak backlog per group (pending + in flight, sampled every 250 ms): ${JSON.stringify(peakPending)}`);
        if (EVENTS_OPTION) console.log(`  events transport drained:         ${drainedMs.toFixed(0)} ms (every group delivered what it was given)`);
        console.log(`  statements:                       ${statementCount} total, ${(statementCount / Math.max(1, runs)).toFixed(2)} per run, by kind ${JSON.stringify(byKind)}`);
        const slowest = [...rig.timings.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 8);
        console.log('  time by statement (top 8): ' + slowest.map(([k, v]) => `${v.ms.toFixed(0)} ms / ${v.calls} calls: ${k}`).join('\n                             '));
        console.log(`  peak start queue:                 ${rig.flows.triggers.peakPending}`);
        if (EVENTS_OPTION) console.log(`  events transport statements:      ${Object.values(rig.eventKinds).reduce((a, b) => a + b, 0)} by kind ${JSON.stringify(rig.eventKinds)}`);
        console.log(`  memory rss / heap:                ${mb(before.rss)} / ${mb(before.heap)} -> ${mb(after.rss)} / ${mb(after.heap)}`);
    } finally {
        await rig.close();
    }
}

async function inlineScenario(): Promise<void> {
    const rig: FlowsRig = await startFlowsRig({ maxParallelRuns: 20, keepStatements: false, events: EVENTS_OPTION });
    try {
        const nodes: object[] = [{ id: 'trigger', type: 'trigger.manual', config: {} }];
        const edges: object[] = [];
        let prev = 'trigger';
        for (let i = 0; i < STEPS; i++) {
            nodes.push({ id: `s${i}`, type: 'control.set', config: { values: { [`k${i}`]: `{{ ${i} + 1 }}` } } });
            edges.push({ id: `e${i}`, from: prev, to: `s${i}`, port: 'out' });
            prev = `s${i}`;
        }
        nodes.push({ id: 'done', type: 'control.end', config: {} });
        edges.push({ id: 'last', from: prev, to: 'done', port: 'out' });
        const flow = await rig.publish('inline-chain', { schema: 1, nodes, edges }, false);
        const before = memory();
        rig.reset();
        const started = process.hrtime.bigint();
        for (let i = 0; i < RUNS; i++) await rig.flows.service.startRun(flow.id, {}, SYSTEM_CALLER);
        await rig.idle(600_000);
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        const runs = (await rig.flows.store.listRuns({ paging: { page: 1, size: 1, skip: 0 }, status: ['completed'] } as never)).total;
        const after = memory();
        const statementCount = Object.values(rig.kinds).reduce((a, b) => a + b, 0);
        const transactions = rig.kinds.BEGIN ?? 0;
        console.log(`\nScenario 2: 1 flow of ${STEPS} inline steps, ${RUNS} runs`);
        console.log(`  all runs completed:               ${ms.toFixed(0)} ms, ${runs} completed (${((runs / ms) * 1000).toFixed(0)} runs/s, ${(ms / RUNS).toFixed(2)} ms per run)`);
        console.log(`  statements:                       ${statementCount} total, ${(statementCount / Math.max(1, runs)).toFixed(2)} per run, ${(transactions / Math.max(1, runs)).toFixed(2)} transactions per run`);
        console.log(`  memory rss / heap:                ${mb(before.rss)} / ${mb(before.heap)} -> ${mb(after.rss)} / ${mb(after.heap)}`);
    } finally {
        await rig.close();
    }
}

(async () => {
    console.log(`flows smoke measurement: SQLite file store (WAL), events transport ${EVENTS_OPTION ? (EVENTS_OPTION.transport === 'rabbitmq' ? 'rabbitmq' : `database on ${EVENTS_OPTION.dialect}`) : 'memory'}, ${process.version}`);
    await eventScenario();
    await inlineScenario();
    process.exit(0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
