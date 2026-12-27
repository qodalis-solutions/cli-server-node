/** The shared vectors of the pure rules of flows and tasks together (`fixtures/2026-12-27-tasks-flows-vectors.json`): the Python and .NET plugins run the same file. */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { eventPermissionRefusal, runNeedsPublishGuard } from '../../plugins/flows/guards';
import { FLOW_TRIGGER_MAX_DEPTH, decideTaskTrigger, flowLimitDecision, flowSourceRef, parseSourceRef, parseWaitTimeout, publishDecision, publishRefusalText, readTriggerConfig, runDataDecision, taskTriggerPrefilter, taskTriggerRefusal, triggerConfigProblems, waitConfigProblems, waitResolution, waitTarget } from '../../plugins/tasks/flow-rules';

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

    it.each(vectors.triggerConfigRead)('read trigger config: $name', ({ config, expect: want, problems }: { config: unknown; expect: unknown; problems?: unknown[] }) => {
        if (problems) expect(triggerConfigProblems(config)).toEqual(problems);
        expect(readTriggerConfig(config)).toEqual(want);
    });

    it.each(vectors.waitTargetRead)('read wait target: $name', ({ config, expect: want }: { config: unknown; expect: unknown }) => expect(waitTarget(config)).toEqual(want));

    it.each(vectors.waitTimeout)('wait timeout: $value', ({ value, missing, expect: want }: { value?: unknown; missing?: boolean; expect: unknown }) => expect(parseWaitTimeout(missing ? undefined : value)).toEqual(want));

    it.each([...vectors.nullVersusMissing, ...vectors.precedence])('trigger: $name', ({ config, flowId, event, statuses, expect: want }: { config: unknown; flowId: string; event: never; statuses: Array<{ id: string; name: string }>; expect: unknown }) => {
        expect(decideTaskTrigger(readTriggerConfig(config), flowId, event, statuses)).toEqual(want);
    });

    it.each(vectors.waitResolutionMoved)('wait (moved): $name', ({ config, event, task, moved, expect: want }: { config: unknown; event: string; task: never; moved: never; expect: unknown }) => {
        expect(waitResolution(waitTarget(config), event, task, moved ?? undefined)).toEqual(want);
    });

    it.each(vectors.prefilter)('prefilter: $name', ({ config, flowId, event, expect: want }: { config: unknown; flowId: string; event: never; expect: boolean }) => {
        expect(taskTriggerPrefilter(readTriggerConfig(config), flowId, event)).toBe(want);
    });

    it.each(vectors.runDataDecision)('run data: $name', ({ callerAdmin, projects, expect: want }: { callerAdmin: boolean; projects: Array<{ private: boolean; callerCanSee: boolean }>; expect: boolean }) => {
        expect(runDataDecision({ callerAdmin, projects })).toBe(want);
    });

    it.each(vectors.publishDecision)('publish: $name', ({ callerAdmin, flowGrantsAdmin, projects, expect: want, text }: { callerAdmin: boolean; flowGrantsAdmin: boolean; projects: never; expect: unknown; text: string | null }) => {
        const decided = publishDecision({ callerAdmin, flowGrantsAdmin, projects });
        expect(decided).toEqual(want);
        if (text) expect(publishRefusalText(decided)).toBe(text);
    });

    it.each(vectors.flowLimit)('limit: $perRun/$perHour with $inRun/$inHour', ({ expect: want, ...input }: { perRun: number; perHour: number; inRun: number; inHour: number; expect: unknown }) => {
        expect(flowLimitDecision(input)).toEqual(want);
    });

    it.each(vectors.sourceRef)('source reference: $parse$ref', (c: { make?: [string, string, number]; ref?: string; parse?: string | null; expect?: unknown }) => {
        if (c.make) expect(flowSourceRef(...c.make)).toBe(c.ref);
        else expect(parseSourceRef(c.parse)).toEqual(c.expect);
    });

    it.each(vectors.runNeedsPublishGuard)('which runs ask canPublish: $name', ({ version, publishedVersion, debug, expect: want }: { version: 'draft' | number | null; publishedVersion: number | null; debug: boolean; expect: boolean }) => {
        expect(runNeedsPublishGuard({ version, publishedVersion, debug })).toBe(want);
    });

    it.each(vectors.triggerRefusal)('trigger refusal: $name', (c: { kind: string; grantsUse?: boolean; member?: boolean; project?: string; permission?: string; expect: unknown }) => {
        if (c.kind === 'task') expect(taskTriggerRefusal({ grantsUse: c.grantsUse as boolean, member: c.member as boolean, project: c.project as string })).toEqual(c.expect);
        else expect(eventPermissionRefusal(c.permission as string)).toEqual(c.expect);
    });
});
