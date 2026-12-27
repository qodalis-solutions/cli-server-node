import { describe, expect, it } from 'vitest';
import type { CliEvent, ICliEventBus } from '@qodalis/cli-server-abstractions';
import { FlowsError } from '../../plugins/flows/errors';
import { FlowsService, SYSTEM_CALLER, type FlowsCaller } from '../../plugins/flows/service';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import type { FlowDefinition } from '../../plugins/flows/model';
import type { FlowRunRecord } from '../../plugins/flows/store';

const PAGING = { page: 1, size: 100, skip: 0 };

function setup(over: { limits?: boolean; closeRunTasks?: (runId: string) => Promise<unknown> } = {}) {
    const store = new MemoryFlowsStore();
    const registry = new FlowStepRegistry();
    registerBuiltInSteps(registry);
    const events: Array<{ type: string; data: Record<string, unknown>; audience?: unknown; source?: string }> = [];
    const bus: ICliEventBus = {
        async publish(type, data, audience, options) {
            events.push({ type, data: data ?? {}, audience, source: (options as { source?: string } | undefined)?.source });
        },
        subscribe: () => () => undefined,
    };
    const audits: Array<Record<string, any>> = [];
    let tick = 0;
    let queued = 0;
    const service = new FlowsService({
        store,
        registry,
        eventBus: bus,
        audit: async (e) => void audits.push(e),
        clock: () => new Date(Date.UTC(2026, 11, 24, 10, 0, tick++)),
        permissions: { has: (n) => ['commands:execute', 'http:request', 'events:publish', 'users:read'].includes(n) },
        onRunQueued: () => void queued++,
        closeRunTasks: over.closeRunTasks,
    });
    return { store, registry, service, events, audits, queued: () => queued };
}

const user = (...permissions: string[]): FlowsCaller => ({ userId: 'u1', userName: 'alice', can: (p) => permissions.includes(p), permissions });
const ALL = ['flows:read', 'flows:edit', 'flows:publish', 'flows:run', 'flows:admin'];
const admin = user(...ALL);

const simple = (extra: Partial<FlowDefinition> = {}): FlowDefinition => ({
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'set', type: 'control.set', config: { values: { a: 1 } } },
        { id: 'done', type: 'control.end', config: {} },
    ],
    edges: [
        { id: 'e1', from: 'trigger', to: 'set', port: 'out' },
        { id: 'e2', from: 'set', to: 'done', port: 'out' },
    ],
    ...extra,
});

const command = (): FlowDefinition => ({
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'say', type: 'action.command', config: { command: 'echo hi' } },
    ],
    edges: [{ id: 'e1', from: 'trigger', to: 'say', port: 'out' }],
    permissions: ['commands:execute'],
});

async function made(t = setup(), name = 'orders', definition: FlowDefinition = simple()) {
    const flow = await t.service.create(admin, { name, definition });
    return { ...t, flow };
}

async function published(t = setup(), name = 'orders', definition: FlowDefinition = simple()) {
    const m = await made(t, name, definition);
    await m.service.publish(admin, name);
    return m;
}

const fails = async (promise: Promise<unknown>, status: number, code: string, field?: string) => {
    const err = await promise.then(
        () => undefined,
        (e) => e,
    );
    expect(err, `expected ${code}`).toBeInstanceOf(FlowsError);
    expect(err).toMatchObject({ status, code });
    if (field) expect(err.field).toBe(field);
    return err as FlowsError;
};

