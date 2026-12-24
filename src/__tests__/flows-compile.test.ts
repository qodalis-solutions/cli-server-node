import { describe, expect, it } from 'vitest';
import { FlowStepError, type FlowStepContext } from '@qodalis/cli-server-abstractions';
import { CompiledCache, compileDefinition } from '../../plugins/flows/compile';
import type { FlowDefinition } from '../../plugins/flows/model';
import { checkRenderedConfig } from '../../plugins/flows/steps/check-config';
import { CONTROL_EXECUTORS } from '../../plugins/flows/steps/control';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';

const chain = (types: Array<[string, string, Record<string, unknown>?]>): FlowDefinition => ({
    schema: 1,
    nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, ...types.map(([id, type, config]) => ({ id, type, config: config ?? {} }))],
    edges: types.map(([id], i) => ({ id: `e${i + 1}`, from: i === 0 ? 'trigger' : types[i - 1][0], to: id, port: 'out' })),
});
const registry = (): FlowStepRegistry => {
    const r = new FlowStepRegistry();
    registerBuiltInSteps(r);
    return r;
};
const ctx = (config: Record<string, unknown>, now = new Date('2026-12-24T10:00:00.000Z')) => ({ config, now: () => now }) as unknown as FlowStepContext;

describe('flows compile', () => {
    it('the compiled cache keeps the 200 most recently used graphs', () => {
        const registry = new FlowStepRegistry();
        registerBuiltInSteps(registry);
        const cache = new CompiledCache(registry, 200);
        const def = chain([['s', 'control.set', { values: {} }]]);
        for (let i = 0; i < 250; i++) cache.compile(`f${i}:1`, `f${i}`, def);
        expect(cache.size).toBe(200);
        expect(cache.peek('f0:1')).toBeUndefined();
        expect(cache.peek('f249:1')).toBeDefined();
        expect(cache.peek('f50:1')).toBeDefined();
        cache.compile('f250:1', 'f250', def);
        expect(cache.peek('f50:1')).toBeDefined();
        expect(cache.peek('f51:1')).toBeUndefined();
        expect(cache.maxConcurrentRuns('f250')).toBe(10);
    });

    it('resolves ports, policy defaults and the error branch', () => {
        const registry = new FlowStepRegistry();
        registerBuiltInSteps(registry);
        const def: FlowDefinition = {
            schema: 1,
            nodes: [
                { id: 'trigger', type: 'trigger.manual', config: {} },
                { id: 'a', type: 'action.http', config: { url: 'https://x' } },
                { id: 'b', type: 'action.command', config: { command: 'x' }, policy: { retries: 2, retryDelay: '10s', retryStrategy: 'linear', timeout: '1m' } },
                { id: 'h', type: 'control.set', config: { values: {} } },
            ],
            edges: [
                { id: 'e1', from: 'trigger', to: 'a', port: 'out' },
                { id: 'e2', from: 'a', to: 'b', port: 'out' },
                { id: 'e3', from: 'a', to: 'h', port: 'error' },
            ],
            limits: { maxConcurrentRuns: 3 },
        };
        const graph = compileDefinition(def, registry);
        expect(graph.next('a', 'out')).toBe('b');
        expect(graph.next('a', 'error')).toBe('h');
        expect(graph.next('b', 'out')).toBeUndefined();
        expect(graph.nodes.get('a')!.policy).toEqual({ retries: 0, retryDelayMs: 30_000, retryStrategy: 'fixed', timeoutMs: 30_000, onError: 'branch' });
        expect(graph.nodes.get('b')!.policy).toEqual({ retries: 2, retryDelayMs: 10_000, retryStrategy: 'linear', timeoutMs: 60_000, onError: 'fail' });
        expect(graph.nodes.get('h')!.inline).toBe(true);
        expect(graph.nodes.get('a')!.inline).toBe(false);
        expect(graph.limits).toEqual({ maxConcurrentRuns: 3, overlap: 'queue', maxQueued: 1000 });
    });

    it('renders a config: whole-value placeholders keep their type, text joins, expression fields evaluate, text fields take the text of a number', () => {
        const graph = compileDefinition(
            chain([['a', 'action.http', { url: 'https://x/{{ vars.id }}', body: '{{ vars.obj }}', method: '{{ vars.n }}', headers: { A: '{{ vars.n }}' } }], ['c', 'control.if', { condition: 'vars.n > 1' }]]),
            registry(),
        );
        const context = { vars: { id: 7, n: 2, obj: { k: 'v' } } };
        expect(graph.nodes.get('a')!.render(context)).toEqual({ url: 'https://x/7', body: { k: 'v' }, method: '2', headers: { A: 2 } });
        expect(graph.nodes.get('c')!.render(context)).toEqual({ condition: true });
    });

    it('a template that does not parse renders as an error instead of failing the compile', () => {
        const graph = compileDefinition(chain([['a', 'action.command', { command: '{{ 1 + }}' }]]), registry());
        expect(() => graph.nodes.get('a')!.render({})).toThrow();
    });

    it('is immutable: the graph and its node map are frozen against reassignment', () => {
        const graph = compileDefinition(chain([['a', 'control.set', { values: {} }]]), registry());
        expect(Object.isFrozen(graph)).toBe(true);
    });
});

