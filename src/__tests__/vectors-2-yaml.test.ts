/** The second set of YAML vectors (flows-yaml-vectors-2.json): read, write byte for byte, round trips, error positions. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import { createTaskStep } from '../../plugins/flows/tasks/step';
import { readFlowYaml } from '../../plugins/flows/yaml/read';
import { writeFlowYaml } from '../../plugins/flows/yaml/write';

const dir = join(__dirname, '..', '..', 'plugins', 'flows', 'test', 'fixtures');
const first = JSON.parse(readFileSync(join(dir, '2026-12-24-flows-yaml-vectors.json'), 'utf8'));
const file = JSON.parse(readFileSync(join(dir, 'flows-yaml-vectors-2.json'), 'utf8'));
const registry = new FlowStepRegistry();
registerBuiltInSteps(registry);
registry.register(createTaskStep({} as never), 'flows');
for (const step of [...first.steps, ...file.steps]) registry.register(step, step.type.split('.')[0]);
const permissions: string[] = [...first.permissions, ...file.permissions];
const read = (text: string) => readFlowYaml(text, registry, { hasPermission: (p) => permissions.includes(p) });
const strip = (f: any) => {
    const { line: _l, issues: _i, ...rest } = f;
    return rest;
};
const key = (e: { line?: number; column?: number; code: string }) => (e.line === undefined ? e.code : `${e.line}:${e.column} ${e.code}`);

describe('YAML vectors 2', () => {
    it.each(file.read.map((c: any) => [c.name, c]))('read %s', (_n, c: any) => {
        const result = read(c.yaml);
        if (c.errors) {
            expect(result.errors.map(key).sort()).toEqual(c.errors.map(key).sort());
            expect(result.flows).toEqual([]);
        } else {
            expect(result.errors).toEqual([]);
            expect(result.flows.map(strip)).toEqual(c.flows);
        }
    });
    it.each(file.write.map((c: any) => [c.name, c]))('write %s byte for byte, and it reads back', (_n, c: any) => {
        expect(writeFlowYaml([c.flow], registry)).toBe(c.yaml);
        const back = read(c.yaml);
        expect(back.errors).toEqual([]);
        expect(back.flows.map(strip)).toEqual([JSON.parse(JSON.stringify(c.flow))]);
    });
});
