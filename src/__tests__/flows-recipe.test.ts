/** A flow made by a plugin from a recipe: the marker stays while the draft is what the recipe made and is cleared by the first other change; test runs. */
import { describe, expect, it } from 'vitest';
import { FlowsService, SYSTEM_CALLER } from '../../plugins/flows/service';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';

const make = () => {
    const registry = new FlowStepRegistry();
    registerBuiltInSteps(registry);
    return new FlowsService({ store: new MemoryFlowsStore(), registry, eventBus: { publish: async () => undefined, subscribe: () => () => undefined } as any, audit: async () => undefined, clock: () => new Date(), permissions: { has: () => true } });
};
const def = (message: string) => ({ schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'end', type: 'control.end', config: {} }], edges: [{ id: 'e', from: 'trigger', to: 'end', port: 'out' }], variables: { message } });

describe('flow recipe marker', () => {
    it('is kept by a save of the same draft or a new marker, cleared by another change, not copied by a duplicate', async () => {
        const flows = make();
        const flow = await flows.create(SYSTEM_CALLER, { name: 'r1', definition: def('a'), recipe: { recipe: 'notify-me', params: { message: 'a' } } });
        expect(flow.recipe).toMatchObject({ recipe: 'notify-me', params: { message: 'a' }, hash: expect.any(String) });
        // the same definition again (only the title changes): kept
        const same = await flows.saveDraft(SYSTEM_CALLER, flow.id, { title: 'New title', definition: def('a'), expectedRevision: flow.draftRevision });
        expect(same.recipe?.recipe).toBe('notify-me');
        // the plugin saves a changed draft with its new marker
        const edited = await flows.saveDraft(SYSTEM_CALLER, flow.id, { definition: def('b'), expectedRevision: same.draftRevision, recipe: { recipe: 'notify-me', params: { message: 'b' } } });
        expect(edited.recipe?.params).toEqual({ message: 'b' });
        const copy = await flows.duplicate(SYSTEM_CALLER, flow.id, { name: 'r1-copy' });
        expect(copy.recipe).toBeUndefined();
        // someone changes the draft in the editor: the marker goes
        const detached = await flows.saveDraft(SYSTEM_CALLER, flow.id, { definition: def('c'), expectedRevision: edited.draftRevision });
        expect(detached.recipe).toBeUndefined();
        expect((await flows.get(SYSTEM_CALLER, flow.id)).recipe).toBeUndefined();
        // a flow made without a recipe has none
        expect((await flows.create(SYSTEM_CALLER, { name: 'plain', definition: def('a') })).recipe).toBeUndefined();
    });

    it('a test run carries test: true in its input and ignores overlap (maxQueued still holds)', async () => {
        const flows = make();
        const flow = await flows.create(SYSTEM_CALLER, { name: 't1', definition: { ...def('a'), limits: { maxQueued: 5, overlap: 'skip', maxConcurrentRuns: 1 } } });
        await flows.publish(SYSTEM_CALLER, flow.id, {});
        const first = await flows.startRun(flow.id, { input: { a: 1 }, test: true });
        const second = await flows.startRun(flow.id, { input: { a: 2 }, test: true });
        expect(first.runId).not.toBe(second.runId);
        // a test really does the work: the queue limit still holds
        const full = await flows.create(SYSTEM_CALLER, { name: 't2', definition: { ...def('a'), limits: { maxQueued: 1, overlap: 'queue', maxConcurrentRuns: 1 } } });
        await flows.publish(SYSTEM_CALLER, full.id, {});
        await flows.startRun(full.id, { input: {}, test: true });
        await expect(flows.startRun(full.id, { input: {}, test: true })).rejects.toMatchObject({ code: 'flow_busy' });
        const run = await flows.run(SYSTEM_CALLER, first.runId);
        expect(run.input).toEqual({ a: 1, test: true });
        expect((run.trigger as any).data).toEqual({ a: 1, test: true });
    });
});
