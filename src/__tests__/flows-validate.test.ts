/** The shared validation vectors (contract section 4): every case, compared as a set of the members the file gives. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { FlowStepType } from '@qodalis/cli-server-abstractions';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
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
