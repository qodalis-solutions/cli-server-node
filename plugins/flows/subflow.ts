import { FlowStepError, hasCliPermission, type FlowStepType } from '@qodalis/cli-server-abstractions';
import type { FlowRunRecord, FlowsStore } from './store';
import type { FlowsCaller, FlowsService } from './service';
import { MAX_TRIGGER_HOPS } from './triggers';
import { SYSTEM_CALLER } from './service';

/** `control.subflow` (contract section 7d): starts another flow and, by default, waits for it through the signal of a step. */
export class SubflowService {
    constructor(
        private readonly service: () => FlowsService,
        private readonly store: FlowsStore,
        private readonly logger?: { warn(message: string): void },
    ) {}

    step(): Pick<FlowStepType, 'execute'> {
        return {
            execute: async (ctx) => {
                const c = ctx.config;
                const flow = typeof c.flow === 'string' ? c.flow : '';
                const hops = (ctx.context.run.hops ?? 0) + 1;
                if (hops >= MAX_TRIGGER_HOPS) throw new FlowStepError('too_deep', `flows start each other ${hops} levels deep (at most ${MAX_TRIGGER_HOPS - 1})`);
                const wait = c.wait !== false;
                const permissions = ctx.caller.permissions ?? [];
                const caller: FlowsCaller = { userId: ctx.caller.userId, userName: ctx.caller.userName, permissions, can: (p) => hasCliPermission(permissions, p) };
                let runId: string;
                try {
                    ({ runId } = await this.service().startRun(flow, { input: c.input === undefined || c.input === null ? {} : c.input }, caller, { kind: 'flow', parent: { runId: ctx.runId, nodeId: ctx.nodeId, visit: ctx.visit ?? 1 }, wait, hops, correlationId: ctx.context.run.correlationId, ...(typeof ctx.rawConfig?.flow === 'string' && ctx.rawConfig.flow.includes('{{') ? { templatedName: true as const } : {}) }));
                } catch (err) {
                    if (err instanceof Error && 'code' in err) throw new FlowStepError(String((err as { code: unknown }).code), err.message);
                    throw err;
                }
                if (!wait) return { port: 'out', output: { runId } };
                return { wait: { signal: true, note: { runId } } };
            },
        };
    }

    /** A run ended: tell the run that waits for it, and cancel the runs it was still waiting for. */
    async onRunEnd(run: FlowRunRecord, flags: { subflow: boolean }): Promise<void> {
        const trigger = run.trigger as { kind?: string; parent?: { runId: string; nodeId: string; visit: number }; wait?: boolean } | undefined;
        if (trigger?.kind === 'flow' && trigger.parent && trigger.wait !== false) await this.tellParent(run, trigger.parent);
        if (flags.subflow) await this.cancelChildren(run.id);
    }

    private async tellParent(child: FlowRunRecord, parent: { runId: string; nodeId: string; visit: number }): Promise<void> {
        const result =
            child.status === 'completed'
                ? { port: 'out', output: child.output }
                : { port: 'error', error: { code: 'subflow_failed', message: `the flow ${child.flowName} ${child.status === 'timed_out' ? 'timed out' : child.status}${child.error ? ` (${child.error.code}: ${child.error.message})` : ''}` } };
        // A parent that has not parked yet keeps the signal for its park (the store does it); false means the parent ended or moved on
        await this.service().signal(parent.runId, parent.nodeId, parent.visit, result);
    }

    /** The child a step of this run waits for (its row is `waiting`, or closed with the run: `cancelled` or `timed_out`). */
    private async cancelChildren(runId: string): Promise<void> {
        const steps = await this.store.stepsWithStatus(runId, ['waiting', 'cancelled', 'timed_out']);
        for (const row of steps) {
            const child = row.type === 'control.subflow' && ['waiting', 'cancelled', 'timed_out'].includes(row.status) && row.output && typeof row.output === 'object' ? (row.output as { runId?: unknown }).runId : undefined;
            if (typeof child === 'string') await this.service().cancel(SYSTEM_CALLER, child).catch(() => undefined);
        }
    }
}