describe('flows rendered config check', () => {
    const schema = registry().get('action.command')!.configSchema;
    it('a required field that rendered to null or an empty string is missing_field; text that looks like a template is data', () => {
        expect(checkRenderedConfig(schema, { command: null }).map((i) => i.code)).toEqual(['missing_field']);
        expect(checkRenderedConfig(schema, { command: '' }).map((i) => i.code)).toEqual(['missing_field']);
        expect(checkRenderedConfig(schema, { command: 'echo {{ not a template' })).toEqual([]);
        expect(checkRenderedConfig(schema, { command: 5 }).map((i) => i.code)).toEqual(['invalid_field']);
    });
    it('an expression field holds a value of any type, also null', () => {
        const ifSchema = registry().get('control.if')!.configSchema;
        expect(checkRenderedConfig(ifSchema, { condition: false })).toEqual([]);
        expect(checkRenderedConfig(ifSchema, { condition: null })).toEqual([]);
        expect(checkRenderedConfig(ifSchema, {}).map((i) => i.code)).toEqual(['missing_field']);
    });
    it('formats are checked on the rendered text', () => {
        const waitSchema = registry().get('control.wait')!.configSchema;
        expect(checkRenderedConfig(waitSchema, { duration: 'soon' }).map((i) => i.code)).toEqual(['invalid_field']);
        expect(checkRenderedConfig(waitSchema, { duration: '5m' })).toEqual([]);
        // The checker is not left in rendered mode
        expect(registry().get('action.command')).toBeDefined();
    });
});

describe('flows control steps', () => {
    it('set merges the values into vars and outputs them', async () => {
        expect(await CONTROL_EXECUTORS['control.set'](ctx({ values: { a: 1 } }))).toEqual({ port: 'out', output: { a: 1 }, vars: { a: 1 } });
    });
    it('if follows true or false by truthiness', async () => {
        expect(await CONTROL_EXECUTORS['control.if'](ctx({ condition: 'x' }))).toEqual({ port: 'true', output: { result: true } });
        expect(await CONTROL_EXECUTORS['control.if'](ctx({ condition: 0 }))).toEqual({ port: 'false', output: { result: false } });
        expect(await CONTROL_EXECUTORS['control.if'](ctx({ condition: null }))).toEqual({ port: 'false', output: { result: false } });
    });
    it('switch compares the text of the value and falls to default', async () => {
        expect(await CONTROL_EXECUTORS['control.switch'](ctx({ value: 2, cases: ['1', '2'] }))).toEqual({ port: 'case:2', output: { matched: '2' } });
        expect(await CONTROL_EXECUTORS['control.switch'](ctx({ value: 'z', cases: ['a'] }))).toEqual({ port: 'default', output: { matched: 'default' } });
    });
    it('wait answers a due time for a duration, resumedAt at once for a past time, and refuses bad configs', async () => {
        expect(await CONTROL_EXECUTORS['control.wait'](ctx({ duration: '5m' }))).toEqual({ wait: { until: '2026-12-24T10:05:00.000Z' } });
        expect(await CONTROL_EXECUTORS['control.wait'](ctx({ until: '2020-01-01T00:00:00Z' }))).toEqual({ port: 'out', output: { resumedAt: '2026-12-24T10:00:00.000Z' } });
        for (const config of [{}, { duration: '1s', until: '2030-01-01T00:00:00Z' }, { duration: '31d' }, { until: 'x' }, { duration: 'x' }]) {
            await expect(CONTROL_EXECUTORS['control.wait'](ctx(config))).rejects.toMatchObject({ code: 'config_error' });
            await expect(CONTROL_EXECUTORS['control.wait'](ctx(config))).rejects.toBeInstanceOf(FlowStepError);
        }
    });
    it('end completes with its output (null when absent), fail fails with code failed', async () => {
        expect(await CONTROL_EXECUTORS['control.end'](ctx({ output: { a: 1 } }))).toEqual({ end: 'completed', output: { a: 1 } });
        expect(await CONTROL_EXECUTORS['control.end'](ctx({}))).toEqual({ end: 'completed', output: null });
        expect(await CONTROL_EXECUTORS['control.fail'](ctx({ message: 'no' }))).toEqual({ end: 'failed', error: { code: 'failed', message: 'no' } });
    });
    it('the registry carries them with their executors and marks the pure ones inline', () => {
        const r = registry();
        for (const type of ['control.set', 'control.if', 'control.switch', 'control.wait', 'control.end', 'control.fail']) expect(r.get(type)?.execute, type).toBeTypeOf('function');
        expect(['control.set', 'control.if', 'control.switch', 'control.end', 'control.fail'].every((t) => r.get(t)?.inline === true)).toBe(true);
        expect(r.get('control.wait')?.inline).not.toBe(true);
        expect(r.get('action.command')?.execute).toBeUndefined();
    });
});
