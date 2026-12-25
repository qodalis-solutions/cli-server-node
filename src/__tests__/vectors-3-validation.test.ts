/** The second set of validation vectors (flows-validation-vectors-3.json): tasks, loops, waits, params, runners, lanes, webhook, match. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import { createTaskStep } from '../../plugins/flows/tasks/step';
import { validateDefinition, isValid } from '../../plugins/flows/validate';
import type { FlowDefinition, FlowIssue } from '../../plugins/flows/model';

const dir = join(__dirname, '..', '..', 'plugins', 'flows', 'test', 'fixtures');
const first = JSON.parse(readFileSync(join(dir, '2026-12-24-flows-validation-vectors.json'), 'utf8'));
const file = JSON.parse(readFileSync(join(dir, 'flows-validation-vectors-3.json'), 'utf8'));

const registry = new FlowStepRegistry();
registerBuiltInSteps(registry);
registry.register(createTaskStep({} as never), 'flows');
for (const step of [...first.steps, ...file.steps]) registry.register({ ...step, ...(typeof step.available === 'boolean' ? { available: () => step.available } : {}) }, 'x');
const context = {
    hasPermission: (name: string) => first.permissions.includes(name) || file.extraPermissions.includes(name),
    commandPermissions: (command: string) => first.commandPermissions[command.trim().split(/\s+/)[0]] ?? [],
    maxRunDays: file.maxRunDays as number,
    reservedEventType: (type: string) => (file.reservedEvents as string[]).includes(type),
};
const members = ['code', 'nodeId', 'edgeId', 'field', 'severity'] as const;
const matches = (actual: FlowIssue, expected: Record<string, unknown>) => members.every((m) => expected[m] === undefined || (actual as unknown as Record<string, unknown>)[m] === expected[m]);

describe('validation vectors 3', () => {
    it.each(file.cases.map((c: any, i: number) => [`${i}: ${c.name}`, c]))('%s', (_name, c: any) => {
        const actual = validateDefinition(structuredClone(c.definition) as FlowDefinition, registry, context);
        const rest = [...actual];
        const unmatched: unknown[] = [];
        for (const expected of c.issues) {
            const at = rest.findIndex((a) => matches(a, expected));
            if (at >= 0) rest.splice(at, 1);
            else unmatched.push(expected);
        }
        expect({ unmatched, extra: rest.map(({ message: _m, ...issue }) => issue) }).toEqual({ unmatched: [], extra: [] });
        expect(isValid(actual)).toBe(!c.issues.some((i: any) => (i.severity ?? 'error') === 'error'));
    });
});
