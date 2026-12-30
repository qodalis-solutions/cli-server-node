import { diffBlock, type CliOutputBlock } from '@qodalis/server-abstractions';
import { callerFromAuth } from './controller';
import { flowYamlSchema } from './yaml/schema';
import type { FlowStepRegistry } from './steps/registry';
import { FlowsError } from './errors';
import type { FlowIssue } from './model';
import { FlowsPermissions, type FlowsCaller, type FlowsService } from './service';
import type { FlowActionsService } from './actions/service';
import type { FlowTasksService } from './tasks/service';
import { parseActionText } from './actions/parse';

// The server's MCP tool shapes, repeated here so the plugin does not depend on @qodalis/server-node
type PropertySchema = { type: 'string' | 'integer' | 'boolean' | 'array' | 'object'; description?: string; default?: unknown; items?: { type: 'string' }; enum?: string[] };
type ToolResult = { text: string; structured?: Record<string, unknown>; isError: boolean };
type ToolContext = { auth?: { userId?: string; userName?: string; permissions?: string[] } };

export interface FlowsMcpTool {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, PropertySchema>; required: string[]; additionalProperties: false };
    requiredPermissions: string[];
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    /** The class of a call when the annotations do not say it */
    classify?(args: Record<string, unknown>): 'read' | 'change' | 'destructive';
    call(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
    /** A dry run that saves nothing, as output blocks (a refusal is a callout, never a throw) */
    preview?(args: Record<string, unknown>, context: ToolContext): Promise<{ blocks: CliOutputBlock[] }>;
}

/** The longest `flows_run` waits for the run to finish (an MCP call should not hang). */
export const MCP_MAX_WAIT_MS = 60_000;

const schema = (properties: Record<string, PropertySchema>, required: string[] = []): FlowsMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const json = (value: unknown, text?: string): ToolResult => {
    const structured = (Array.isArray(value) ? { items: value } : value) as Record<string, unknown>;
    return { text: text ?? JSON.stringify(value, null, 2), structured, isError: false };
};
const paging = { page: { type: 'integer', description: 'Page, from 1', default: 1 }, size: { type: 'integer', description: 'Rows per page (1-100)', default: 20 } } as const;

const callout = (tone: 'danger' | 'warning' | 'success' | 'info', value: string, title?: string): CliOutputBlock => ({ type: 'callout', tone, value, ...(title ? { title } : {}) }) as CliOutputBlock;
const issueLine = (i: FlowIssue): string => `${i.nodeId ? `${i.nodeId}: ` : ''}${i.field ? `${i.field}: ` : ''}${i.message} (${i.code})`;
/** The check of a definition as one callout: its errors, else its warnings, else that it is valid */
function checkCallout(issues: FlowIssue[], subject: string): CliOutputBlock {
    const errors = issues.filter((i) => i.severity === 'error');
    const warnings = issues.filter((i) => i.severity !== 'error');
    if (errors.length) return callout('danger', errors.map(issueLine).join('\n'), `${subject} has ${errors.length} problem(s)`);
    if (warnings.length) return callout('warning', warnings.map(issueLine).join('\n'), `${subject} is valid, with warnings`);
    return callout('success', `${subject} is valid`);
}
/** The message of a failed service call as an error callout */
function failure(err: unknown): { blocks: CliOutputBlock[] } {
    if (err instanceof FlowsError) {
        const errors = (err.toBody() as { errors?: Array<{ line?: number; column?: number; code?: string; message?: string }> }).errors;
        const detail = errors?.length ? `\n${errors.map((e) => `${e.line ?? '?'}:${e.column ?? '?'} ${e.message ?? e.code ?? ''}`).join('\n')}` : '';
        return { blocks: [callout('danger', `${err.message}${detail}`)] };
    }
    return { blocks: [callout('danger', err instanceof Error ? err.message : String(err))] };
}

/**
 * The flows tools, with the permissions of the API: the reads need `flows:read`, `flows_save_draft` `flows:edit`,
 * `flows_publish` and `flows_set_enabled` `flows:publish`, `flows_run`, `flows_run_retry` and `flows_run_cancel` `flows:run`.
 * There is no delete tool.
 */