describe('flows service: definitions', () => {
    it('create refuses a taken name with name_taken', async () => {
        const { service } = await made();
        await fails(service.create(admin, { name: 'orders' }), 409, 'name_taken', 'name');
    });

    it('create checks the name, title and definition', async () => {
        const { service } = setup();
        await fails(service.create(admin, { name: 'Bad Name' }), 400, 'invalid_field', 'name');
        await fails(service.create(admin, {}), 400, 'invalid_field', 'name');
        await fails(service.create(admin, { name: 'ok', title: 5 }), 400, 'invalid_field', 'title');
        await fails(service.create(admin, { name: 'ok', definition: { nodes: [] } }), 400, 'invalid_field', 'definition');
    });

    it('create without a definition makes a manual trigger alone, unpublished and disabled', async () => {
        const flow = await setup().service.create(admin, { name: 'plain' });
        expect(flow).toMatchObject({ name: 'plain', title: 'plain', enabled: false, publishedVersion: null, hasDraftChanges: true, origin: 'ui', draftRevision: 1, trigger: { type: 'trigger.manual' } });
        expect(flow.definition.nodes.map((n) => n.id)).toEqual(['trigger']);
        expect(flow.definition.edges).toEqual([]);
    });

    it('get finds a flow by id and by name and carries the draft, its revision and its issues', async () => {
        const t = setup();
        const flow = await t.service.create(admin, { name: 'broken', definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'x', type: 'nope.nothing', config: {} }], edges: [] } });
        const byId = await t.service.get(admin, flow.id);
        const byName = await t.service.get(admin, 'broken');
        expect(byName.id).toBe(byId.id);
        expect(byName.draftRevision).toBe(1);
        expect(byName.issues.some((i) => i.severity === 'error')).toBe(true);
        await fails(t.service.get(admin, 'missing'), 404, 'not_found');
    });

    it('list pages, filters and checks its parameters', async () => {
        const t = setup();
        await made(t, 'alpha');
        await made(t, 'beta');
        await t.service.create(admin, { name: 'gamma', title: 'Alpha report' });
        expect((await t.service.list(admin, { q: 'alpha' })).items.map((f) => f.name)).toEqual(['alpha', 'gamma']);
        expect((await t.service.list(admin, { page: '2', size: '2' })).items.map((f) => f.name)).toEqual(['gamma']);
        expect((await t.service.list(admin, { enabled: 'true' })).total).toBe(0);
        await fails(t.service.list(admin, { size: '500' }), 400, 'invalid_field', 'size');
        await fails(t.service.list(admin, { enabled: 'maybe' }), 400, 'invalid_field', 'enabled');
    });

    it('saveDraft with a stale expectedRevision answers conflict with the current revision and keeps the newer draft', async () => {
        const { service, flow } = await made();
        const saved = await service.saveDraft(admin, flow.id, { title: 'Newer', expectedRevision: 1 });
        expect(saved.draftRevision).toBe(2);
        const err = await fails(service.saveDraft(admin, flow.id, { title: 'Older', definition: simple({ variables: { x: 1 } }), expectedRevision: 1 }), 409, 'conflict');
        expect(err.details).toEqual({ draftRevision: 2 });
        expect(err.toBody()).toMatchObject({ error: 'conflict', draftRevision: 2 });
        const read = await service.get(admin, flow.id);
        expect(read).toMatchObject({ title: 'Newer', draftRevision: 2 });
        expect(read.definition.variables).toBeUndefined();
        await fails(service.saveDraft(admin, flow.id, { title: 'x' }), 400, 'invalid_field', 'expectedRevision');
    });

    it('saveDraft canonicalizes the definition and may save one with issues', async () => {
        const { service, flow } = await made();
        const messy = { schema: 1, nodes: [{ id: 'set', type: 'control.set', config: { values: {} }, policy: { retries: 0 } }, { id: 'trigger', type: 'trigger.manual', config: {} }], edges: [{ id: 'zz', from: 'trigger', to: 'set', port: 'out' }] };
        const saved = await service.saveDraft(admin, flow.id, { definition: messy, expectedRevision: 1 });
        expect(saved.definition.nodes.map((n) => n.id)).toEqual(['trigger', 'set']);
        expect(saved.definition.edges[0].id).toBe('e1');
        expect(saved.definition.nodes[1].policy).toBeUndefined();
        const broken = await service.saveDraft(admin, flow.id, { definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.event', config: {} }], edges: [] }, expectedRevision: 2 });
        expect(broken.issues.some((i) => i.severity === 'error')).toBe(true);
        expect(broken.trigger).toEqual({ type: 'trigger.event' });
    });

    it('hasDraftChanges follows save, publish and save', async () => {
        const { service, flow } = await made();
        expect(flow.hasDraftChanges).toBe(true);
        await service.publish(admin, flow.id);
        expect((await service.get(admin, flow.id)).hasDraftChanges).toBe(false);
        const changed = await service.saveDraft(admin, flow.id, { definition: simple({ variables: { v: 1 } }), expectedRevision: 1 });
        expect(changed.hasDraftChanges).toBe(true);
        const back = await service.saveDraft(admin, flow.id, { definition: simple(), expectedRevision: 2 });
        expect(back.hasDraftChanges).toBe(false);
        // A title change alone is not a change of the definition
        expect((await service.saveDraft(admin, flow.id, { title: 'T', expectedRevision: 3 })).hasDraftChanges).toBe(false);
    });

    it('the trigger columns follow the published version, else the draft', async () => {
        const { service, flow } = await made();
        const eventFlow = (event: string): FlowDefinition => ({ schema: 1, nodes: [{ id: 'trigger', type: 'trigger.event', config: { event } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }] });
        const a = await service.saveDraft(admin, flow.id, { definition: eventFlow('a:b'), expectedRevision: 1 });
        expect(a.trigger).toEqual({ type: 'trigger.event', event: 'a:b' });
        await service.publish(admin, flow.id);
        const b = await service.saveDraft(admin, flow.id, { definition: eventFlow('c:d'), expectedRevision: 2 });
        expect(b.trigger).toEqual({ type: 'trigger.event', event: 'a:b' });
        await service.publish(admin, flow.id);
        expect((await service.get(admin, flow.id)).trigger).toEqual({ type: 'trigger.event', event: 'c:d' });
        const schedule = await service.create(admin, { name: 'nightly', definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.schedule', config: { cron: '0 3 * * *', timeZone: 'Europe/Berlin' } }], edges: [] } });
        expect(schedule.trigger).toEqual({ type: 'trigger.schedule', cron: '0 3 * * *', timeZone: 'Europe/Berlin' });
    });

    it('duplicate makes an unpublished, disabled UI flow with the same draft, also of a code flow', async () => {
        const t = await published();
        await t.store.setFlowState(t.flow.id, { origin: 'code', originSource: 'files', originDetail: 'a.flow.yaml', enabled: true }, { updatedAt: '2026-12-24T11:00:00.000Z' });
        const copy = await t.service.duplicate(admin, 'orders', { name: 'orders-copy', title: 'Copy' });
        expect(copy).toMatchObject({ name: 'orders-copy', title: 'Copy', origin: 'ui', originSource: null, enabled: false, publishedVersion: null, hasDraftChanges: true, draftRevision: 1 });
        expect(copy.definition).toEqual(t.flow.definition);
        expect(copy.id).not.toBe(t.flow.id);
        await fails(t.service.duplicate(admin, 'orders', { name: 'orders-copy' }), 409, 'name_taken', 'name');
        await fails(t.service.duplicate(admin, 'orders', { name: 'BAD' }), 400, 'invalid_field', 'name');
        await fails(t.service.duplicate(admin, 'nope', { name: 'x' }), 404, 'not_found');
    });

    it('validate checks the draft or a given definition and writes nothing', async () => {
        const { service, flow, store } = await made();
        expect(await service.validate(admin, flow.id)).toEqual({ valid: true, issues: [] });
        const result = await service.validate(admin, 'orders', { definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'x', type: 'nope.nothing', config: {} }], edges: [] } });
        expect(result.valid).toBe(false);
        expect(result.issues.length).toBeGreaterThan(0);
        expect((await store.getFlow(flow.id))?.draftRevision).toBe(1);
        await fails(service.validate(admin, 'orders', { definition: 5 }), 400, 'invalid_field', 'definition');
    });
});

