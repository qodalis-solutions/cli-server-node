/**
 * Runs one case of flows-engine-vectors-2.json against this server: the real flows plugin (memory store, a clock the case
 * moves, tasks, subflows, event waits) and the answers the case expects, as a plain summary.
 */
import { createCliServer } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER } from '../../plugins/flows/index';
import { COMMANDS_EXECUTOR_SERVICE, type CliPluginCommandExecutor, type FlowStepType } from '@qodalis/cli-server-abstractions';

/** `30s`, `5m`, `2h`, `3d` in milliseconds. */
const ms = (text: string): number => {
    const m = /^(\d+(?:\.\d+)?)([smhd])$/.exec(text);
    if (!m) throw new Error(`not a duration: ${text}`);
    return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 's' | 'm' | 'h' | 'd'];
};

export interface VectorCase {
    name: string;
    definition: unknown;
    flowName?: string;
    clock: string;
    settings?: { maxRunSeconds?: number; maxRunDays?: number; maxRunSteps?: number };
    permissions?: string[];
    draft?: boolean;
    otherFlows?: Array<{ name: string; definition: unknown }>;
    actions?: unknown[];
    people?: Record<string, string[]>;
    /** Requests to `http://stub.test/<path>` are answered from this table by path: { status?, headers?, body? } (a body that is not text is sent as JSON). */
    http?: Record<string, { status?: number; headers?: Record<string, string>; body?: unknown }>;
    /** The secrets `{{ secrets.NAME }}` reads. */
    secrets?: Record<string, string>;
    trigger?: { input?: unknown };
    /** A debug run (contract 23.3): `pause`, `breakpoints` and `mocks` as the start takes them. A timeline step `{ debugger: 'step'|'continue'|'stop', breakpoints?, mocks? }` answers a pause. */
    debug?: { pause?: 'first' | 'each'; breakpoints?: string[]; mocks?: Record<string, { port: string; output?: unknown }> };
    timeline?: Array<Record<string, any>>;
    expect: Record<string, any>;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The step the vectors use for the signal primitive: it parks the run until a signal arrives (no deadline). */
const parkStep: FlowStepType = {
    type: 'demo.park',
    title: 'Park',
    group: 'demo',
    ports: ['out'],
    configSchema: { type: 'object', properties: {} },
    async execute() {
        return { wait: { signal: true, note: { parked: true } } };
    },
};

/** Like `demo.park`, but the signal arrives while the step still executes (before the run is parked): the step signals itself. */
let signalNow: ((ctx: { runId: string; nodeId: string; visit?: number }) => Promise<unknown>) | undefined;
const parkEarlyStep: FlowStepType = {
    type: 'demo.park_early',
    title: 'Park after an early signal',
    group: 'demo',
    ports: ['out'],
    configSchema: { type: 'object', properties: {} },
    async execute(ctx) {
        await signalNow?.(ctx as never);
        return { wait: { signal: true, note: { parked: true } } };
    },
};

export async function runVectorCase(c: VectorCase): Promise<Record<string, any>> {
    let skew = 0;
    const refusals: Array<{ nodeId: string; code: string; status?: string }> = [];
    const requests: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const base = Date.parse(c.clock);
    const now = () => new Date(base + skew);
    const cli = createCliServer({
        allowAnonymousAdmin: true,
        configure: (b) =>
            b.addProcessor({
                command: 'echo',
                description: 'echo',
                version: '1.0.0',
                acceptsValue: true,
                handleAsync: async (cmd: any) => String(cmd.value ?? ''),
            } as never),
    });
    const flows = new CliFlowsBuilder()
        .useMemory()
        .setConsoleDir(false)
        .setTaskSweep(0)
        .setSecrets(c.secrets ?? {})
        .setHttpClient(async (url, init) => {
            requests.push({ method: String(init.method ?? 'GET'), url, headers: { ...(init.headers as Record<string, string>) } });
            const path = new URL(url).pathname;
            const answer = c.http?.[path] ?? { status: 404, body: 'not found' };
            const status = answer.status ?? 200;
            const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? null);
            const headerValues = Object.fromEntries(Object.entries({ 'content-type': typeof answer.body === 'string' ? 'text/plain' : 'application/json', ...(answer.headers ?? {}) }).map(([k, v]) => [k.toLowerCase(), v]));
            return { ok: status < 400, status, headers: { get: (n: string) => headerValues[n.toLowerCase()] ?? null }, headerValues, text };
        })
        .setClock(now)
        .setSettings(() => ({ httpAllowedHosts: ['stub.test'], maxRunSeconds: 86_400, maxRunDays: 30, maxRunSteps: 10_000, ...(c.settings ?? {}) }))
        .setTaskDirectory(() => ({ groupsOf: async (id) => c.people?.[id] ?? [] }))
        .setExecutor(() => cli.builder.pluginServices.get<CliPluginCommandExecutor>(COMMANDS_EXECUTOR_SERVICE))
        .setEventCatalog(() => cli.builder.pluginServices.get<{ find(type: string): { permission?: string; publishable?: boolean } | undefined }>('events.catalog'))
        .addStep(parkStep)
        .addStep(parkEarlyStep)
        .build();
    cli.mountPlugin(flows);
    await flows.ready;
    const service = flows.service;
    signalNow = (ctx) => service.signal(ctx.runId, ctx.nodeId, ctx.visit ?? 1, { port: 'out', output: { early: true } });
    const flowName = c.flowName ?? 'subject';
    try {
        for (const a of c.actions ?? []) await flows.actions.create(SYSTEM_CALLER, { definition: a });
        for (const other of c.otherFlows ?? []) {
            const f = await service.create(SYSTEM_CALLER, { name: other.name, definition: other.definition as never });
            await service.publish(SYSTEM_CALLER, f.id, {});
        }
        const created = await service.create(SYSTEM_CALLER, { name: flowName, definition: c.definition as never });
        if (!c.draft) await service.publish(SYSTEM_CALLER, created.id, {});
        const perms = c.permissions;
        const caller = perms ? { ...SYSTEM_CALLER, userId: 'runner', userName: 'runner', permissions: perms, can: (p: string) => perms.includes(p) || p === 'flows:run' || p === 'flows:edit' } : SYSTEM_CALLER;
        const { runId } = await service.startRun(flowName, { input: c.trigger?.input ?? {}, ...(c.draft ? { version: 'draft' as const } : {}), ...(c.debug ? { debug: true, ...c.debug } : {}) }, caller as never);

        const idle = async () => {
            let stable = 0;
            let last = '';
            for (let i = 0; i < 600; i++) {
                await flows.tasks.sweep();
                const all = (await service.runs(SYSTEM_CALLER, { size: 100 })).items;
                const state = all.map((r) => `${r.id}:${r.status}`).sort().join(',');
                const busy = all.some((r) => r.status === 'queued' || r.status === 'running');
                stable = state === last && !busy ? stable + 1 : 0;
                last = state;
                if (stable >= 8) return;
                await wait(15);
            }
            throw new Error('the runs did not settle');
        };
        const nudge = () => (flows.service as unknown as { options: { onRunQueued?: () => void } }).options.onRunQueued?.();
        const pauses: string[] = [];
        const notePause = async () => {
            const w = (await service.run(SYSTEM_CALLER, runId)).waitingFor;
            if (w?.kind === 'debugger' && w.nodeId) pauses.push(w.nodeId);
        };
        await idle();
        if (c.debug) await notePause();
        const allTasks = async () => (await flows.tasks.list(SYSTEM_CALLER as never, { scope: 'all', flow: flowName, status: 'open,completed,cancelled,expired', size: 100 })).items.filter((t) => t.runId === runId);
        const taskOf = async (nodeId: string) => (await allTasks()).find((t) => t.nodeId === nodeId);
        for (const step of c.timeline ?? []) {
            if (step.advance !== undefined) {
                skew += ms(step.advance);
                nudge();
            } else if (step.event) {
                await cli.eventBus.publish(step.event.type, step.event.data ?? {});
            } else if (step.signal) {
                const row = (await service.steps(SYSTEM_CALLER, runId, { size: 100 })).items.filter((r) => r.nodeId === step.signal.nodeId && r.status === 'waiting').pop();
                await service.signal(runId, step.signal.nodeId, row?.visit ?? 1, step.signal.result);
            } else if (step.completeTask) {
                const t = (await taskOf(step.completeTask.nodeId))!;
                const by = step.completeTask.by ?? 'ann';
                try {
                    await flows.tasks.complete({ userId: by, userName: by, can: () => true, permissions: ['flows:tasks'] } as never, t.id, { outcome: step.completeTask.outcome, values: step.completeTask.values });
                } catch (err) {
                    // an answer the server refuses (a task past its due time): listed in `refusals`, the run goes on
                    refusals.push({ nodeId: step.completeTask.nodeId, code: (err as { code?: string }).code ?? 'error', ...((err as { details?: { status?: string } }).details?.status ? { status: (err as { details: { status: string } }).details.status } : {}) });
                }
            } else if (step.cancelTask) {
                const t = (await taskOf(step.cancelTask.nodeId))!;
                await flows.tasks.cancel(SYSTEM_CALLER as never, t.id);
            } else if (step.cancelRun) {
                await service.cancel(SYSTEM_CALLER, runId);
            } else if (step.debugger) {
                await service.debugAction(SYSTEM_CALLER, runId, { action: step.debugger, breakpoints: step.breakpoints, mocks: step.mocks });
            }
            if (!step.noSettle) await idle();
            if (c.debug) await notePause();
        }
        const run = await service.run(SYSTEM_CALLER, runId);
        const rows = (await service.steps(SYSTEM_CALLER, runId, { size: 100 })).items;
        const tasks = await allTasks();
        const all = (await service.runs(SYSTEM_CALLER, { size: 100 })).items;
        return {
            status: run.status,
            ...(run.error ? { error: { code: run.error.code, message: run.error.message, ...(run.error.nodeId ? { nodeId: run.error.nodeId } : {}) } } : {}),
            output: run.output ?? null,
            vars: run.state?.vars ?? {},
            steps: rows.map((r) => ({ nodeId: r.nodeId, status: r.status, attempt: r.attempt, ...(r.port ? { port: r.port } : {}), ...(r.status === 'timed_out' && r.error ? { error: { code: r.error.code } } : {}) })),
            ...(refusals.length ? { refusals } : {}),
            tasks: tasks.map((t) => ({ nodeId: t.nodeId, status: t.status, ...((t as any).outcome ? { outcome: (t as any).outcome } : {}) })),
            requests: requests.map((r) => ({ method: r.method, url: r.url, headers: Object.fromEntries(Object.entries(r.headers).filter(([k]) => k.toLowerCase() !== 'idempotency-key')) })),
            leaked: Object.values(c.secrets ?? {}).some((secret) => JSON.stringify({ rows, run: run.state, output: run.output }).includes(secret)),
            ...(c.debug
                ? {
                      pauses,
                      traces: rows.map((r) => ({
                          nodeId: r.nodeId,
                          evaluations: (r.trace?.evaluations ?? []).map((e) => ({ path: e.path, value: e.value })),
                          ...(r.trace?.decision ? { decision: r.trace.decision } : {}),
                          ...(r.trace?.mocked ? { mocked: true } : {}),
                          events: (r.trace?.events ?? []).map((e) => e.what),
                      })),
                  }
                : {}),
            runs: all.filter((r) => r.id !== runId).map((r) => ({ flow: r.flowName, status: r.status, output: r.output ?? null })).sort((a, b) => a.flow.localeCompare(b.flow)),
        };
    } finally {
        await flows.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
}