export class FlowsMcpToolProvider {
    readonly name = 'flows';

    constructor(
        private readonly service: FlowsService,
        private readonly registry?: FlowStepRegistry,
        private readonly actions?: FlowActionsService,
        private readonly tasks?: FlowTasksService,
    ) {}

    getTools(): FlowsMcpTool[] {
        const s = this.service;
        const guarded =
            (fn: (args: Record<string, unknown>, caller: FlowsCaller) => Promise<ToolResult>) =>
            async (args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> => {
                try {
                    return await fn(args, callerFromAuth(context.auth));
                } catch (err) {
                    if (err instanceof FlowsError) return { text: JSON.stringify(err.toBody()), structured: err.toBody(), isError: true };
                    return { text: err instanceof Error ? err.message : String(err), isError: true };
                }
            };
        const previewed =
            (fn: (args: Record<string, unknown>, caller: FlowsCaller) => Promise<CliOutputBlock[]>) =>
            async (args: Record<string, unknown>, context: ToolContext): Promise<{ blocks: CliOutputBlock[] }> => {
                try {
                    return { blocks: await fn(args, callerFromAuth(context.auth)) };
                } catch (err) {
                    return failure(err);
                }
            };
        /** A flow as the YAML the diffs compare: the same rendering on both sides, so only real changes show */
        const yamlOf = async (caller: FlowsCaller, flow: { name: string; title?: string; description?: string; enabled?: boolean; definition: unknown }) =>
            (await s.toYaml(caller, { name: flow.name, title: flow.title, description: flow.description, enabled: flow.enabled, definition: flow.definition })).yaml;
        const exists = async (caller: FlowsCaller, flowName: string) => s.get(caller, flowName).then((view) => view, (err) => (err instanceof FlowsError && err.code === 'not_found' ? undefined : Promise.reject(err)));
        // The same reading of the arguments as the call: the definition (from YAML or given), its title and description
        const readDraft = async (caller: FlowsCaller, args: Record<string, unknown>) => {
            const flowName = String(args.name ?? '');
            let title = args.title;
            let description = args.description;
            let definition = args.definition;
            if (args.yaml !== undefined) {
                if (definition !== undefined) throw FlowsError.invalidField('yaml', 'give either yaml or definition');
                const read = await s.yamlCheck(caller, { yaml: args.yaml, defaults: { name: flowName, title: typeof args.title === 'string' ? args.title : undefined } });
                if (read.errors.length > 0) throw FlowsError.invalidYaml(read.errors);
                if (read.flows.length !== 1) throw FlowsError.invalidField('yaml', 'the YAML must hold exactly one flow');
                const [flow] = read.flows;
                if (flow.name !== flowName) throw FlowsError.invalidField('yaml', `the YAML names the flow ${flow.name}, not ${flowName}`);
                definition = flow.definition;
                title = title ?? flow.title;
                description = description ?? flow.description;
            } else if (definition === undefined) throw FlowsError.invalidField('definition', 'give a definition or yaml');
            return { flowName, title: title as string | undefined, description: description as string | undefined, definition };
        };
        const name = { type: 'string', description: 'The flow name (or id)' } as const;
        const tools: FlowsMcpTool[] = [
            {
                name: 'flows_list',
                description: 'Lists the flows (name, title, enabled, published version, trigger, last run), filtered by text or enabled state',
                inputSchema: schema({ q: { type: 'string', description: 'Text in the name or title' }, enabled: { type: 'boolean' }, ...paging }),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json(await s.list(caller, { q: args.q, enabled: args.enabled, page: args.page, size: args.size }))),
            },
            {
                name: 'flows_get',
                description: 'One flow with its draft definition (nodes and edges), draft revision and the problems of the draft',
                inputSchema: schema({ name }, ['name']),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json(await s.get(caller, String(args.name ?? '')))),
            },
            {
                name: 'flows_steps',
                description: 'The step catalog: every step type with its config schema (JSON Schema), ports, group, availability and the permissions it needs. Read it before writing a flow',
                inputSchema: schema({}),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (_args, caller) => json(s.stepCatalog(caller))),
            },
            {
                name: 'flows_sources',
                description: 'The flow definition sources (code, files, directory, package, other plugins): id, title, kind, mode (code or seed), number of flows, when loaded and the error of a failed load',
                inputSchema: schema({}),
                requiredPermissions: [FlowsPermissions.admin],
                annotations: { readOnlyHint: true },
                call: guarded(async (_args, caller) => {
                    const sources = s.listSources(caller) as Array<{ id: string; kind: string; mode: string; flows: number; error?: string }>;
                    return json({ sources }, sources.map((o) => `${o.id} (${o.kind}, ${o.mode}): ${o.flows} flow(s)${o.error ? ` - ERROR ${o.error}` : ''}`).join('\n'));
                }),
            },
            {
                name: 'flows_schema',
                description: 'The JSON Schema (draft 2020-12) of a flow written as YAML, built from the step types available now: the keys of a document, the settings of every step type, the wiring (next, then, else, cases, default, on_error). Read it before writing YAML',
                inputSchema: schema({}),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (_args, caller) => {
                    if (!caller.can(FlowsPermissions.read)) throw FlowsError.forbidden(FlowsPermissions.read);
                    if (!this.registry) throw new FlowsError(503, 'unavailable', 'the step registry is not available');
                    return json(flowYamlSchema(this.registry) as Record<string, unknown>);
                }),
            },
            {
                name: 'flows_check_yaml',
                description: 'Checks a flow written as YAML (or JSON) and returns { flows, errors }: every error has line, column, code and message. Nothing is saved. Write the YAML, check it here until errors is empty, then save it with flows_save_draft or flows_import',
                inputSchema: schema({ yaml: { type: 'string', description: 'The flow as YAML' } }, ['yaml']),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json(await s.yamlCheck(caller, { yaml: args.yaml }))),
            },
            {
                name: 'flows_import',
                description: 'Imports the flows of a YAML text as drafts, all or none (a problem anywhere imports nothing and returns invalid_yaml with the errors). A flow with enabled: true is published and enabled. overwrite replaces the draft of an existing flow of the same name',
                inputSchema: schema({ yaml: { type: 'string', description: 'The flows as YAML, documents separated by ---' }, overwrite: { type: 'boolean', description: 'Replace the draft of a flow of the same name', default: false } }, ['yaml']),
                requiredPermissions: [FlowsPermissions.edit],
                // overwrite replaces a draft that is not kept elsewhere
                classify: (args) => (args.overwrite === true ? 'destructive' : 'change'),
                call: guarded(async (args, caller) => json(await s.importYaml(caller, { yaml: args.yaml, overwrite: args.overwrite }))),
            },
            {
                name: 'flows_export',
                description: 'A flow as YAML text, the form to read, change and save back with flows_save_draft or flows_import',
                inputSchema: schema({ name }, ['name']),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const { yaml } = await s.toYaml(caller, { ids: [String(args.name ?? '')] });
                    return json({ yaml }, yaml);
                }),
            },
            {
                name: 'flows_validate',
                description: 'Checks the draft of a flow, or a definition object given in `definition` (nothing is saved); returns { valid, issues } with code, field and message per problem',
                inputSchema: schema({ name, definition: { type: 'object', description: 'A definition to check instead of the saved draft' } }, ['name']),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json(await s.validate(caller, String(args.name ?? ''), { definition: args.definition }))),
            },
            {
                name: 'flows_save_draft',
                description:
                    'Creates a flow, or saves the draft of an existing one, from a definition object ({schema:1, nodes, edges}). Write the flow, validate it with flows_validate, save the draft, publish it with flows_publish, then run it with flows_run. For an existing flow pass expectedRevision (the draftRevision from flows_get)',
                inputSchema: schema(
                    {
                        name: { type: 'string', description: 'Lowercase letters, digits and dashes' },
                        title: { type: 'string' },
                        description: { type: 'string' },
                        definition: { type: 'object', description: 'The flow definition: schema, nodes (id, type, config), edges (id, from, to, port)' },
                        yaml: { type: 'string', description: 'The flow as YAML instead of definition (check it first with flows_check_yaml); its name and title are used when name and title are left out' },
                        expectedRevision: { type: 'integer', description: 'The draftRevision you loaded; required to change an existing flow' },
                    },
                    ['name'],
                ),
                requiredPermissions: [FlowsPermissions.edit],
                preview: previewed(async (args, caller) => {
                    if (!caller.can(FlowsPermissions.edit)) throw FlowsError.forbidden(FlowsPermissions.edit);
                    const next = await readDraft(caller, args);
                    const current = await exists(caller, next.flowName);
                    if (current) {
                        if (current.origin === 'code') throw FlowsError.codeFlow();
                        if (typeof args.expectedRevision !== 'number' || !Number.isInteger(args.expectedRevision) || args.expectedRevision < 1) throw FlowsError.invalidField('expectedRevision', 'expectedRevision must be the draftRevision you loaded');
                        if (args.expectedRevision !== current.draftRevision) throw FlowsError.conflict(current.draftRevision);
                    }
                    const title = next.title ?? current?.title ?? next.flowName;
                    const description = next.description ?? current?.description;
                    // The YAML of the new draft is read back, so its check is the one the YAML check gives (and renders like the current draft)
                    const written = await yamlOf(caller, { name: next.flowName, title, description, enabled: current?.enabled, definition: next.definition });
                    const check = await s.yamlCheck(caller, { yaml: written });
                    if (check.errors.length > 0) throw FlowsError.invalidYaml(check.errors);
                    const issues = (check.flows[0]?.issues ?? []) as FlowIssue[];
                    const before = current ? await yamlOf(caller, { name: current.name, title: current.title, description: current.description, enabled: current.enabled, definition: current.definition }) : '';
                    return [checkCallout(issues, 'The draft'), diffBlock(before, written, 'yaml')];
                }),
                call: guarded(async (args, caller) => {
                    const flowName = String(args.name ?? '');
                    let title = args.title;
                    let description = args.description;
                    let definition = args.definition;
                    if (args.yaml !== undefined) {
                        if (definition !== undefined) throw FlowsError.invalidField('yaml', 'give either yaml or definition');
                        const read = await s.yamlCheck(caller, { yaml: args.yaml, defaults: { name: flowName, title: typeof args.title === 'string' ? args.title : undefined } });
                        if (read.errors.length > 0) throw FlowsError.invalidYaml(read.errors);
                        if (read.flows.length !== 1) throw FlowsError.invalidField('yaml', 'the YAML must hold exactly one flow');
                        const [flow] = read.flows;
                        if (flow.name !== flowName) throw FlowsError.invalidField('yaml', `the YAML names the flow ${flow.name}, not ${flowName}`);
                        definition = flow.definition;
                        title = title ?? flow.title;
                        description = description ?? flow.description;
                    } else if (definition === undefined) throw FlowsError.invalidField('definition', 'give a definition or yaml');
                    let exists = true;
                    try {
                        await s.get(caller, flowName);
                    } catch (err) {
                        if (err instanceof FlowsError && err.code === 'not_found') exists = false;
                        else throw err;
                    }
                    if (!exists) return json(await s.create(caller, { name: flowName, title, description, definition }));
                    return json(await s.saveDraft(caller, flowName, { title, description, definition, expectedRevision: args.expectedRevision }));
                }),
            },
            {
                name: 'flows_publish',
                description: 'Publishes the draft as a new version (it must be valid; the publisher must hold every permission the definition lists); a published flow can be run and enabled',
                inputSchema: schema({ name, note: { type: 'string', description: 'A note kept with the version' } }, ['name']),
                requiredPermissions: [FlowsPermissions.publish],
                preview: previewed(async (args, caller) => {
                    if (!caller.can(FlowsPermissions.publish)) throw FlowsError.forbidden(FlowsPermissions.publish);
                    const flow = await s.get(caller, String(args.name ?? ''));
                    if (flow.origin === 'code') throw FlowsError.codeFlow();
                    const checked = await s.validate(caller, flow.name);
                    const lacking = (flow.definition.permissions ?? []).filter((p) => !caller.can(p));
                    const blocks: CliOutputBlock[] = [checkCallout(checked.issues, 'The draft')];
                    if (lacking.length) blocks.push(callout('danger', `The flow lists permissions you do not hold: ${lacking.join(', ')}`, 'Publishing is refused'));
                    const published = flow.publishedVersion === null || flow.publishedVersion === undefined ? undefined : await s.version(caller, flow.name, flow.publishedVersion);
                    const before = published ? await yamlOf(caller, { name: flow.name, title: flow.title, description: flow.description, enabled: flow.enabled, definition: published.definition }) : '';
                    const after = await yamlOf(caller, { name: flow.name, title: flow.title, description: flow.description, enabled: flow.enabled, definition: flow.definition });
                    if (published && before === after) blocks.push(callout('warning', 'The draft is the published version: there is nothing to publish.'));
                    blocks.push(diffBlock(before, after, 'yaml'));
                    return blocks;
                }),
                call: guarded(async (args, caller) => json(await s.publish(caller, String(args.name ?? ''), { note: args.note }))),
            },
            {
                name: 'flows_set_enabled',
                description: 'Enables or disables a published flow: while enabled its event and schedule triggers start runs',
                inputSchema: schema({ name, enabled: { type: 'boolean' } }, ['name', 'enabled']),
                requiredPermissions: [FlowsPermissions.publish],
                call: guarded(async (args, caller) => json(await s.setEnabled(caller, String(args.name ?? ''), args.enabled === true))),
            },
            {
                name: 'flows_run',
                description: 'Runs a flow by hand with an optional input object (the published version, or the draft with draft: true). With wait: true it waits up to 60 seconds and returns the run and its steps statuses; otherwise it returns the run id, to read with flows_run_get',
                inputSchema: schema({ name, input: { type: 'object', description: 'The input of the manual trigger' }, draft: { type: 'boolean', description: 'Run the draft instead of the published version', default: false }, wait: { type: 'boolean', description: 'Wait for the run to finish (at most 60 s)', default: false } }, ['name']),
                requiredPermissions: [FlowsPermissions.run],
                call: guarded(async (args, caller) => {
                    const started = await s.startRun(String(args.name ?? ''), { input: args.input, version: args.draft === true ? 'draft' : undefined }, caller);
                    if (args.wait !== true) return json(started, `Run ${started.runId} is queued`);
                    const run = await s.waitForRun(caller, started.runId, { timeoutMs: MCP_MAX_WAIT_MS });
                    const steps = await s.steps(caller, started.runId, { size: 100 });
                    const finished = ['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status);
                    const { definition: _definition, state: _state, ...summary } = run;
                    return json({ ...summary, finished, steps: steps.items.map((x) => ({ nodeId: x.nodeId, type: x.type, status: x.status, error: x.error })) }, `Run ${run.id}: ${run.status}${finished ? '' : ' (still running)'}`);
                }),
            },
            {
                name: 'flows_runs',
                description: 'Lists runs, newest first, filtered by flow name or status (queued, running, waiting, completed, failed, cancelled, timed_out)',
                inputSchema: schema({ flow: { type: 'string', description: 'A flow name' }, status: { type: 'string', description: 'One status or a comma separated list' }, waitingFor: { type: 'string', description: 'Only runs that wait for these kinds (task, event, timer, retry, subflow, debugger, queue, worker; comma separated)' }, waitingOver: { type: 'string', description: 'Only runs waiting for longer than this duration (30m, 1h, 2d)' }, debug: { type: 'boolean', description: 'Only debug runs (true) or only ordinary ones (false)' }, ...paging }),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json(await s.runs(caller, { flow: args.flow, status: args.status, waitingFor: args.waitingFor, waitingOver: args.waitingOver, debug: args.debug, page: args.page, size: args.size }))),
            },
            {
                name: 'flows_stats',
                description: 'The health of the flows over a range (1h, 24h or 7d): flows and enabled ones, runs now, runs in the range by status, durations, runs per bucket, the busiest flows and the failing ones',
                inputSchema: schema({ range: { type: 'string', description: 'The range: 1h, 24h (default) or 7d' } }),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json(await s.stats(caller, { range: args.range }))),
            },
            {
                name: 'flows_run_get',
                description: 'One run (status, input, output, error, state) with its first 100 steps (status, attempt, port, error per step)',
                inputSchema: schema({ id: { type: 'string', description: 'The run id' } }, ['id']),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const id = String(args.id ?? '');
                    const run = await s.run(caller, id);
                    const steps = await s.steps(caller, id, { size: 100 });
                    return json({ ...run, steps: steps.items, stepsTotal: steps.total });
                }),
            },
            {
                name: 'flows_run_explain',
                description: 'Why a run failed or where it is stuck: its status, what it waits for (waitingFor: a task, an event, a timer, a retry, a child run, the debugger, a full queue or a missing worker), the failing step with its error and rendered input, and for a debug run the trace of every step (evaluations, variables, decision, events)',
                inputSchema: schema({ id: { type: 'string', description: 'The run id' } }, ['id']),
                requiredPermissions: [FlowsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json(await s.explainRun(caller, String(args.id ?? '')))),
            },
            {
                name: 'flows_run_retry',
                description: 'Retries a failed or timed out run from the step that failed',
                inputSchema: schema({ id: { type: 'string', description: 'The run id' } }, ['id']),
                requiredPermissions: [FlowsPermissions.run],
                call: guarded(async (args, caller) => json(await s.retry(caller, String(args.id ?? '')))),
            },
            {
                name: 'flows_run_cancel',
                description: 'Cancels a run that has not finished; a running step gets the abort signal',
                inputSchema: schema({ id: { type: 'string', description: 'The run id' } }, ['id']),
                requiredPermissions: [FlowsPermissions.run],
                call: guarded(async (args, caller) => json(await s.cancel(caller, String(args.id ?? '')))),
            },
        ];
        const a = this.actions;
        if (a) {
            const actionName = { type: 'string', description: 'The action name (or id)' } as const;
            tools.push(
                {
                    name: 'flows_actions_list',
                    description: 'Lists the custom actions (step types custom.<name> defined without code): name, title, group, origin (ui or code) and revision',
                    inputSchema: schema({ q: { type: 'string', description: 'Text in the name or title' }, ...paging }),
                    requiredPermissions: [FlowsPermissions.read],
                    annotations: { readOnlyHint: true },
                    call: guarded(async (args, caller) => json(await a.list(caller, { q: args.q, page: args.page, size: args.size }))),
                },
                {
                    name: 'flows_action_get',
                    description: 'One custom action with its definition (inputs, run, output)',
                    inputSchema: schema({ name: actionName }, ['name']),
                    requiredPermissions: [FlowsPermissions.read],
                    annotations: { readOnlyHint: true },
                    call: guarded(async (args, caller) => json(await a.get(caller, String(args.name ?? '')))),
                },
                {
                    name: 'flows_action_save',
                    description: 'Creates a custom action, or replaces it when it exists (the name cannot change). The definition is an object { name, title, inputs, permissions, run, output } (permissions: what the action may do, default none; the saver must hold each) or YAML/JSON text in `yaml`; nothing is saved when it has problems',
                    inputSchema: schema({ definition: { type: 'object', description: 'The action definition' }, yaml: { type: 'string', description: 'The action as YAML or JSON text (instead of definition)' } }),
                    requiredPermissions: [FlowsPermissions.edit],
                    preview: previewed(async (args, caller) => {
                        if (!caller.can(FlowsPermissions.edit)) throw FlowsError.forbidden(FlowsPermissions.edit);
                        const definition = (typeof args.yaml === 'string' ? parseActionText(args.yaml) : args.definition) as { name?: string } | undefined;
                        const name = String(definition?.name ?? '');
                        let current: { definition: unknown; origin?: string } | undefined;
                        try {
                            current = await a.get(caller, name);
                        } catch (err) {
                            if (!(err instanceof FlowsError && err.code === 'not_found')) throw err;
                        }
                        if (current?.origin === 'code') throw FlowsError.codeAction();
                        // The same check as the save: the issues of the definition (the save refuses one with errors)
                        const { issues } = await a.validate(caller, { definition });
                        const render = (value: unknown) => JSON.stringify(value ?? null, null, 2);
                        return [checkCallout(issues, 'The action'), diffBlock(current ? render(current.definition) : '', render(definition), 'json')];
                    }),
                    call: guarded(async (args, caller) => {
                        const definition = (typeof args.yaml === 'string' ? parseActionText(args.yaml) : args.definition) as { name?: string } | undefined;
                        const name = String(definition?.name ?? '');
                        let current: { revision: number } | undefined;
                        try {
                            current = await a.get(caller, name);
                        } catch (err) {
                            if (!(err instanceof FlowsError && err.code === 'not_found')) throw err;
                        }
                        return json(current ? await a.update(caller, name, { definition, expectedRevision: current.revision }) : await a.create(caller, { definition }));
                    }),
                },
                {
                    name: 'flows_action_delete',
                    description: 'Deletes a custom action; 409 in_use (with the flows) unless force is true, then flows that use it fail their step',
                    inputSchema: schema({ name: actionName, force: { type: 'boolean', default: false } }, ['name']),
                    requiredPermissions: [FlowsPermissions.edit],
                    annotations: { destructiveHint: true },
                    call: guarded(async (args, caller) => {
                        await a.remove(caller, String(args.name ?? ''), { force: args.force === true });
                        return json({ deleted: String(args.name ?? '') });
                    }),
                },
                {
                    name: 'flows_action_test',
                    description: 'Runs a custom action once as the caller with the given input (not stored); needs flows:run and the permissions of the action kind (http:request for http, flows:run for flow)',
                    inputSchema: schema({ name: actionName, input: { type: 'object', description: 'The values of the inputs' } }, ['name']),
                    requiredPermissions: [FlowsPermissions.run],
                    call: guarded(async (args, caller) => json(await a.test(caller, String(args.name ?? ''), { input: args.input }))),
                },
            );
        }
        const k = this.tasks;
        if (k) {
            tools.push(
                {
                    name: 'flows_tasks',
                    description: 'Your open tasks in flows (those for you and those you claimed); status filters, scope all (flows:admin) lists every task',
                    inputSchema: schema({ status: { type: 'string', description: 'open (default), completed, cancelled, expired; a comma separated list' }, flow: { type: 'string', description: 'A flow name' }, scope: { type: 'string', description: '"all" for every task (flows:admin)' }, ...paging }),
                    requiredPermissions: ['flows:tasks'],
                    annotations: { readOnlyHint: true },
                    call: guarded(async (args, caller) => json(await k.list(caller, { status: args.status, flow: args.flow, scope: args.scope, page: args.page, size: args.size }))),
                },
                {
                    name: 'flows_task_get',
                    description: 'One task: description, form (parameters), outcomes, actors and state',
                    inputSchema: schema({ id: { type: 'string', description: 'The task id' } }, ['id']),
                    requiredPermissions: ['flows:tasks'],
                    annotations: { readOnlyHint: true },
                    call: guarded(async (args, caller) => json(await k.get(caller, String(args.id ?? '')))),
                },
                {
                    name: 'flows_task_complete',
                    description: 'Completes a task you may act on with one of its outcomes; the flow continues by that outcome. values are checked against its form',
                    inputSchema: schema({ id: { type: 'string', description: 'The task id' }, outcome: { type: 'string', description: 'One of the outcomes of the task' }, values: { type: 'object', description: 'The form values' }, comment: { type: 'string' } }, ['id', 'outcome']),
                    requiredPermissions: ['flows:tasks'],
                    call: guarded(async (args, caller) => json(await k.complete(caller, String(args.id ?? ''), { outcome: args.outcome, values: args.values, comment: args.comment }))),
                },
            );
        }
        return tools;
    }
}