describe('flows service: publishing', () => {
    it('publish refuses an invalid definition with its issues', async () => {
        const { service } = setup();
        await service.create(admin, { name: 'bad', definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'x', type: 'nope.nothing', config: {} }], edges: [] } });
        const err = await fails(service.publish(admin, 'bad'), 400, 'invalid_definition');
        expect((err.details?.issues as unknown[]).length).toBeGreaterThan(0);
        expect(err.toBody().issues).toBeDefined();
    });

    it('publish answers permission_escalation when the publisher lacks a granted permission', async () => {
        const t = await made(setup(), 'cmd', command());
        const publisher = user('flows:publish');
        const err = await fails(t.service.publish(publisher, 'cmd'), 403, 'permission_escalation');
        expect(err.details).toEqual({ permissions: ['commands:execute'] });
        expect(err.message).toContain('commands:execute');
        expect((await t.store.getFlow(t.flow.id))?.publishedVersion).toBeNull();
        expect(await t.service.publish(user('flows:publish', 'commands:execute'), 'cmd')).toEqual({ version: 1, issues: [] });
        // The system (sources, jobs) may do everything
        await t.service.saveDraft(admin, 'cmd', { definition: { ...command(), variables: { v: 1 } }, expectedRevision: 1 });
        expect(await t.service.publish(SYSTEM_CALLER, 'cmd')).toEqual({ version: 2, issues: [] });
    });

    it('publish increments the version and keeps older versions readable', async () => {
        const t = await made();
        expect(await t.service.publish(admin, 'orders', { note: 'first' })).toEqual({ version: 1, issues: [] });
        await t.service.saveDraft(admin, 'orders', { definition: simple({ variables: { v: 2 } }), expectedRevision: 1 });
        expect(await t.service.publish(admin, 'orders')).toEqual({ version: 2, issues: [] });
        const list = await t.service.versions(admin, 'orders');
        expect(list.items.map((v) => [v.version, v.note, v.publishedBy])).toEqual([[2, null, 'alice'], [1, 'first', 'alice']]);
        expect((await t.service.version(admin, 'orders', 1)).definition.variables).toBeUndefined();
        expect((await t.service.version(admin, 'orders', 2)).definition.variables).toEqual({ v: 2 });
        expect(await t.service.get(admin, 'orders')).toMatchObject({ publishedVersion: 2, hasDraftChanges: false });
        await fails(t.service.version(admin, 'orders', 9), 404, 'not_found');
        await fails(t.service.version(admin, 'orders', 1.5), 404, 'not_found');
    });

    it('publishing an unchanged draft answers nothing_to_publish', async () => {
        const t = await published();
        await fails(t.service.publish(admin, 'orders'), 400, 'nothing_to_publish');
        await t.service.saveDraft(admin, 'orders', { title: 'only a title', expectedRevision: 1 });
        await fails(t.service.publish(admin, 'orders'), 400, 'nothing_to_publish');
    });

    it('restore copies a version into the draft as a new revision, keeping the published version', async () => {
        const t = await made();
        await t.service.publish(admin, 'orders');
        await t.service.saveDraft(admin, 'orders', { definition: simple({ variables: { v: 2 } }), expectedRevision: 1 });
        await t.service.publish(admin, 'orders');
        const restored = await t.service.restore(admin, 'orders', 1);
        expect(restored.definition.variables).toBeUndefined();
        expect(restored).toMatchObject({ draftRevision: 3, hasDraftChanges: true, publishedVersion: 2 });
        await fails(t.service.restore(admin, 'orders', 7), 404, 'not_found');
    });

    it('enable needs a published version; disable always works', async () => {
        const t = await made();
        await fails(t.service.setEnabled(admin, 'orders', true), 400, 'not_published');
        await t.service.publish(admin, 'orders');
        expect((await t.service.setEnabled(admin, 'orders', true)).enabled).toBe(true);
        expect((await t.store.getFlow(t.flow.id))?.enabled).toBe(true);
        expect((await t.service.setEnabled(admin, 'orders', false)).enabled).toBe(false);
        expect((await t.store.getFlow(t.flow.id))?.enabled).toBe(false);
    });

    it('delete with force closes the open tasks of every active run, past the first hundred, before the runs are deleted', async () => {
        const closed: string[] = [];
        const t = await published(setup({ closeRunTasks: async (id) => void closed.push(id) }), 'orders', simple({ limits: { maxConcurrentRuns: 10, maxQueued: 500 } }));
        const ids: string[] = [];
        for (let i = 0; i < 130; i++) ids.push((await t.service.startRun('orders', {}, admin)).runId);
        await t.service.remove(admin, 'orders', { force: true });
        expect([...closed].sort()).toEqual([...ids].sort());
        expect(await t.store.getRun(ids[0])).toBeUndefined();
    });

    it('debug options: they need flows:edit besides flows:run, refuse bad step ids and ports, and fromRun takes the input of another run', async () => {
        const t = await published();
        const runner = user('flows:read', 'flows:run');
        await fails(t.service.startRun('orders', { debug: true }, runner), 403, 'forbidden');
        await fails(t.service.startRun('orders', { pause: 'first' }, admin), 400, 'invalid_request');
        await fails(t.service.startRun('orders', { debug: true, pause: 'sometimes' as never }, admin), 400, 'invalid_request');
        await fails(t.service.startRun('orders', { debug: true, breakpoints: ['nope'] }, admin), 400, 'invalid_request');
        await fails(t.service.startRun('orders', { debug: true, mocks: { nope: { port: 'out' } } }, admin), 400, 'invalid_request');
        await fails(t.service.startRun('orders', { debug: true, mocks: { set: { port: 'sideways' } } }, admin), 400, 'invalid_request');
        await fails(t.service.startRun('orders', { debug: true, mocks: { trigger: { port: 'out' } } }, admin), 400, 'invalid_request');
        await fails(t.service.startRun('orders', { debug: true, mocks: { done: { port: 'out' } } }, admin), 400, 'invalid_request');
        const { runId } = await t.service.startRun('orders', { debug: true, pause: 'each', breakpoints: ['set'], mocks: { set: { port: 'out', output: { a: 2 } } } }, admin);
        const made1 = await t.store.getRun(runId);
        expect(made1).toMatchObject({ debug: true, state: { debug: { pause: 'each', breakpoints: ['set'], mocks: { set: { port: 'out', output: { a: 2 } } } } } });
        // an ordinary run records no debug state
        const plain = await t.service.startRun('orders', {}, admin);
        expect((await t.store.getRun(plain.runId))!.state.debug).toBeUndefined();
        // fromRun: input and trigger payload of the other run (also without debug); a missing run is 404
        const first = await t.service.startRun('orders', { input: { n: 5 } }, admin);
        const copy = await t.service.startRun('orders', { fromRun: first.runId, input: { n: 99 } }, admin);
        expect(await t.store.getRun(copy.runId)).toMatchObject({ input: { n: 5 }, trigger: { data: { n: 5 } } });
        await fails(t.service.startRun('orders', { fromRun: 'missing' }, admin), 404, 'not_found');
        await fails(t.service.startRun('orders', { fromRun: first.runId }, user('flows:run')), 403, 'forbidden');
    });

    it('POST /runs/{id}/debug: 409 not_debug for an ordinary run, 409 not_paused when it is not paused, an answer wakes the paused run', async () => {
        const t = await published();
        const plain = await t.service.startRun('orders', {}, admin);
        await fails(t.service.debugAction(admin, plain.runId, { action: 'step' }), 409, 'not_debug');
        const { runId } = await t.service.startRun('orders', { debug: true, pause: 'first' }, admin);
        await fails(t.service.debugAction(admin, runId, { action: 'step' }), 409, 'not_paused');
        // park it as the engine would
        const run = (await t.store.getRun(runId))!;
        const [claimed] = await t.store.claimRuns('2999-01-01T00:00:00.000Z', 10, { token: 'k', leaseUntil: '2999-01-01T00:00:00.000Z' }, () => 10).then((all) => all.filter((r) => r.id === runId));
        await t.store.saveRun({ ...claimed, status: 'waiting', wakeAt: '2999-01-01T00:00:00.000Z', claimToken: null, leaseUntil: null, waitKind: 'debugger', waitNodeId: 'set', waitSince: '2026-12-24T10:00:00.000Z', waitDetail: 'paused before set', state: { ...run.state, tokens: [{ id: 't', nodeId: 'set', visit: 1, attempt: 1, wait: true, signal: true, pause: true }] } }, 'k');
        await fails(t.service.debugAction(user('flows:run'), runId, { action: 'step' }), 403, 'forbidden');
        await fails(t.service.debugAction(admin, runId, { action: 'jump' }), 400, 'invalid_request');
        await fails(t.service.debugAction(admin, runId, { action: 'step', breakpoints: ['nope'] }), 400, 'invalid_request');
        expect(await t.service.debugAction(admin, runId, { action: 'continue', breakpoints: ['done'] })).toEqual({ runId, action: 'continue' });
        expect((await t.store.getRun(runId))!.state.tokens[0].result).toMatchObject({ output: { action: 'continue', breakpoints: ['done'] } });
        // the view says why a paused run waits
        expect((await t.service.run(admin, runId)).waitingFor).toMatchObject({ kind: 'debugger', nodeId: 'set', detail: 'paused before set' });
    });

    it('the run list carries waitingFor and filters by kind and by how long it waits; queue and worker are computed', async () => {
        const t = await published();
        const a = await t.service.startRun('orders', {}, admin);
        const b = await t.service.startRun('orders', {}, admin);
        const all = await t.store.claimRuns('2999-01-01T00:00:00.000Z', 10, { token: 'k', leaseUntil: '2999-01-01T00:00:00.000Z' }, () => 10);
        const park = (id: string, kind: 'timer' | 'task', since: string) => t.store.saveRun({ ...all.find((r) => r.id === id)!, status: 'waiting', wakeAt: '2026-12-30T00:00:00.000Z', claimToken: null, leaseUntil: null, waitKind: kind, waitNodeId: 'set', waitSince: since }, 'k');
        await park(a.runId, 'timer', '2026-12-20T00:00:00.000Z');
        await park(b.runId, 'task', '2026-12-24T09:59:00.000Z');
        const list = await t.service.runs(admin, { waitingFor: 'timer,task', sort: 'waiting' });
        expect(list.items.map((r) => [r.id, r.waitingFor?.kind])).toEqual([[a.runId, 'timer'], [b.runId, 'task']]);
        expect(list.items[0].waitingFor).toMatchObject({ nodeId: 'set', since: '2026-12-20T00:00:00.000Z', until: '2026-12-30T00:00:00.000Z' });
        expect((await t.service.runs(admin, { waitingFor: 'task' })).items.map((r) => r.id)).toEqual([b.runId]);
        expect((await t.service.runs(admin, { waitingOver: '1d' })).items.map((r) => r.id)).toEqual([a.runId]);
        await fails(t.service.runs(admin, { waitingFor: 'sleeping' }), 400, 'invalid_field', 'waitingFor');
        await fails(t.service.runs(admin, { waitingOver: 'soon' }), 400, 'invalid_field', 'waitingOver');
        // a queued run over 10 seconds old with no slot problem waits for a worker
        const q = await t.service.startRun('orders', {}, admin);
        expect((await t.service.runs(admin, { waitingFor: 'worker' })).items.map((r) => r.id)).toEqual([]);
        expect((await t.service.run(admin, q.runId)).waitingFor).toBeUndefined();
    });

    it('delete answers has_active_runs, and with force cancels them and deletes', async () => {
        const t = await published();
        const { runId } = await t.service.startRun('orders', {}, admin);
        const err = await fails(t.service.remove(admin, 'orders'), 409, 'has_active_runs');
        expect(err.details).toEqual({ runs: 1 });
        expect(await t.store.getFlow(t.flow.id)).toBeDefined();
        await t.service.remove(admin, 'orders', { force: true });
        expect(await t.store.getFlow(t.flow.id)).toBeUndefined();
        expect(await t.store.getRun(runId)).toBeUndefined();
        await fails(t.service.get(admin, 'orders'), 404, 'not_found');
        // Without runs, a plain delete works
        const other = await made(t, 'other');
        await t.service.remove(admin, other.flow.id);
        expect(await t.store.getFlow(other.flow.id)).toBeUndefined();
    });
});

