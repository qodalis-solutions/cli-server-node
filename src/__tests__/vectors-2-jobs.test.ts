/** The job definition vectors (jobs-definition-vectors.json): validation, YAML read and write, the example files. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { canonicalizeJob, validateJob } from '../../plugins/jobs/definitions/model';
import { readJobYaml, writeJobYaml } from '../../plugins/jobs/definitions/yaml';

const file = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugins', 'jobs', 'test', 'fixtures', 'jobs-definition-vectors.json'), 'utf8'));
const port = {
    checkExpression: (e: string) => (e.includes('((') ? 'unexpected (' : undefined),
    stepKind: (type: string) => file.flows.steps.find((s: any) => s.type === type),
    checkStepConfig: () => [] as Array<{ field: string; message: string }>,
};
const ctx = (name: string) => (name === 'flows' ? { flows: port } : name === 'deferred' ? { deferFlows: true } : {});
const k = (i: { code: string; field: string; severity?: string }) => `${i.code} ${i.field} ${i.severity ?? 'error'}`;
const ke = (e: { line?: number; column?: number; code: string }) => `${e.line}:${e.column} ${e.code}`;

describe('job definition vectors', () => {
    it.each(file.validate.map((c: any, i: number) => [`${i}: ${c.name}`, c]))('validate %s', (_n, c: any) => {
        const issues = validateJob(canonicalizeJob(structuredClone(c.definition)), ctx(c.context) as never);
        expect(issues.map((i) => k(i as never)).sort()).toEqual(c.issues.map(k).sort());
    });
    it.each(file.read.map((c: any) => [c.name, c]))('read %s', (_n, c: any) => {
        const r = readJobYaml(c.yaml, ctx(c.context) as never);
        if (c.errors) {
            expect(r.errors.map(ke).sort()).toEqual(c.errors.map(ke).sort());
            expect(r.jobs).toEqual([]);
        } else {
            expect(r.errors).toEqual([]);
            expect(r.jobs.map((j) => j.definition)).toEqual(c.definitions);
        }
    });
    it.each(file.write.map((c: any) => [c.name, c]))('write %s byte for byte and read back', (_n, c: any) => {
        expect(writeJobYaml(c.definitions)).toBe(c.yaml);
        expect(readJobYaml(c.yaml, ctx('flows') as never).jobs.map((j) => j.definition)).toEqual(c.definitions);
    });
    it.each(file.examples.map((c: any) => [c.file, c]))('example %s', (_n, c: any) => {
        const r = readJobYaml(c.yaml, ctx(c.context) as never);
        expect(r.errors).toEqual([]);
        expect(r.jobs[0].definition).toEqual(c.definition);
        expect(writeJobYaml([r.jobs[0].definition])).toBe(c.writes);
        expect(readJobYaml(c.writes, ctx('flows') as never).jobs[0].definition).toEqual(c.definition);
    });
    it('the example files of the folder are the ones in the vectors, byte for byte', () => {
        for (const e of file.examples) expect(readFileSync(join(__dirname, '..', '..', 'plugins', 'jobs', 'test', 'fixtures', 'jobs-examples', e.file), 'utf8')).toBe(e.yaml);
    });
});
