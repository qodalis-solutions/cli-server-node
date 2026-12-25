/** The third set of engine vectors (flows-engine-vectors-3.json): signals, tasks, loops, event waits, subflows, log, check, run.error, limits, custom actions. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { runVectorCase, type VectorCase } from './vectors-2-engine-harness';

const file = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugins', 'flows', 'test', 'fixtures', 'flows-engine-vectors-3.json'), 'utf8')) as { cases: VectorCase[] };

describe('engine vectors 3', () => {
    it.each(file.cases.map((c, i) => [`${i}: ${c.name}`, c] as const))('%s', async (_n, c) => {
        const actual = await runVectorCase(c);
        const want = c.expect;
        expect(actual.status).toBe(want.status);
        if (want.error) expect({ code: actual.error?.code, ...(want.error.nodeId ? { nodeId: actual.error?.nodeId } : {}), ...(want.error.message !== undefined ? { message: actual.error?.message } : {}) }).toEqual(want.error);
        else expect(actual.error).toBeUndefined();
        expect(actual.output).toEqual(want.output);
        expect(actual.vars).toEqual(want.vars);
        expect(actual.steps).toEqual(want.steps);
        expect(actual.tasks).toEqual(want.tasks);
        expect(actual.runs).toEqual(want.runs);
        if (want.refusals) expect(actual.refusals).toEqual(want.refusals);
        if (want.requests) expect(actual.requests).toEqual(want.requests);
        if (want.pauses) expect(actual.pauses).toEqual(want.pauses);
        if (want.traces) expect(actual.traces).toEqual(want.traces);
        if (want.leaked !== undefined) expect(actual.leaked).toBe(want.leaked);
    }, 60_000);
});
