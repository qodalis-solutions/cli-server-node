/** The flows YAML format: reader, writer and schema against the shared vectors (contract section 8), the examples and properties. */
import { describe, it, expect } from 'vitest';
import { canonicalize, type FlowDefinition } from '../../plugins/flows/model';
import { validateDefinition } from '../../plugins/flows/validate';
import { flowYamlSchema } from '../../plugins/flows/yaml/schema';
import { readFileSync } from 'fs';
import { join } from 'path';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import { writeFlowYaml } from '../../plugins/flows/yaml/write';
import { readFlowYaml } from '../../plugins/flows/yaml/read';

const FIXTURES = join(__dirname, '..', '..', 'plugins', 'flows', 'test', 'fixtures');
const vectors = JSON.parse(readFileSync(join(FIXTURES, '2026-12-24-flows-yaml-vectors.json'), 'utf8')) as {
    steps: any[];
    permissions: string[];
    read: any[];
    write: any[];
};

function registryWithVectorSteps(): FlowStepRegistry {
    const registry = new FlowStepRegistry();
    registerBuiltInSteps(registry);
    for (const step of vectors.steps) registry.register(step, step.type.split('.')[0]);
    return registry;
}

describe('YAML writer vectors', () => {
    const registry = registryWithVectorSteps();
    it.each(vectors.write.map((c) => [c.name, c]))('%s', (_name, c) => {
        const flows = c.flows ?? [c.flow];
        expect(writeFlowYaml(flows, registry)).toBe(c.yaml);
    });
});

function textOf(c: any): string {
    return c.yamlRepeat ? c.yamlRepeat.prefix + c.yamlRepeat.line.repeat(c.yamlRepeat.count) : c.yaml;
}

function read(text: string, registry = registryWithVectorSteps()) {
    return readFlowYaml(text, registry, { hasPermission: (p) => vectors.permissions.includes(p) });
}

const stripFlow = (f: any) => {
    const { line: _line, issues: _issues, ...rest } = f;
    return rest;
};

const key = (e: { line?: number; column?: number; code: string }) => (e.line === undefined ? e.code : `${e.line}:${e.column} ${e.code}`);

/**
 * Vectors that contradict the spec (reported to the lead, not bent in code): the case name and why.
 * json-stored-form-is-canonicalized: its definition has the edges a -> b (out) and b -> a (false), a cycle through no
 * control.wait, which section 4 makes `cycle_without_wait` (an error) for every definition, "checked and canonicalized like any other".
 */
const CONTRADICTING = new Set(['json-stored-form-is-canonicalized']);
/**
 * Write cases that cannot read back: w-plugin-step-with-schema-order-then-alphabetical writes the keys alpha and zeta under
 * `with` of messaging.send, whose schema has no such keys and no additionalProperties: true; section 4 makes them
 * `invalid_field`, as the read vector err-invalid-field-unknown-key-inside-with (the same type, `bogus`) expects.
 */
const WRITE_CONTRADICTING = new Set(['w-plugin-step-with-schema-order-then-alphabetical']);

describe('YAML reader vectors', () => {
    const registry = registryWithVectorSteps();
    it.each(vectors.read.filter((c) => !CONTRADICTING.has(c.name)).map((c) => [c.name, c]))('%s', (_name, c) => {
        const result = read(textOf(c), registry);
        if (c.errors) {
            const actual = result.errors.map((e) => ({ line: e.line, column: e.column, code: e.code }));
            if (c.firstOnly) {
                expect(key(actual[0])).toBe(key(c.errors[0]));
            } else {
                const expectedKeys = c.errors.map(key).sort();
                const actualKeys = actual.map((e: any, i: number) => (c.errors.some((x: any) => x.line === undefined && x.code === e.code) ? e.code : key(e))).sort();
                expect(actualKeys).toEqual(expectedKeys);
            }
            expect(result.flows).toEqual([]);
        } else {
            expect(result.errors).toEqual([]);
            expect(result.flows.map(stripFlow)).toEqual(c.flows);
        }
    });
});

describe('YAML reader vectors that contradict the spec', () => {
    it.fails('json-stored-form-is-canonicalized: the stored definition has a cycle without a wait, which section 4 refuses', () => {
        const c = vectors.read.find((x) => x.name === 'json-stored-form-is-canonicalized')!;
        const result = read(textOf(c));
        expect(result.errors).toEqual([]);
        expect(result.flows.map(stripFlow)).toEqual(c.flows);
    });
});

