import {
    CliActionError,
    FlowStepError,
    hasCliPermission,
    missingPermissions,
    runCommandAction,
    runHttpAction,
    type CliPluginCommandExecutor,
    type FlowStepContext,
    type FlowStepResult,
    type FlowStepType,
    type GuardedFetchFn,
} from '@qodalis/cli-server-abstractions';
import { evaluate, renderConfig } from '../expression';
import type { ActionDefinition } from './model';
import { ACTION_PREFIX, DEFAULT_ACTION_GROUP, configSchemaOf, requiredPermissionsOf } from './model';

/** The flows the `flow` kind starts and follows (the flows service). */
export interface ActionFlowsPort {
    /** `templatedName`: the name came from a template; `manual`: check the caller as a person starting it (a test of the action). */
    start(flow: string, input: unknown, caller: { userId?: string; userName?: string; permissions?: string[] }, options?: { templatedName?: boolean; manual?: boolean }): Promise<{ runId: string }>;
    wait(runId: string, signal: AbortSignal): Promise<{ status: string; output?: unknown; error?: { code?: string; message?: string } | null }>;
    cancel(runId: string): Promise<void>;
}

export interface ActionStepDeps {
    executor: () => CliPluginCommandExecutor | undefined;
    http: { fetch?: GuardedFetchFn; allowedHosts: () => string[] };
    flows: () => ActionFlowsPort | undefined;
}

const MAX_MESSAGE = 2000;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * What the action holds while it runs: a permission only when the flow or job that uses it and the action's own list both hold it
 * (each entry of either list that the other list grants; an action with no list holds nothing).
 */
export function effectivePermissions(using: readonly string[] | undefined, own: readonly string[] | undefined): string[] {
    const a = [...(using ?? [])];
    const b = [...(own ?? [])];
    return [...new Set([...a.filter((p) => hasCliPermission(b, p)), ...b.filter((p) => hasCliPermission(a, p))])];
}

/** The run id of a test of an action (`POST /actions/{id}/test`) starts with this: there is no flow run. */
export const ACTION_TEST_RUN_PREFIX = 'test:';

/** The commands of a run are command lines: split into words before a value goes in (contract section 22.3). */
const COMMAND_RUN_SCHEMA = { properties: { commands: { items: { format: 'command' } } } };

/** The inputs a run sees: the rendered settings with the defaults of the definition filled in. */
function inputOf(def: ActionDefinition, config: Record<string, unknown>): Record<string, unknown> {
    const input: Record<string, unknown> = {};
    for (const i of def.inputs ?? []) {
        const given = config[i.name];
        input[i.name] = given === undefined || given === null || given === '' ? i.default ?? null : given;
    }
    return input;
}

