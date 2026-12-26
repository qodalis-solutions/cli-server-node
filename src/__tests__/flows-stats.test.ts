/** `GET /flows/stats` (contract 25.1): the shared vectors on the memory and SQLite stores, the 5,000 sample cap, range, permission, route order. */
import { afterAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { join } from 'path';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { SqlFlowsStore } from '../../plugins/flows/sql-store';
import { FlowsService, type FlowsCaller } from '../../plugins/flows/service';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import { FlowsError } from '../../plugins/flows/errors';
import type { FlowRecord, FlowRunRecord, FlowRunStatus, FlowsStore } from '../../plugins/flows/store';

interface VectorRun {
    id: string;
    flowId: string;
    flowName: string;
    status: FlowRunStatus;
    createdAt: string;
    startedAt: string | null;
    completedAt: string | null;
    waitSince: string | null;
    error: { code: string; message: string } | null;
    debug?: boolean;
}
interface Scenario {
    name: string;
    now: string;
    flows: Array<{ id: string; name: string; enabled: boolean }>;
    runs: VectorRun[];
    cases: Array<{ range: string; expected: unknown }>;
}
interface Vectors {
    rules: Scenario[];
    now: string;
    flows: Array<{ id: string; name: string; enabled: boolean }>;
    runs: VectorRun[];
    cases: Array<{ range: string; noRuns?: boolean; expected: unknown }>;
}
const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-flows-stats-vectors.json'), 'utf8')) as Vectors;

const T = '2026-12-01T00:00:00.000Z';
const flowRecord = (id: string, name: string, enabled: boolean): FlowRecord => ({
    id,
    name,
    title: name,
    description: '',
    enabled,
    publishedVersion: null,
    hasDraftChanges: true,
    trigger: { type: 'trigger.manual' },
    limits: { maxConcurrentRuns: 10, overlap: 'queue', maxQueued: 1000 },
    runners: null,
    origin: 'ui',
    originSource: null,
    originDetail: null,
    contentHash: null,
    missing: false,
    enabledBySource: false,
    lastRun: null,
    createdAt: T,
    createdBy: 'root',
    updatedAt: T,
    updatedBy: 'root',
    draft: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }], edges: [] },
    draftRevision: 1,
});

const runRecord = (r: VectorRun): FlowRunRecord => ({
    id: r.id,
    flowId: r.flowId,
    flowName: r.flowName,
    flowVersion: 1,
    status: r.status,
    error: r.error,
    correlationId: `c-${r.id}`,
    hops: 0,
    cancelRequested: false,
    startedBy: null,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    waitSince: r.waitSince,
    ...(r.debug ? { debug: true } : {}),
    wakeAt: null,
    trigger: { kind: 'manual' },
    input: {},
    state: { tokens: [], vars: {}, steps: {}, visits: {}, stepCount: 0 },
    output: null,
    draftDefinition: null,
    dedupKey: null,
    claimToken: null,
    leaseUntil: null,
});

const reader: FlowsCaller = { userId: 'u1', userName: 'alice', can: (p) => p === 'flows:read', permissions: ['flows:read'] };
const nobody: FlowsCaller = { userId: 'u2', userName: 'bob', can: () => false, permissions: [] };

function serviceOver(store: FlowsStore, now: string) {
    const registry = new FlowStepRegistry();
    registerBuiltInSteps(registry);
    return new FlowsService({ store, registry, eventBus: { publish: async () => undefined, subscribe: () => () => undefined }, clock: () => new Date(now), permissions: { has: () => true } });
}

async function seed(store: FlowsStore, runs: VectorRun[], flows = vectors.flows) {
    for (const f of flows) await store.insertFlow(flowRecord(f.id, f.name, f.enabled));
    await store.insertRuns(runs.map(runRecord));
}

const sqlite = () => {
    const db = new Database(':memory:');
    return { store: new SqlFlowsStore({ connection: sqliteConnection(db) }), close: () => db.close() };
};
const closers: Array<() => void> = [];
afterAll(() => closers.forEach((c) => c()));

