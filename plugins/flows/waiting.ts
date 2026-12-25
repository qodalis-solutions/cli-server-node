import { NO_DEADLINE } from './engine';
import type { FlowRunListRow, FlowsStore, FlowWaitKind } from './store';

/** What a `queued` or `waiting` run waits for (contract 23.1). */
export interface FlowWaitingFor {
    kind: FlowWaitKind;
    nodeId?: string;
    since: string;
    until?: string;
    ref?: string;
    detail?: string;
    /** The facts as fields: task `{ title, actors }`, event `{ type, match }`, retry `{ attempt, maxAttempts, error }`, subflow `{ flow, status? }`, debugger `{ step }`, queue `{ active, max }`. */
    data?: Record<string, unknown>;
}

/** A queued run with no other reason is "waiting for a worker" after this long. */
export const WORKER_WAIT_MS = 10_000;

const EPOCH = '1970-01-01T00:00:00.000Z';

export interface WaitingContext {
    store: FlowsStore;
    now: () => Date;
    /** Active runs per flow for the flows of a page (queue), and the limit of a flow. */
    active?: Map<string, number>;
    maxConcurrent?: (flowId: string) => number;
}

const actorsText = (actors: { users?: string[]; groups?: string[]; permission?: string } | undefined): string => {
    const parts: string[] = [];
    if (actors?.users?.length) parts.push(`users ${actors.users.join(', ')}`);
    if (actors?.groups?.length) parts.push(`groups ${actors.groups.join(', ')}`);
    if (actors?.permission) parts.push(`permission ${actors.permission}`);
    return parts.join('; ');
};

export const MAX_WAIT_DETAIL = 200;
const cutDetail = (text: string): string => (text.length > MAX_WAIT_DETAIL ? `${text.slice(0, MAX_WAIT_DETAIL - 1)}…` : text);

/** What the engine writes with a park (`WaitRef`, `WaitDetail`): the task, the event, the attempt and its error, the child's flow name, the step the debugger stands before. */
/** `data` is at most 2 KB: a long `match` or `actors` is replaced by `{ truncated: true }`; the rest stays, and `data` is never dropped whole. */
export const MAX_WAIT_DATA_BYTES = 2048;
export function capWaitData(data: Record<string, unknown>): Record<string, unknown> {
    const size = (d: unknown) => Buffer.byteLength(JSON.stringify(d));
    const out = { ...data };
    for (const key of ['match', 'actors']) {
        if (size(out) <= MAX_WAIT_DATA_BYTES) break;
        if (key in out) out[key] = { truncated: true };
    }
    return out;
}
const cutError = (text: string, max = MAX_WAIT_DETAIL): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function describeWait(kind: FlowWaitKind, input: { row?: { output?: unknown; error?: { message: string } | null }; attempt?: number; retries?: number; wakeAt: string; stepName: string }): { ref?: string; detail?: string; data?: Record<string, unknown> } {
    const note = (input.row?.output ?? undefined) as Record<string, unknown> | undefined;
    switch (kind) {
        case 'task':
            return typeof note?.taskId === 'string'
                ? { ref: note.taskId, detail: cutDetail(`${String(note.title ?? '')}: ${actorsText(note.actors as never)}`), data: capWaitData({ title: String(note.title ?? ''), actors: { users: (note.actors as { users?: string[] } | undefined)?.users ?? [], groups: (note.actors as { groups?: string[] } | undefined)?.groups ?? [], ...((note.actors as { permission?: string } | undefined)?.permission ? { permission: (note.actors as { permission: string }).permission } : {}) } }) }
                : {};
        case 'event':
            return typeof note?.event === 'string' ? { ref: note.event, detail: cutDetail(`${note.event}${note.match ? ` matching ${JSON.stringify(note.match)}` : ''}${note.filter ? ` where ${String(note.filter)}` : ''}`), data: capWaitData({ type: note.event, match: (note.match as Record<string, unknown> | undefined) ?? {} }) } : {};
        case 'timer':
            return { detail: input.wakeAt === NO_DEADLINE ? 'until it is signalled' : `until ${input.wakeAt}` };
        case 'retry':
            return {
                detail: cutDetail(`attempt ${input.attempt ?? '?'}${input.retries !== undefined ? ` of ${input.retries + 1}` : ''}: ${input.row?.error?.message ?? 'the step failed'}`),
                data: capWaitData({ attempt: input.attempt ?? 0, maxAttempts: (input.retries ?? 0) + 1, error: cutError(input.row?.error?.message ?? 'the step failed') }),
            };
        case 'subflow':
            return typeof note?.runId === 'string' ? { ref: note.runId, ...(typeof note.flow === 'string' ? { detail: cutDetail(note.flow), data: { flow: note.flow } } : {}) } : {};
        case 'debugger':
            return { detail: cutDetail(`paused before ${input.stepName}`), data: { step: input.stepName } };
        default:
            return {};
    }
}

/** The answer for one run. `queue` and `worker` are built here; the stored kinds come from the row. `withChild` adds the child's status to a `subflow` wait. */
export async function waitingFor(run: FlowRunListRow, ctx: WaitingContext, withChild = false): Promise<FlowWaitingFor | undefined> {
    if (run.status === 'queued') {
        const since = run.createdAt;
        const limit = ctx.maxConcurrent?.(run.flowId);
        const active = ctx.active?.get(run.flowId);
        if (limit !== undefined && active !== undefined && active >= limit) return { kind: 'queue', since, detail: `${active} of ${limit} runs of this flow are active`, data: { active, max: limit } };
        if (ctx.now().getTime() - Date.parse(since) > WORKER_WAIT_MS) return { kind: 'worker', since, detail: 'no worker picked it up' };
        return undefined;
    }
    if (run.status !== 'waiting' || !run.waitKind || !run.waitSince) return undefined;
    const wake = run.wakeAt && run.wakeAt !== NO_DEADLINE && run.wakeAt !== EPOCH ? run.wakeAt : undefined;
    const out: FlowWaitingFor = { kind: run.waitKind, ...(run.waitNodeId ? { nodeId: run.waitNodeId } : {}), since: run.waitSince, ...(wake ? { until: wake } : {}), ...(run.waitRef ? { ref: run.waitRef } : {}), ...(run.waitDetail ? { detail: run.waitDetail } : {}), ...(run.waitData ? { data: { ...run.waitData } } : {}) };
    if (withChild && run.waitKind === 'subflow' && run.waitRef) {
        const child = await ctx.store.getRun(run.waitRef);
        if (child) {
            out.detail = `${run.waitDetail ?? child.flowName} (${child.status})`;
            out.data = { ...(out.data ?? { flow: child.flowName }), status: child.status };
        }
    }
    return out;
}