describe('flows service: code flows', () => {
    async function codeFlow(enabledBySource: boolean) {
        const t = await published();
        await t.store.setFlowState(t.flow.id, { origin: 'code', originSource: 'files', originDetail: 'orders.flow.yaml', enabledBySource }, { updatedAt: '2026-12-24T11:00:00.000Z' });
        return t;
    }

    it('refuse edit, publish, restore and delete with code_flow', async () => {
        const t = await codeFlow(false);
        await fails(t.service.saveDraft(admin, 'orders', { title: 'x', expectedRevision: 1 }), 409, 'code_flow');
        await fails(t.service.publish(admin, 'orders'), 409, 'code_flow');
        await fails(t.service.restore(admin, 'orders', 1), 409, 'code_flow');
        await fails(t.service.remove(admin, 'orders'), 409, 'code_flow');
        await fails(t.service.remove(admin, 'orders', { force: true }), 409, 'code_flow');
        expect((await t.store.getFlow(t.flow.id))?.draftRevision).toBe(1);
    });

    it('allow enable and disable unless a file sets enabled', async () => {
        const free = await codeFlow(false);
        expect((await free.service.setEnabled(admin, 'orders', true)).enabled).toBe(true);
        expect((await free.service.setEnabled(admin, 'orders', false)).enabled).toBe(false);
        const fixed = await codeFlow(true);
        await fails(fixed.service.setEnabled(admin, 'orders', true), 409, 'code_flow');
        await fails(fixed.service.setEnabled(admin, 'orders', false), 409, 'code_flow');
    });

    it('can still be read, validated and run', async () => {
        const t = await codeFlow(false);
        expect((await t.service.get(admin, 'orders')).origin).toBe('code');
        expect((await t.service.validate(admin, 'orders')).valid).toBe(true);
        await t.service.startRun('orders', {}, admin);
    });
});