const backends: Array<[string, () => FlowsStore]> = [
    ['memory', () => new MemoryFlowsStore()],
    [
        'sqlite',
        () => {
            const s = sqlite();
            closers.push(s.close);
            return s.store;
        },
    ],
];

describe.each(backends)('flows stats vectors on the %s store', (_name, make) => {
    for (const c of vectors.cases) {
        it(`${c.range}${c.noRuns ? ' without runs' : ''}`, async () => {
            const store = make();
            await seed(store, c.noRuns ? [] : vectors.runs);
            const answer = await serviceOver(store, vectors.now).stats(reader, { range: c.range });
            expect(JSON.parse(JSON.stringify(answer))).toEqual(c.expected);
        });
    }

    for (const sc of vectors.rules) {
        for (const c of sc.cases) {
            it(`${sc.name}: ${c.range}`, async () => {
                const store = make();
                await seed(store, sc.runs, sc.flows);
                const answer = await serviceOver(store, sc.now).stats(reader, { range: c.range });
                expect(JSON.parse(JSON.stringify(answer))).toEqual(c.expected);
            });
        }
    }

    it('the range is 24h when none is given', async () => {
        const store = make();
        await seed(store, vectors.runs);
        const service = serviceOver(store, vectors.now);
        expect(await service.stats(reader, {})).toEqual(await service.stats(reader, { range: '24h' }));
    });
});

describe('runs of a flow that is gone', () => {
    it('a value that names no flow is a flow id: the runs of a deleted flow, or an empty page', async () => {
        const store = new MemoryFlowsStore();
        await seed(store, vectors.runs);
        const gone = vectors.runs.find((r) => !vectors.flows.some((f) => f.id === r.flowId))!;
        const service = serviceOver(store, vectors.now);
        const page = await service.runs(reader, { flow: gone.flowId });
        expect(page.total).toBe(vectors.runs.filter((r) => r.flowId === gone.flowId).length);
        expect((await service.runs(reader, { flow: 'no-such-flow' })).total).toBe(0);
    });
});

describe('flows stats rules', () => {
    it('no flows:read is forbidden, a bad range is 400 invalid_field', async () => {
        const service = serviceOver(new MemoryFlowsStore(), vectors.now);
        await expect(service.stats(nobody, {})).rejects.toMatchObject({ status: 403 });
        for (const range of ['2h', '30d', 'abc', ['1h', '24h'], '1H']) {
            const err = await service.stats(reader, { range }).catch((e) => e);
            expect(err).toBeInstanceOf(FlowsError);
            expect(err).toMatchObject({ status: 400, code: 'invalid_field', field: 'range' });
        }
    });

    it('the duration sample holds the 5,000 most recently completed finished runs', async () => {
        const { store, close } = sqlite();
        closers.push(close);
        const base = Date.parse('2026-12-26T09:00:00.000Z');
        const runs: VectorRun[] = [];
        // 5,100 finished runs a second apart; run i lasts i ms, so the 100 oldest (lasting 0..99 ms) fall out of the sample
        for (let i = 0; i < 5100; i++) {
            const created = base + i * 1000;
            runs.push({ id: `c${String(i).padStart(5, '0')}`, flowId: 'f01', flowName: 'alpha', status: 'completed', createdAt: new Date(created).toISOString(), startedAt: new Date(created).toISOString(), completedAt: new Date(created + i).toISOString(), waitSince: null, error: null });
        }
        await seed(store, runs);
        const answer = await serviceOver(store, '2026-12-26T10:50:00.000Z').stats(reader, { range: '24h' });
        expect(answer.runs.total).toBe(5100);
        expect(answer.durationMs.sample).toBe(5000);
        expect(answer.durationMs.max).toBe(5099);
        expect(answer.durationMs.avg).toBe(Math.round((100 + 5099) / 2));
        expect(answer.topFlows[0]).toMatchObject({ runs: 5100, avgMs: Math.round((100 + 5099) / 2) });
    });
});
