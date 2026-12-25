/** The shared validation vectors (contract section 4): every case, compared as a set of the members the file gives. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { checkEventTrigger, type FlowStepType } from '@qodalis/cli-server-abstractions';
import { CliEventCatalog } from '../events/cli-event-catalog';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import { createTaskStep } from '../../plugins/flows/tasks/step';
import { validateDefinition, isValid } from '../../plugins/flows/validate';
import type { FlowDefinition, FlowIssue } from '../../plugins/flows/model';

interface Expected {
    code: string;
    nodeId?: string;
    edgeId?: string;
    field?: string;
    severity?: string;
}
interface Vector {
    name: string;
    definition: FlowDefinition;
    issues: Expected[];
}
const file = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugins', 'flows', 'test', 'fixtures', '2026-12-24-flows-validation-vectors.json'), 'utf8')) as {
    steps: FlowStepType[];
    permissions: string[];
    commandPermissions: Record<string, string[]>;
    cases: Vector[];
};

const registry = new FlowStepRegistry();
registerBuiltInSteps(registry);
// The vector file is JSON: its `available: false` is the contract's `available: () => false`
for (const step of file.steps) registry.register({ ...step, ...(typeof (step as { available?: unknown }).available === 'boolean' ? { available: () => (step as { available?: unknown }).available as boolean } : {}) }, 'demo');
const context = {
    hasPermission: (name: string) => file.permissions.includes(name),
    commandPermissions: (command: string) => file.commandPermissions[command.trim().split(/\s+/)[0]] ?? [],
};

const members = ['code', 'nodeId', 'edgeId', 'field', 'severity'] as const;
const matches = (actual: FlowIssue, expected: Expected) => members.every((m) => expected[m] === undefined || (actual as unknown as Record<string, unknown>)[m] === expected[m]);

describe('validation vectors', () => {
    it.each(file.cases.map((c, i) => [`${i}: ${c.name}`, c] as const))('%s', (_name, c) => {
        const actual = validateDefinition(structuredClone(c.definition), registry, context);
        // A set: each expected issue matches one distinct actual issue and nothing else is reported
        const rest = [...actual];
        const unmatched: Expected[] = [];
        for (const expected of c.issues) {
            const at = rest.findIndex((a) => matches(a, expected));
            if (at >= 0) rest.splice(at, 1);
            else unmatched.push(expected);
        }
        expect({ unmatched, extra: rest.map(({ message: _m, ...issue }) => issue) }).toEqual({ unmatched: [], extra: [] });
        expect(isValid(actual)).toBe(!c.issues.some((i) => (i.severity ?? 'error') === 'error'));
    });
});

describe('maxRunDays in validation', () => {
    const def = (step: { id: string; type: string; config: Record<string, unknown> }): FlowDefinition => ({
        schema: 1,
        nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, step],
        edges: [{ id: 'e1', from: 'trigger', to: step.id, port: 'out' }],
    } as unknown as FlowDefinition);
    // The task step is registered by the flows plugin, not with the built-ins
    const withTasks = new FlowStepRegistry();
    registerBuiltInSteps(withTasks);
    withTasks.register(createTaskStep({} as never), 'flows');
    const fields = (d: FlowDefinition, maxRunDays?: number) => validateDefinition(d, withTasks, { ...context, maxRunDays }).filter((i) => i.message.includes('maxRunDays')).map((i) => `${i.nodeId}.${i.field}`);

    it('a task due time, a wait or an event wait longer than the run may live is an issue; without the setting nothing is checked', () => {
        const task = def({ id: 't', type: 'human.task', config: { title: 'x', actors: { groups: ['admin'] }, due: '20d' } });
        expect(fields(task, 10)).toEqual(['t.due']);
        expect(fields(task, 30)).toEqual([]);
        expect(fields(task, undefined)).toEqual([]);
        expect(fields(def({ id: 'w', type: 'control.wait', config: { duration: '12d' } }), 10)).toEqual(['w.duration']);
        expect(fields(def({ id: 'e', type: 'control.waitForEvent', config: { event: 'a:b', timeout: '12d' } }), 10)).toEqual(['e.timeout']);
        // a template is only known at run time
        expect(fields(def({ id: 'w', type: 'control.wait', config: { duration: '{{ trigger.input.d }}' } }), 10)).toEqual([]);
    });
});

describe('event triggers (contract 3A.1)', () => {
    const catalog = new CliEventCatalog();
    catalog.add('s', [
        { type: 'a:quiet', description: 'x', group: 'T', audience: 'authenticated', triggers: false },
        { type: 'a:secret', description: 'x', group: 'T', audience: { permission: 'secret:read' } },
        { type: 'a:open', description: 'x', group: 'T', audience: 'authenticated' },
    ]);
    const flow = (event: string, permissions: string[], type = 'trigger.event'): FlowDefinition =>
        ({
            schema: 1,
            permissions,
            nodes: [{ id: 'trigger', type, config: { event } }, { id: 'e', type: 'control.end', config: {} }],
            edges: [{ id: 'e1', from: 'trigger', to: 'e', port: 'out' }],
        }) as unknown as FlowDefinition;
    const codes = (d: FlowDefinition) =>
        validateDefinition(d, registry, { ...context, eventTrigger: (t, p) => checkEventTrigger(catalog.find(t), (x) => p.includes(x)) ?? undefined }).filter((i) => i.code.startsWith('event_')).map((i) => i.code);

    it('triggers:false is event_not_triggerable; a permission type needs the permission in the flow', () => {
        expect(codes(flow('a:quiet', []))).toEqual(['event_not_triggerable']);
        expect(codes(flow('a:secret', []))).toEqual(['event_permission']);
        expect(codes(flow('a:secret', ['secret:read']))).toEqual([]);
        expect(codes(flow('a:open', []))).toEqual([]);
        expect(codes(flow('a:quiet', [], 'control.waitForEvent'))).toEqual(['event_not_triggerable']);
    });
});
