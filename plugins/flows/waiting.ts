import { NO_DEADLINE } from './engine';
import type { FlowDefinition } from './model';
import type { FlowRunListRow, FlowRunRecord, FlowsStore, FlowWaitKind } from './store';

/** What a `queued` or `waiting` run waits for (contract 23.1). */
export interface FlowWaitingFor {
    kind: FlowWaitKind;
    nodeId?: string;
    since: string;
    until?: string;
    ref?: string;
    detail?: string;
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

/** The answer for one run. `record` (with its state) and `definition` fill in `ref` and `detail`; without them the answer has what the row says. */
export async function waitingFor(run: FlowRunListRow, ctx: WaitingContext, record?: FlowRunRecord, definition?: FlowDefinition | null): Promise<FlowWaitingFor | undefined> {
    if (run.status === 'queued') {
        const since = run.createdAt;
        const limit = ctx.maxConcurrent?.(run.flowId);
        const active = ctx.active?.get(run.flowId);
        if (limit !== undefined && active !== undefined && active >= limit) return { kind: 'queue', since, detail: `${active} of ${limit} runs of this flow are active` };
        if (ctx.now().getTime() - Date.parse(since) > WORKER_WAIT_MS) return { kind: 'worker', since, detail: 'no worker picked it up' };
        return undefined;
    }
    if (run.status !== 'waiting' || !run.waitKind || !run.waitSince) return undefined;
    const wake = run.wakeAt && run.wakeAt !== NO_DEADLINE && run.wakeAt !== EPOCH ? run.wakeAt : undefined;
    const out: FlowWaitingFor = { kind: run.waitKind, ...(run.waitNodeId ? { nodeId: run.waitNodeId } : {}), since: run.waitSince, ...(wake ? { until: wake } : {}) };
    if (run.waitKind === 'timer') out.detail = wake ? `until ${wake}` : 'until it is signalled';
    if (!record || !run.waitNodeId) return out;
    const tok = record.state.tokens[0];
    const node = definition?.nodes.find((n) => n.id === run.waitNodeId) as { title?: string } | undefined;
    const waiting = (await ctx.store.stepsWithStatus(run.id, ['waiting'])).find((s) => s.nodeId === run.waitNodeId);
    switch (run.waitKind) {
        case 'task': {
            const task = tok ? await ctx.store.getTaskByVisit(run.id, run.waitNodeId, tok.visit) : undefined;
            if (task) Object.assign(out, { ref: task.id, detail: `${task.title}: ${actorsText(task.actors)}` });
            break;
        }
        case 'event': {
            const note = waiting?.output as { event?: string; match?: unknown; filter?: string } | null | undefined;
            if (note?.event) Object.assign(out, { ref: note.event, detail: `${note.event}${note.match ? ` matching ${JSON.stringify(note.match)}` : ''}${note.filter ? ` where ${note.filter}` : ''}` });
            break;
        }
        case 'retry': {
            const retries = (definition?.nodes.find((n) => n.id === run.waitNodeId) as { policy?: { retries?: number } } | undefined)?.policy?.retries;
            out.detail = `attempt ${tok?.attempt ?? '?'}${retries !== undefined ? ` of ${retries + 1}` : ''}: ${waiting?.error?.message ?? 'the step failed'}`;
            break;
        }
        case 'subflow': {
            const childId = (waiting?.output as { runId?: string } | null | undefined)?.runId;
            const child = childId ? await ctx.store.getRun(childId) : undefined;
            if (childId) Object.assign(out, { ref: childId, detail: child ? `${child.flowName} (${child.status})` : 'the flow it started' });
            break;
        }
        case 'debugger':
            out.detail = `paused before ${node?.title ?? run.waitNodeId}`;
            break;
    }
    return out;
}
