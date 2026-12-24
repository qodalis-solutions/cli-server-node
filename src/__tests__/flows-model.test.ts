/** The definition model: canonical form (contract section 4) and durations. */
import { describe, it, expect } from 'vitest';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import { canonicalize, parseDuration, type FlowDefinition } from '../../plugins/flows/model';

const registry = new FlowStepRegistry();
registerBuiltInSteps(registry);

describe('parseDuration', () => {
    it('reads a number and a unit: ms, s, m, h, d, fractions allowed', () => {
        expect(parseDuration('250ms')).toBe(250);
        expect(parseDuration('90s')).toBe(90_000);
        expect(parseDuration('5m')).toBe(300_000);
        expect(parseDuration('1.5h')).toBe(5_400_000);
        expect(parseDuration('2d')).toBe(172_800_000);
        expect(parseDuration('0.5s')).toBe(500);
    });

    it('refuses anything else', () => {
        for (const text of ['90', '5 m', 's', '-5s', '1e3s', '.5s', '5x', '', '1h30m', ' 5m']) expect(parseDuration(text), text).toBeUndefined();
        expect(parseDuration(90)).toBeUndefined();
        expect(parseDuration(undefined)).toBeUndefined();
    });
});

describe('canonicalize', () => {
    const messy = (): FlowDefinition => ({
        schema: 1,
        nodes: [
            { id: 'a', type: 'control.set', config: { values: { n: 1 } }, policy: { retries: 0, retryDelay: '30s', retryStrategy: 'fixed', timeout: '5m', onError: 'fail' } },
            { id: 'sw', type: 'control.switch', config: { value: 'vars.n', cases: ['x', 'y'] }, name: 'Pick', position: { x: 1, y: 2 } },
            { id: 'trigger', type: 'trigger.manual', config: {} },
            { id: 'h', type: 'action.http', config: { url: 'https://example.com' }, policy: { timeout: '30s', retries: 2 } },
            { id: 'end', type: 'control.end', config: {} },
        ],
        edges: [
            { id: 'z9', from: 'sw', port: 'default', to: 'end' },
            { id: 'z8', from: 'sw', port: 'case:y', to: 'h' },
            { id: 'q', from: 'trigger', port: 'out', to: 'a' },
            { id: 'z7', from: 'h', port: 'error', to: 'end' },
            { id: 'r', from: 'a', port: 'out', to: 'sw' },
            { id: 'z6', from: 'sw', port: 'case:x', to: 'end' },
            { id: 's', from: 'h', port: 'out', to: 'end' },
        ],
        variables: {},
        permissions: [],
        limits: { maxConcurrentRuns: 10, overlap: 'queue', maxQueued: 1000 },
    });

    it('puts the trigger node first and keeps the other nodes in the order given', () => {
        expect(canonicalize(messy(), registry).nodes.map((n) => n.id)).toEqual(['trigger', 'a', 'sw', 'h', 'end']);
    });

    it('orders edges by their from node, then by port order, and numbers them e1, e2, ...', () => {
        const edges = canonicalize(messy(), registry).edges;
        expect(edges.map((e) => `${e.id} ${e.from}.${e.port}`)).toEqual([
            'e1 trigger.out',
            'e2 a.out',
            'e3 sw.case:x',
            'e4 sw.case:y',
            'e5 sw.default',
            'e6 h.out',
            'e7 h.error',
        ]);
    });

    it('does not write defaults', () => {
        const out = canonicalize(messy(), registry);
        expect(out.variables).toBeUndefined();
        expect(out.permissions).toBeUndefined();
        expect(out.limits).toBeUndefined();
        expect(out.nodes[1]).toEqual({ id: 'a', type: 'control.set', config: { values: { n: 1 } } });
        // action.http: 30s is its default timeout, retries 2 is not
        expect(out.nodes[3]).toEqual({ id: 'h', type: 'action.http', config: { url: 'https://example.com' }, policy: { retries: 2 } });
    });

    it('writes only what differs from the defaults, and keeps a name and a position', () => {
        const input = messy();
        input.variables = { region: 'eu' };
        input.permissions = ['http:request'];
        input.limits = { maxConcurrentRuns: 3, overlap: 'queue', maxQueued: 1000 };
        input.nodes[3].policy = { timeout: '5m', onError: 'branch' };
        const out = canonicalize(input, registry);
        expect(out).toMatchObject({ variables: { region: 'eu' }, permissions: ['http:request'], limits: { maxConcurrentRuns: 3 } });
        expect(out.limits).toEqual({ maxConcurrentRuns: 3 });
        // 5m is not the http default (30s); onError branch is the default when an error edge exists
        expect(out.nodes[3].policy).toEqual({ timeout: '5m' });
        expect(out.nodes[2]).toMatchObject({ id: 'sw', name: 'Pick', position: { x: 1, y: 2 } });
    });

    it('onError fail is the default without an error edge and is written with one', () => {
        const input = messy();
        input.nodes[0].policy = { onError: 'branch' };
        expect(canonicalize(input, registry).nodes[1].policy).toEqual({ onError: 'branch' });
        input.nodes[3].policy = { onError: 'fail' };
        expect(canonicalize(input, registry).nodes[3].policy).toEqual({ onError: 'fail' });
    });

    it('config and edges are always there, empty when empty', () => {
        const out = canonicalize({ schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual' } as never], edges: undefined as never }, registry);
        expect(out).toEqual({ schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }], edges: [] });
    });

    it('keeps a config\'s own values as written, defaults included', () => {
        const out = canonicalize({ schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'n', type: 'action.notify', config: { severity: 'info', title: 'T', message: 'M' } }], edges: [] }, registry);
        expect(out.nodes[1].config).toEqual({ severity: 'info', title: 'T', message: 'M' });
    });

    it('is idempotent and does not change its input', () => {
        const input = messy();
        const copy = JSON.parse(JSON.stringify(input));
        const once = canonicalize(input, registry);
        expect(input).toEqual(copy);
        expect(canonicalize(once, registry)).toEqual(once);
        expect(JSON.stringify(canonicalize(once, registry))).toBe(JSON.stringify(once));
    });
});