describe('flows service: runs', () => {
    it('startRun queues a run of the published version with the trigger payload and wakes the worker', async () => {
        const t = await published(setup(), 'orders', simple({ variables: { region: 'eu' } }));
        const { runId } = await t.service.startRun('orders', { input: { id: 7 } }, user('flows:run'));
        const run = (await t.store.getRun(runId))!;
        expect(run).toMatchObject({
            flowId: t.flow.id,
            flowName: 'orders',
            flowVersion: 1,
            status: 'queued',
            hops: 0,
            input: { id: 7 },
            trigger: { kind: 'manual', input: { id: 7 }, data: { id: 7 }, by: { userId: 'u1', userName: 'alice' } },
            startedBy: { userId: 'u1', userName: 'alice' },
            dedupKey: null,
            draftDefinition: null,
            cancelRequested: false,
        });
        expect(run.correlationId).toMatch(/^[0-9a-f-]{36}$/);
        expect(run.state).toMatchObject({ vars: { region: 'eu' }, steps: {}, visits: {}, stepCount: 0 });
        expect(run.state.tokens).toHaveLength(1);
        expect(t.queued()).toBe(1);
        const second = await t.service.startRun('orders', {}, admin);
        expect((await t.store.getRun(second.runId))?.correlationId).not.toBe(run.correlationId);
        expect((await t.store.getRun(second.runId))?.input).toEqual({});
    });

    it('startRun needs a published version, except for a draft run', async () => {
        const t = await made();
        await fails(t.service.startRun('orders', {}, admin), 400, 'not_published');
        const { runId } = await t.service.startRun('orders', { version: 'draft' }, admin);
        expect(await t.store.getRun(runId)).toMatchObject({ flowVersion: 0, status: 'queued' });
    });

    it('a draft run keeps a copy of the draft, and needs flows:edit', async () => {
        const t = await published();
        await t.service.saveDraft(admin, 'orders', { definition: simple({ variables: { draft: true } }), expectedRevision: 1 });
        await fails(t.service.startRun('orders', { version: 'draft' }, user('flows:run')), 403, 'forbidden');
        const { runId } = await t.service.startRun('orders', { version: 'draft' }, user('flows:run', 'flows:edit'));
        await t.service.saveDraft(admin, 'orders', { definition: simple({ variables: { draft: 'changed' } }), expectedRevision: 2 });
        const run = (await t.store.getRun(runId))!;
        expect(run.draftDefinition?.variables).toEqual({ draft: true });
        expect(run.state.vars).toEqual({ draft: true });
        expect((await t.service.run(admin, runId)).definition?.variables).toEqual({ draft: true });
    });

    it('a draft run needs every permission the draft asks for (permission_escalation), as publishing does', async () => {
        const t = await made(setup(), 'orders', command());
        const editor = user('flows:run', 'flows:edit');
        const err = await t.service.startRun('orders', { version: 'draft' }, editor).then(() => undefined, (e) => e as FlowsError);
        expect(err).toMatchObject({ status: 403, code: 'permission_escalation' });
        expect(JSON.stringify(err?.toBody())).toContain('commands:execute');
        expect(await t.store.queuedRunCount(t.flow.id)).toBe(0);
        await t.service.startRun('orders', { version: 'draft' }, user('flows:run', 'flows:edit', 'commands:execute'));
        expect(await t.store.queuedRunCount(t.flow.id)).toBe(1);
    });

    it('the runners are those of the latest published version, whatever version is run, and retry checks them too', async () => {
        const t = await published();
        const bob = user('flows:run', 'flows:edit');
        await t.service.startRun('orders', { version: 1 }, bob);
        await t.service.saveDraft(admin, 'orders', { definition: simple({ runners: { users: ['carol'] } }), expectedRevision: 1 });
        await t.service.publish(admin, 'orders');
        await fails(t.service.startRun('orders', { version: 1 }, bob), 403, 'not_runner');
        await fails(t.service.startRun('orders', { version: 'draft' }, bob), 403, 'not_runner');
        await fails(t.service.startRun('orders', {}, bob), 403, 'not_runner');
    });

    it('a subflow is started once: the same parent step visit answers the child it already made', async () => {
        const t = await published();
        const origin = (visit: number) => ({ kind: 'flow' as const, parent: { runId: 'parent-run', nodeId: 'call', visit }, wait: true, hops: 1, correlationId: 'c1' });
        const first = await t.service.startRun('orders', {}, admin, origin(1));
        const again = await t.service.startRun('orders', {}, admin, origin(1));
        expect(again.runId).toBe(first.runId);
        expect((await t.store.listRuns({ flowId: t.flow.id, paging: { page: 1, size: 20, skip: 0 } })).total).toBe(1);
        // another visit of the same step is another child
        const other = await t.service.startRun('orders', {}, admin, origin(2));
        expect(other.runId).not.toBe(first.runId);
    });

    it('startRun can pin an older version, and answers not_found for one that does not exist', async () => {
        const t = await published();
        await t.service.saveDraft(admin, 'orders', { definition: simple({ variables: { v: 2 } }), expectedRevision: 1 });
        await t.service.publish(admin, 'orders');
        const { runId } = await t.service.startRun('orders', { version: 1 }, admin);
        expect(await t.store.getRun(runId)).toMatchObject({ flowVersion: 1 });
        expect((await t.service.run(admin, runId)).definition?.variables).toBeUndefined();
        await fails(t.service.startRun('orders', { version: 9 }, admin), 404, 'not_found');
        // The run of version 1 is not changed by publishing version 3
        await t.service.saveDraft(admin, 'orders', { definition: simple({ variables: { v: 3 } }), expectedRevision: 2 });
        await t.service.publish(admin, 'orders');
        expect((await t.service.run(admin, runId)).definition?.variables).toBeUndefined();
    });

    it('startRun checks the input against the manual trigger inputSchema, naming the field', async () => {
        const schema = { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 }, mode: { type: 'string', enum: ['a', 'b'] } } };
        const def = simple();
        def.nodes[0].config = { inputSchema: schema };
        const t = await published(setup(), 'orders', def);
        await fails(t.service.startRun('orders', {}, admin), 400, 'invalid_input', 'id');
        await fails(t.service.startRun('orders', { input: { id: 'x' } }, admin), 400, 'invalid_input', 'id');
        await fails(t.service.startRun('orders', { input: { id: 0 } }, admin), 400, 'invalid_input', 'id');
        await fails(t.service.startRun('orders', { input: { id: 1, mode: 'z' } }, admin), 400, 'invalid_input', 'mode');
        await t.service.startRun('orders', { input: { id: 1, mode: 'a', extra: true } }, admin);
    });

    it('overlap skip answers flow_busy while maxConcurrentRuns runs are unfinished', async () => {
        const t = await published(setup(), 'orders', simple({ limits: { maxConcurrentRuns: 2, overlap: 'skip' } }));
        await t.service.startRun('orders', {}, admin);
        await t.service.startRun('orders', {}, admin);
        await fails(t.service.startRun('orders', {}, admin), 409, 'flow_busy');
        expect(await t.store.unfinishedRunCount(t.flow.id)).toBe(2);
    });

    it('overlap queue queues runs up to maxQueued, then answers flow_busy', async () => {
        const t = await published(setup(), 'orders', simple({ limits: { maxConcurrentRuns: 1, maxQueued: 3 } }));
        for (let i = 0; i < 3; i++) await t.service.startRun('orders', {}, admin);
        expect(await t.store.queuedRunCount(t.flow.id)).toBe(3);
        await fails(t.service.startRun('orders', {}, admin), 409, 'flow_busy');
    });

    it('runs lists newest first, filtered by flow (id or name), status and dates, and checks its parameters', async () => {
        const t = await published();
        const other = await published(t, 'other');
        const a = await t.service.startRun('orders', {}, admin);
        const b = await t.service.startRun('other', {}, admin);
        const c = await t.service.startRun('orders', {}, admin);
        expect((await t.service.runs(admin, {})).items.map((r) => r.id)).toEqual([c.runId, b.runId, a.runId]);
        expect((await t.service.runs(admin, { flow: 'orders' })).items.map((r) => r.id)).toEqual([c.runId, a.runId]);
        expect((await t.service.runs(admin, { flow: t.flow.id })).total).toBe(2);
        expect((await t.service.runs(admin, { status: 'completed' })).total).toBe(0);
        expect((await t.service.runs(admin, { status: 'queued,running' })).total).toBe(3);
        expect((await t.service.runs(admin, { from: '2999-01-01T00:00:00Z' })).total).toBe(0);
        await fails(t.service.runs(admin, { status: 'bogus' }), 400, 'invalid_field', 'status');
        await fails(t.service.runs(admin, { from: 'yesterday' }), 400, 'invalid_field', 'from');
        // a value that names no flow is used as a flow id: an empty page, not 404
        expect((await t.service.runs(admin, { flow: 'nope' })).total).toBe(0);
        void other;
    });

    it('run answers the run without its claim and the definition it runs; steps are paged by seq', async () => {
        const t = await published();
        const { runId } = await t.service.startRun('orders', {}, admin);
        const view = await t.service.run(admin, runId);
        expect(view.definition).toEqual((await t.service.version(admin, 'orders', 1)).definition);
        expect(Object.keys(view)).not.toContain('claimToken');
        expect(Object.keys(view)).not.toContain('leaseUntil');
        expect(await t.service.steps(admin, runId)).toEqual({ items: [], total: 0 });
        await fails(t.service.run(admin, 'nope'), 404, 'not_found');
        await fails(t.service.steps(admin, 'nope'), 404, 'not_found');
    });

    it('cancel sets cancelRequested, and answers not_cancellable for a finished run', async () => {
        const t = await published();
        const { runId } = await t.service.startRun('orders', {}, admin);
        expect(await t.service.cancel(admin, runId)).toEqual({ runId, cancelRequested: true });
        expect((await t.store.getRun(runId))?.cancelRequested).toBe(true);
        const done = await finishedRun(t, 'completed');
        await fails(t.service.cancel(admin, done.id), 400, 'not_cancellable');
        await fails(t.service.cancel(admin, 'nope'), 404, 'not_found');
    });

    async function finishedRun(t: Awaited<ReturnType<typeof published>>, status: FlowRunRecord['status'], over: Partial<FlowRunRecord> = {}) {
        const { runId } = await t.service.startRun('orders', {}, admin);
        const [claimed] = await t.store.claimRuns('2999-01-01T00:00:00.000Z', 10, { token: 'tk', leaseUntil: '2999-01-01T00:01:00.000Z' }, () => 100).then((r) => r.filter((x) => x.id === runId));
        const run: FlowRunRecord = { ...claimed, status, completedAt: '2026-12-24T12:00:00.000Z', claimToken: null, leaseUntil: null, ...over };
        await t.store.saveRun(run, 'tk');
        return run;
    }

    it('retry puts a failed run back to queued with its token on the failed node, attempt 1 and a new visit', async () => {
        const t = await published();
        const failed = await finishedRun(t, 'failed', {
            error: { code: 'step_error', message: 'boom', nodeId: 'set' },
            state: { tokens: [], vars: { x: 1 }, steps: { set: { error: { code: 'step_error', message: 'boom' } }, other: { output: 5 } }, visits: { set: 2, other: 1 }, stepCount: 3 },
        });
        const before = t.queued();
        expect(await t.service.retry(admin, failed.id)).toEqual({ runId: failed.id });
        const run = (await t.store.getRun(failed.id))!;
        expect(run).toMatchObject({ status: 'queued', error: null, completedAt: null, claimToken: null });
        expect(run.state.tokens).toHaveLength(1);
        expect(run.state.tokens[0]).toMatchObject({ nodeId: 'set', visit: 3, attempt: 1 });
        expect(run.state.steps).toEqual({ other: { output: 5 } });
        expect(run.state.vars).toEqual({ x: 1 });
        expect(run.state.stepCount).toBe(3);
        expect(t.queued()).toBe(before + 1);
    });

    it('retry checks the runners of the flow as a manual start does', async () => {
        const t = await published(setup(), 'orders', simple({ runners: { users: ['carol'] } }));
        const failed = await finishedRun(t, 'failed', { error: { code: 'step_error', message: 'boom', nodeId: 'set' } });
        await fails(t.service.retry(user('flows:run'), failed.id), 403, 'not_runner');
        expect(await t.service.retry(admin, failed.id)).toEqual({ runId: failed.id });
    });

    it('retry also takes a timed_out run, and answers not_retryable for completed, cancelled and running ones', async () => {
        const t = await published();
        const timedOut = await finishedRun(t, 'timed_out', { error: { code: 'run_timeout', message: 'too long' }, state: { tokens: [{ id: 't', nodeId: 'set', visit: 1, attempt: 1 }], vars: {}, steps: {}, visits: { set: 1 }, stepCount: 1 } });
        expect(await t.service.retry(admin, timedOut.id)).toEqual({ runId: timedOut.id });
        expect((await t.store.getRun(timedOut.id))?.state.tokens[0]).toMatchObject({ nodeId: 'set', visit: 2, attempt: 1 });
        for (const status of ['completed', 'cancelled'] as const) await fails(t.service.retry(admin, (await finishedRun(t, status)).id), 400, 'not_retryable');
        const { runId } = await t.service.startRun('orders', {}, admin);
        await fails(t.service.retry(admin, runId), 400, 'not_retryable');
        await fails(t.service.retry(admin, 'nope'), 404, 'not_found');
    });
});