describe('YAML write cases that cannot read back', () => {
    it.fails('w-plugin-step-with-schema-order-then-alphabetical: keys the schema lacks under with are invalid_field', () => {
        const c = vectors.write.find((x) => x.name === 'w-plugin-step-with-schema-order-then-alphabetical')!;
        expect(read(c.yaml).errors).toEqual([]);
    });
});

describe('YAML round trips', () => {
    const registry = registryWithVectorSteps();
    const context = { hasPermission: (p: string) => vectors.permissions.includes(p) };

    it.each(vectors.write.filter((c) => !c.noReadBack && !WRITE_CONTRADICTING.has(c.name)).map((c) => [c.name, c]))('write case %s reads back to the same flow', (_name, c) => {
        const flows = c.flows ?? [c.flow];
        const back = read(c.yaml, registry);
        expect(back.errors).toEqual([]);
        expect(back.flows.map(stripFlow)).toEqual(flows.map((f: any) => ({ ...f, ...(f.description === '' ? { description: undefined } : {}) })).map((f: any) => JSON.parse(JSON.stringify(f))));
    });

    it('read(write(d)) is d and write(read(text)) is text for the definitions of the engine vectors and the valid ones of the validation vectors', () => {
        const engine = JSON.parse(readFileSync(join(FIXTURES, '2026-12-24-flows-engine-vectors.json'), 'utf8')) as { cases: Array<{ name: string; definition: FlowDefinition }> };
        const validation = JSON.parse(readFileSync(join(FIXTURES, '2026-12-24-flows-validation-vectors.json'), 'utf8')) as { steps: any[]; permissions: string[]; cases: Array<{ name: string; definition: FlowDefinition; issues: Array<{ severity?: string }> }> };
        const sets: Array<{ registry: FlowStepRegistry; definitions: FlowDefinition[]; label: string }> = [];
        const engineRegistry = new FlowStepRegistry();
        registerBuiltInSteps(engineRegistry);
        sets.push({ label: 'engine', registry: engineRegistry, definitions: engine.cases.map((c) => c.definition) });
        const validationRegistry = new FlowStepRegistry();
        registerBuiltInSteps(validationRegistry);
        for (const step of validation.steps) validationRegistry.register(step, step.type.split('.')[0]);
        sets.push({ label: 'validation', registry: validationRegistry, definitions: validation.cases.filter((c) => !c.issues.some((i) => (i.severity ?? 'error') === 'error')).map((c) => c.definition) });
        let checked = 0;
        for (const set of sets) {
            for (const raw of set.definitions) {
                const definition = canonicalize(raw, set.registry);
                if (validateDefinition(definition, set.registry, { hasPermission: () => true }).some((i) => i.severity === 'error')) continue;
                const text = writeFlowYaml([{ name: 'rt', title: 'rt', definition }], set.registry);
                const back = readFlowYaml(text, set.registry);
                expect([set.label, back.errors]).toEqual([set.label, []]);
                expect(back.flows[0].definition).toEqual(definition);
                expect(writeFlowYaml(back.flows, set.registry)).toBe(text);
                checked++;
            }
        }
        expect(checked).toBeGreaterThan(40);
    });
    void context;
});

describe('example flows', () => {
    const registry = new FlowStepRegistry();
    registerBuiltInSteps(registry, { scheduleAvailable: () => true });
    registry.register({ type: 'demo.roll_dice', title: 'Roll dice', group: 'demo', ports: ['out'], configSchema: { type: 'object', properties: { sides: { type: 'integer', default: 6 } } }, outputSchema: { type: 'object', properties: { value: { type: 'integer' } } } }, 'demo');
    for (const file of ['hello', 'weather-check', 'welcome-user', 'failed-job-alert', 'roll-dice']) {
        it(`${file}.flow.yaml reads without errors and writes back to what it reads`, () => {
            const text = readFileSync(join(FIXTURES, 'flows-examples', `${file}.flow.yaml`), 'utf8');
            const result = readFlowYaml(text, registry);
            expect(result.errors).toEqual([]);
            expect(result.flows).toHaveLength(1);
            const again = readFlowYaml(writeFlowYaml(result.flows, registry), registry);
            expect(again.errors).toEqual([]);
            expect(again.flows[0].definition).toEqual(result.flows[0].definition);
        });
    }
});

