/** The shared vectors of the pure rules of flows and tasks together (`fixtures/2026-12-27-tasks-flows-vectors.json`): the Python and .NET plugins run the same file. */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { FLOW_TRIGGER_MAX_DEPTH, decideTaskTrigger, readTriggerConfig, triggerConfigProblems, waitConfigProblems, waitResolution, waitTarget } from '../../plugins/tasks/flow-rules';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-27-tasks-flows-vectors.json'), 'utf8'));

describe('vectors: flows and tasks together', () => {
    it('the depth limit is the file\'s', () => expect(FLOW_TRIGGER_MAX_DEPTH).toBe(vectors.maxDepth));

    it.each(vectors.triggerFilter)('trigger: $name', ({ config, flowId, event, statuses, expect: want }: { config: unknown; flowId: string; event: never; statuses: Array<{ id: string; name: string }>; expect: unknown }) => {
        expect(triggerConfigProblems(config)).toEqual([]);
        expect(decideTaskTrigger(readTriggerConfig(config), flowId, event, statuses)).toEqual(want);
    });

    it.each(vectors.triggerConfigProblems)('trigger config: $name', ({ config, expect: want }: { config: unknown; expect: string[] }) => {
        expect(triggerConfigProblems(config).map((p) => p.field)).toEqual(want);
    });

    it.each(vectors.waitResolution)('wait: $name', ({ config, event, task, expect: want }: { config: unknown; event: string; task: { status: { name: string; category: string } } | null; expect: unknown }) => {
        expect(waitConfigProblems(config)).toEqual([]);
        expect(waitResolution(waitTarget(config), event, task)).toEqual(want);
    });

    it.each(vectors.waitConfigProblems)('wait config: $name', ({ config, expect: want }: { config: unknown; expect: string[] }) => {
        expect(waitConfigProblems(config).map((p) => p.field)).toEqual(want);
    });
});