describe('flows service: permissions', () => {
    it('every method names the permission it needs with 403 forbidden', async () => {
        const t = await published();
        const { runId } = await t.service.startRun('orders', {}, admin);
        const nobody = user();
        const calls: Array<[string, () => unknown]> = [
            ['flows:read', () => t.service.list(nobody)],
            ['flows:read', () => t.service.get(nobody, 'orders')],
            ['flows:read', () => t.service.validate(nobody, 'orders')],
            ['flows:read', () => t.service.versions(nobody, 'orders')],
            ['flows:read', () => t.service.version(nobody, 'orders', 1)],
            ['flows:read', () => t.service.runs(nobody)],
            ['flows:read', () => t.service.run(nobody, runId)],
            ['flows:read', () => t.service.steps(nobody, runId)],
            ['flows:read', () => t.service.stepCatalog(nobody)],
            ['flows:edit', () => t.service.create(nobody, { name: 'x' })],
            ['flows:edit', () => t.service.saveDraft(nobody, 'orders', { expectedRevision: 1 })],
            ['flows:edit', () => t.service.remove(nobody, 'orders')],
            ['flows:edit', () => t.service.duplicate(nobody, 'orders', { name: 'x' })],
            ['flows:edit', () => t.service.restore(nobody, 'orders', 1)],
            ['flows:publish', () => t.service.publish(nobody, 'orders')],
            ['flows:publish', () => t.service.setEnabled(nobody, 'orders', true)],
            ['flows:run', () => t.service.startRun('orders', {}, nobody)],
            ['flows:run', () => t.service.cancel(nobody, runId)],
            ['flows:run', () => t.service.retry(nobody, runId)],
        ];
        for (const [permission, call] of calls) {
            const err = await Promise.resolve()
                .then(call)
                .then(
                    () => undefined,
                    (e) => e,
                );
            expect(err, permission).toMatchObject({ status: 403, code: 'forbidden', message: `requires ${permission}`, details: { permission } });
        }
        expect(t.audits.filter((a) => a.event !== 'flows.create' && a.event !== 'flows.publish' && a.event !== 'flows.run')).toEqual([]);
    });

    it('a caller with only the one permission can do exactly that', async () => {
        const t = await published();
        expect((await t.service.list(user('flows:read'))).total).toBe(1);
        await t.service.startRun('orders', {}, user('flows:run'));
        await t.service.create(user('flows:edit'), { name: 'mine' });
        await t.service.setEnabled(user('flows:publish'), 'orders', true);
    });
});