/** The step type `custom.<name>` of a definition: its settings are the inputs, its `execute` renders `run` and calls the shared actions. */
export function createActionStep(def: ActionDefinition, deps: ActionStepDeps): FlowStepType {
    const type = `${ACTION_PREFIX}${def.name}`;
    return {
        type,
        title: def.title || def.name,
        group: def.group || DEFAULT_ACTION_GROUP,
        icon: def.icon || '🧩',
        ...(def.description ? { description: def.description } : {}),
        ports: ['out'],
        configSchema: configSchemaOf(def),
        requiredPermissions: requiredPermissionsOf(def),
        actionPermissions: [...(def.permissions ?? [])],
        async execute(ctx: FlowStepContext): Promise<FlowStepResult> {
            const input = inputOf(def, ctx.config);
            const context = { input, secrets: ctx.secrets ?? {}, run: ctx.context.run, flow: ctx.flow };
            let run: Record<string, unknown>;
            try {
                run = renderConfig(def.run, COMMAND_RUN_SCHEMA, context, { now: () => ctx.now() }) as Record<string, unknown>;
            } catch (err) {
                throw new FlowStepError('config_error', `the action ${def.name}: ${err instanceof Error ? err.message : String(err)}`);
            }
            const caller = { ...ctx.caller, permissions: effectivePermissions(ctx.caller.permissions, def.permissions) };
            const result = await execute(def, run, { ...ctx, caller }, deps);
            let output: unknown = result;
            if (def.output && typeof def.output === 'object') {
                try {
                    output = renderConfig(def.output, undefined, { input, result }, { now: () => ctx.now() });
                } catch (err) {
                    throw new FlowStepError('step_error', `the action ${def.name}: output: ${err instanceof Error ? err.message : String(err)}`);
                }
            } else if (typeof def.output === 'string' && def.output.trim()) {
                try {
                    output = evaluate(def.output, { input, result }, { now: () => ctx.now() });
                } catch (err) {
                    throw new FlowStepError('step_error', `the action ${def.name}: output: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            return { port: 'out', output };
        },
    };
}

async function execute(def: ActionDefinition, run: Record<string, unknown>, ctx: FlowStepContext, deps: ActionStepDeps): Promise<unknown> {
    switch (def.run.type) {
        case 'command': {
            const executor = deps.executor();
            if (!executor) throw new FlowStepError('step_unavailable', 'the server has no command executor (commands.executor)');
            const commands = (Array.isArray(run.commands) ? run.commands : []).map((c) => String(c));
            for (const command of commands) {
                const missing = missingPermissions(executor.requiredPermissions(command), ctx.caller.permissions);
                if (missing.length) throw new FlowStepError('permission_denied', `the flow does not grant ${missing.join(', ')}, which the command needs`);
            }
            const result = await runCommandAction({ executor }, { commands, continueOnError: run.continueOnError === true }, ctx.caller, ctx.signal);
            const output = { exitCode: result.exitCode, outputs: result.outputs, text: result.text };
            if (result.exitCode !== 0) throw new FlowStepError('command_failed', result.text.slice(0, MAX_MESSAGE) || `the command exited with ${result.exitCode}`, output);
            return output;
        }
        case 'http': {
            if (!hasCliPermission(ctx.caller.permissions, 'http:request')) throw new FlowStepError('permission_denied', 'the flow and the action together do not grant http:request');
            const headers: Record<string, string> = {};
            if (isObject(run.headers)) for (const [name, value] of Object.entries(run.headers)) if (value !== null && value !== undefined) headers[name] = typeof value === 'string' ? value : JSON.stringify(value);
            try {
                return await runHttpAction(
                    { fetch: deps.http.fetch },
                    {
                        method: typeof run.method === 'string' && run.method ? run.method.toUpperCase() : 'GET',
                        url: String(run.url ?? ''),
                        headers,
                        body: run.body,
                        expectStatus: Array.isArray(run.expectStatus) ? (run.expectStatus as Array<string | number>) : undefined,
                        allowedHosts: deps.http.allowedHosts(),
                        idempotencyKey: ctx.idempotencyKey,
                        timeoutMs: ctx.timeoutMs,
                    },
                    ctx.signal,
                );
            } catch (err) {
                if (err instanceof CliActionError) throw new FlowStepError(err.code, err.message, err.output);
                throw err;
            }
        }
        case 'flow': {
            const flows = deps.flows();
            if (!flows) throw new FlowStepError('step_unavailable', 'the flows service is not available');
            if (!hasCliPermission(ctx.caller.permissions, 'flows:run')) throw new FlowStepError('permission_denied', 'the flow does not grant flows:run');
            const name = String(run.flow ?? '');
            let started: { runId: string };
            try {
                const templatedName = typeof def.run.flow === 'string' && def.run.flow.includes('{{');
                started = await flows.start(name, isObject(run.input) ? run.input : {}, ctx.caller, { templatedName, manual: ctx.runId.startsWith(ACTION_TEST_RUN_PREFIX) });
            } catch (err) {
                const code = err instanceof Error && (err as { code?: unknown }).code;
                throw new FlowStepError(code === 'permission_denied' || code === 'not_runner' || code === 'forbidden' ? code : 'step_error', err instanceof Error ? err.message : String(err));
            }
            if (run.wait === false) return { runId: started.runId, status: 'started' };
            const onAbort = () => void flows.cancel(started.runId).catch(() => undefined);
            ctx.signal.addEventListener('abort', onAbort, { once: true });
            try {
                const done = await flows.wait(started.runId, ctx.signal);
                const output = { runId: started.runId, status: done.status, output: done.output ?? null };
                if (done.status !== 'completed') throw new FlowStepError('step_error', `the flow ${name} ${done.status}${done.error?.message ? `: ${done.error.message}` : ''}`, output);
                return output;
            } finally {
                ctx.signal.removeEventListener('abort', onAbort);
            }
        }
    }
}