describe('YAML schema', () => {
    it('lists the available step types with their settings, `with` for plugin steps, and changes with the registry', () => {
        const registry = new FlowStepRegistry();
        registerBuiltInSteps(registry, { scheduleAvailable: () => false });
        const first = flowYamlSchema(registry) as any;
        expect(first.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
        const stepTypes = first.properties.steps.items.oneOf.map((s: any) => s.properties.type.const);
        expect(stepTypes).toEqual(expect.arrayContaining(['set', 'if', 'switch', 'wait', 'command', 'http', 'publish_event', 'notify', 'end', 'fail']));
        const http = first.properties.steps.items.oneOf.find((s: any) => s.properties.type.const === 'http');
        expect(Object.keys(http.properties)).toEqual(expect.arrayContaining(['url', 'method', 'expect_status', 'next', 'on_error', 'retry', 'timeout']));
        expect(http.required).toEqual(expect.arrayContaining(['id', 'type', 'url']));
        // trigger.schedule is not available without the jobs plugin
        expect(first.properties.trigger.oneOf.map((t: any) => t.properties.type.const)).toEqual(['event', 'manual']);
        expect(flowYamlSchema(registry)).toBe(first);
        const before = registry.signature();
        registry.register({ type: 'demo.shout', title: 'Shout', group: 'demo', ports: ['out'], configSchema: { type: 'object', properties: { text: { type: 'string', title: 'Text', description: 'What to shout' } }, required: ['text'] } }, 'demo');
        expect(registry.signature()).not.toBe(before);
        const second = flowYamlSchema(registry) as any;
        expect(second).not.toBe(first);
        const shout = second.properties.steps.items.oneOf.find((s: any) => s.properties.type.const === 'demo.shout');
        expect(shout.properties.with.properties.text).toMatchObject({ type: 'string', title: 'Text', description: 'What to shout' });
        expect(shout.required).toEqual(expect.arrayContaining(['id', 'type', 'with']));
    });
});

// ---------------------------------------------------------------------------------------------------------------------
// Property: read(write(d)) deep-equals d and write(read(write(d))) === write(d) for random canonical definitions

function prng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const WORDS = ['plain', 'yes', 'No', 'null', '~', 'true', '007', '0x1F', '1e3', '.inf', 'a: b', 'x #y', '- dash', '[x]', '{y}', '', '  pad ', 'line1\nline2', 'tab\there', 'quote"d', 'back\\slash', 'ünï', '2026-12-24', '12:30:45', 'a,b', 'end:', 'ends\n', '@at', '50%'];
const KEYS = ['a', 'b c', 'x:y', '1', 'true', 'k-1', '2', 'Name', 'ü'];

function generate(seed: number): FlowDefinition {
    const rnd = prng(seed);
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)];
    const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
    const value = (depth = 0): unknown => {
        const kind = int(0, depth > 1 ? 4 : 6);
        if (kind === 0) return pick(WORDS);
        if (kind === 1) return int(-5, 100);
        if (kind === 2) return rnd() < 0.5;
        if (kind === 3) return null;
        if (kind === 4) return pick([1.5, 0.25, 1000000, 12345.678]);
        if (kind === 5) return Array.from({ length: int(0, 3) }, () => value(depth + 1));
        const o: Record<string, unknown> = {};
        for (let i = 0; i < int(0, 3); i++) o[pick(KEYS)] = value(depth + 1);
        return o;
    };
    const free = (): Record<string, unknown> => {
        const o: Record<string, unknown> = {};
        for (let i = 0; i < int(1, 3); i++) o[pick(KEYS)] = value(1);
        return o;
    };
    const triggers = [
        () => ({ id: 'trigger', type: 'trigger.manual', config: rnd() < 0.5 ? {} : { inputSchema: { type: 'object', properties: { n: { type: 'number' }, label: { type: 'string', enum: ['a', 'b'] } } } } }),
        () => ({ id: 'trigger', type: 'trigger.event', config: rnd() < 0.5 ? { event: 'store:order.created' } : { event: 'store:*', filter: 'data.total > 1' } }),
        () => ({ id: 'trigger', type: 'trigger.schedule', config: rnd() < 0.5 ? { cron: '0 * * * *' } : { cron: '*/5 1,2 * * *', timeZone: 'Europe/Bucharest' } }),
    ];
    const permissions = new Set<string>();
    const count = int(1, 6);
    const ids = Array.from({ length: count }, (_, i) => `s${i + 1}`);
    const nodes: any[] = [pick(triggers)()];
    if (rnd() < 0.4) nodes[0].name = pick(WORDS.filter((w) => w.length > 0 && w.length < 40 && !w.includes('\n')));
    const kinds: Array<(id: string) => any> = [
        () => ({ type: 'control.set', config: { values: free() } }),
        () => ({ type: 'control.if', config: { condition: 'vars.n > 1' } }),
        () => ({ type: 'control.switch', config: { value: 'trigger.data.kind', cases: ['a', 'b', 'c'].slice(0, int(1, 3)) } }),
        () => ({ type: 'control.wait', config: { duration: pick(['5s', '1m', '1.5h']) } }),
        () => {
            permissions.add('commands:execute');
            return { type: 'action.command', config: { command: pick(['echo hi', 'echo {{ vars.x }}']) } };
        },
        () => {
            permissions.add('http:request');
            return { type: 'action.http', config: { url: 'https://example.com/x', ...(rnd() < 0.5 ? { method: 'POST', headers: { 'X-A': 'b' }, body: pick(WORDS), expectStatus: [200, '2xx'] } : {}) } };
        },
        () => {
            permissions.add('events:publish');
            return { type: 'action.publishEvent', config: { event: 'app:thing', ...(rnd() < 0.5 ? { data: free() } : {}) } };
        },
        () => ({ type: 'action.notify', config: { title: pick(WORDS) || 't', message: 'm', ...(rnd() < 0.5 ? { severity: 'warning', link: '/x' } : {}) } }),
        () => ({ type: 'control.end', config: rnd() < 0.5 ? {} : { output: free() } }),
        () => ({ type: 'control.fail', config: { message: pick(WORDS) || 'm' } }),
    ];
    const edges: any[] = [];
    const first = ids[0];
    if (rnd() < 0.85) edges.push({ from: 'trigger', to: first, port: 'out' });
    ids.forEach((id, i) => {
        const node: any = { id, ...pick(kinds)(id) };
        if (rnd() < 0.2) node.name = pick(['Step', 'ü step', 'a: b']);
        const later = ids.slice(i + 1);
        const target = () => (rnd() < 0.8 && later.length ? pick(later) : undefined);
        const ports: string[] = node.type === 'control.if' ? ['true', 'false'] : node.type === 'control.switch' ? [...node.config.cases.map((c: string) => `case:${c}`), 'default'] : node.type === 'control.end' || node.type === 'control.fail' ? [] : ['out'];
        for (const port of ports) {
            const to = target();
            if (to) edges.push({ from: id, to, port });
        }
        if (node.type !== 'control.end' && node.type !== 'control.fail') {
            const roll = rnd();
            if (roll < 0.2 && later.length) {
                edges.push({ from: id, to: pick(later), port: 'error' });
                node.policy = { onError: 'branch' };
            } else if (roll < 0.3) node.policy = { onError: pick(['continue', 'fail']) };
            if (rnd() < 0.3) node.policy = { ...node.policy, retries: int(1, 3), retryDelay: pick(['10s', '1m']), retryStrategy: pick(['linear', 'exponential']) };
            if (rnd() < 0.2) node.policy = { ...node.policy, timeout: pick(['2m', '10s']) };
        }
        if (rnd() < 0.3) node.position = { x: int(0, 500), y: int(0, 500) };
        nodes.push(node);
    });
    if (rnd() < 0.3) nodes[0].position = { x: 0, y: 0 };
    const definition: any = { schema: 1, nodes, edges: edges.map((e, i) => ({ id: `x${i}`, ...e })) };
    if (permissions.size > 0) definition.permissions = [...permissions];
    if (rnd() < 0.3) definition.variables = free();
    if (rnd() < 0.3) definition.limits = { maxConcurrentRuns: int(1, 5), ...(rnd() < 0.5 ? { overlap: 'skip' } : {}), ...(rnd() < 0.5 ? { maxQueued: int(1, 50) } : {}) };
    return definition;
}

describe('YAML round trip, generated definitions', () => {
    const registry = new FlowStepRegistry();
    registerBuiltInSteps(registry, { scheduleAvailable: () => true });
    it('200 random canonical definitions: read(write(d)) equals d and write(read(write(d))) equals write(d)', () => {
        let checked = 0;
        for (let seed = 1; seed <= 200; seed++) {
            const definition = canonicalize(generate(seed), registry);
            const issues = validateDefinition(definition, registry, { hasPermission: () => true });
            if (issues.some((i) => i.severity === 'error')) throw new Error(`seed ${seed} generated an invalid definition: ${JSON.stringify(issues.filter((i) => i.severity === 'error'))}`);
            const text = writeFlowYaml([{ name: 'gen', title: `Generated ${seed}`, definition }], registry);
            const back = readFlowYaml(text, registry);
            if (back.errors.length > 0) throw new Error(`seed ${seed}: ${JSON.stringify(back.errors)}\n${text}`);
            expect(back.flows[0].definition, `seed ${seed}\n${text}`).toEqual(definition);
            expect(writeFlowYaml(back.flows, registry), `seed ${seed}`).toBe(text);
            checked++;
        }
        expect(checked).toBe(200);
    });
});