describe('flows service: events and audit', () => {
    it('every change publishes its flow:* event (source flows; the catalog gives the audience) and writes its audit entry', async () => {
        const t = setup();
        const { service, events, audits } = t;
        const created = await service.create(admin, { name: 'orders', definition: simple() });
        await service.saveDraft(admin, 'orders', { title: 'T', expectedRevision: 1 });
        await service.publish(admin, 'orders', { note: 'n' });
        await service.setEnabled(admin, 'orders', true);
        await service.setEnabled(admin, 'orders', false);
        await service.restore(admin, 'orders', 1);
        await service.duplicate(admin, 'orders', { name: 'copy' });
        const { runId } = await service.startRun('orders', {}, admin);
        await service.cancel(admin, runId);
        await service.remove(admin, 'orders', { force: true });
        expect(events.map((e) => e.type)).toEqual(['flow:created', 'flow:updated', 'flow:published', 'flow:enabled', 'flow:disabled', 'flow:updated', 'flow:created', 'flow:deleted']);
        expect(events[0].data).toEqual({ flowId: created.id, name: 'orders' });
        expect(events[2].data).toEqual({ flowId: created.id, name: 'orders', version: 1 });
        expect(events[7].data).toEqual({ flowId: created.id, name: 'orders' });
        expect(audits.map((a) => a.event)).toEqual(['flows.create', 'flows.update', 'flows.publish', 'flows.enable', 'flows.disable', 'flows.restore', 'flows.create', 'flows.run', 'flows.run.cancel', 'flows.delete']);
        for (const a of audits) expect(a).toMatchObject({ username: 'alice', actor: 'alice' });
        expect(audits[0].target).toBe('flow:orders');
        expect(audits[2].properties).toMatchObject({ version: 1 });
    });

    it('the source of the events is flows', async () => {
        const seen: CliEvent[] = [];
        const real = (await import('@qodalis/cli-server-abstractions')).cliEventBusFromBroadcast(() => undefined);
        real.subscribe('*', (e) => void seen.push(e));
        const store = new MemoryFlowsStore();
        const registry = new FlowStepRegistry();
        registerBuiltInSteps(registry);
        const service = new FlowsService({ store, registry, eventBus: real, permissions: { has: () => true } });
        await service.create(admin, { name: 'x' });
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ type: 'flow:created', source: 'flows' });
    });

    it('reads, refused changes and failed validations publish and audit nothing', async () => {
        const t = await made();
        t.events.length = 0;
        t.audits.length = 0;
        await t.service.get(admin, 'orders');
        await t.service.list(admin);
        await t.service.validate(admin, 'orders');
        await fails(t.service.saveDraft(admin, 'orders', { expectedRevision: 9 }), 409, 'conflict');
        await fails(t.service.create(admin, { name: 'orders' }), 409, 'name_taken');
        await fails(t.service.setEnabled(admin, 'orders', true), 400, 'not_published');
        expect(t.events).toEqual([]);
        expect(t.audits).toEqual([]);
    });

    it('a failing audit does not fail the change', async () => {
        const t = setup();
        const service = new FlowsService({ store: t.store, registry: t.registry, eventBus: { publish: async () => undefined, subscribe: () => () => undefined }, audit: async () => Promise.reject(new Error('down')), permissions: { has: () => true } });
        expect((await service.create(admin, { name: 'ok' })).name).toBe('ok');
    });
});

describe('flows service: step catalog and plugin steps', () => {
    it('stepCatalog lists the types, and registerStep adds a plugin step', async () => {
        const t = setup();
        expect(t.service.stepCatalog(admin).some((s) => s.type === 'control.set' && s.plugin === 'flows')).toBe(true);
        t.service.registerStep({ type: 'demo.hello', title: 'Hello', group: 'demo', ports: ['out'], configSchema: { type: 'object' } }, 'demo');
        expect(t.service.stepCatalog(admin).find((s) => s.type === 'demo.hello')).toMatchObject({ plugin: 'demo', title: 'Hello' });
    });
});

describe('flows errors', () => {
    it('toBody is { error, message, field? } plus the details of the code', () => {
        expect(FlowsError.invalidField('name', 'bad').toBody()).toEqual({ error: 'invalid_field', message: 'bad', field: 'name' });
        expect(FlowsError.hasActiveRuns(3).toBody()).toMatchObject({ error: 'has_active_runs', runs: 3 });
        expect(FlowsError.conflict(4).toBody()).toMatchObject({ error: 'conflict', draftRevision: 4 });
        expect(FlowsError.notFound('flow')).toMatchObject({ status: 404, code: 'not_found', message: 'flow not found' });
        expect(FlowsError.codeFlow()).toMatchObject({ status: 409, code: 'code_flow' });
        expect(FlowsError.notCancellable()).toMatchObject({ status: 400, code: 'not_cancellable' });
        expect(FlowsError.notRetryable()).toMatchObject({ status: 400, code: 'not_retryable' });
        expect(FlowsError.invalidInput('id', 'x')).toMatchObject({ status: 400, code: 'invalid_input', field: 'id' });
        expect(FlowsError.flowBusy('x')).toMatchObject({ status: 409, code: 'flow_busy' });
        expect(FlowsError.nothingToPublish()).toMatchObject({ status: 400, code: 'nothing_to_publish' });
        expect(FlowsError.notPublished()).toMatchObject({ status: 400, code: 'not_published' });
        expect(FlowsError.permissionEscalation(['a', 'b']).toBody()).toMatchObject({ error: 'permission_escalation', permissions: ['a', 'b'] });
        expect(FlowsError.invalidDefinition([]).toBody()).toMatchObject({ error: 'invalid_definition', issues: [] });
        expect(FlowsError.nameTaken('x')).toMatchObject({ status: 409, code: 'name_taken', field: 'name' });
    });
});
