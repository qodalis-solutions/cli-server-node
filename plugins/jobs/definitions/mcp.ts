import { diffBlock, type CliOutputBlock } from '@qodalis/server-abstractions';
import { jobsCallerFromAuth } from './controller';
import { JobDefinitionError } from './errors';
import { JobsPermissions, type JobDefinitionsService, type JobsCaller } from './service';

// The server's MCP tool shapes, repeated here so the plugin does not depend on @qodalis/server-node
type PropertySchema = { type: 'string' | 'integer' | 'boolean' | 'array' | 'object'; description?: string; default?: unknown; items?: { type: 'string' } };
type ToolResult = { text: string; structured?: Record<string, unknown>; isError: boolean };
type ToolContext = { auth?: { userId?: string; userName?: string; permissions?: string[] } };

export interface JobsMcpTool {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, PropertySchema>; required: string[]; additionalProperties: false };
    requiredPermissions: string[];
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    call(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
    /** A dry run that saves nothing, as output blocks (a refusal is a callout, never a throw) */
    preview?(args: Record<string, unknown>, context: ToolContext): Promise<{ blocks: CliOutputBlock[] }>;
}

const schema = (properties: Record<string, PropertySchema>, required: string[] = []): JobsMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const json = (value: unknown, text?: string): ToolResult => ({ text: text ?? JSON.stringify(value, null, 2), structured: (Array.isArray(value) ? { items: value } : value) as Record<string, unknown>, isError: false });

/**
 * The tools for jobs defined at runtime: `jobs_definitions_list`, `_get`, `_schema`, `_check_yaml` (`jobs:read`),
 * `_save` and `_delete` (`jobs:edit`) and `_test` (`jobs:manage`).
 */
export class JobDefinitionsMcpToolProvider {
    readonly name = 'jobs-definitions';

    constructor(private readonly service: JobDefinitionsService) {}

    getTools(): JobsMcpTool[] {
        const s = this.service;
        const guarded =
            (fn: (args: Record<string, unknown>, caller: JobsCaller) => Promise<ToolResult>) =>
            async (args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> => {
                try {
                    return await fn(args, jobsCallerFromAuth(context.auth));
                } catch (err) {
                    if (err instanceof JobDefinitionError) return { text: JSON.stringify(err.toBody()), structured: err.toBody(), isError: true };
                    return { text: err instanceof Error ? err.message : String(err), isError: true };
                }
            };
        const name = { type: 'string', description: 'The job name (or id def:<name>)' } as const;
        return [
            {
                name: 'jobs_definitions_list',
                description: 'Lists the jobs defined at runtime (name, title, kind, origin, enabled, revision), filtered by text',
                inputSchema: schema({ q: { type: 'string', description: 'Text in the name, title or description' }, page: { type: 'integer', default: 1 }, size: { type: 'integer', description: 'Rows per page (1-100)', default: 20 } }),
                requiredPermissions: [JobsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json(await s.list(caller, { q: args.q, page: args.page, size: args.size }))),
            },
            {
                name: 'jobs_definitions_get',
                description: 'One job defined at runtime with its definition and revision (yaml: true adds its YAML)',
                inputSchema: schema({ name, yaml: { type: 'boolean', description: 'Also answer the YAML text' } }, ['name']),
                requiredPermissions: [JobsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const view = await s.get(caller, String(args.name ?? ''));
                    return json(args.yaml === true ? { ...view, yaml: (await s.toYaml(caller, { ids: [view.name] })).yaml } : view);
                }),
            },
            {
                name: 'jobs_definitions_schema',
                description: 'The JSON Schema of a job written as YAML, and the kinds a job may run on this server (command, http, flow and the flows step types) with the settings of each. Read it before writing a job',
                inputSchema: schema({}),
                requiredPermissions: [JobsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (_args, caller) => json(s.schema(caller))),
            },
            {
                name: 'jobs_definitions_check_yaml',
                description: 'Reads YAML (or JSON) text as jobs and answers the jobs it gives and the problems with line and column; nothing is saved',
                inputSchema: schema({ yaml: { type: 'string', description: 'The job document(s)' } }, ['yaml']),
                requiredPermissions: [JobsPermissions.read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json(await s.yamlCheck(caller, { yaml: args.yaml }))),
            },
            {
                name: 'jobs_definitions_save',
                description: 'Creates a job, or replaces it when it exists (every save is a version): give `definition` (an object) or `yaml` (one job). Check the YAML first with jobs_definitions_check_yaml',
                inputSchema: schema({ definition: { type: 'object', description: 'The definition as JSON (camelCase keys)' }, yaml: { type: 'string', description: 'The definition as YAML, instead of definition' }, expectedRevision: { type: 'integer', description: 'The revision you read, to replace a job' } }),
                requiredPermissions: [JobsPermissions.edit],
                preview: async (args, context) => {
                    try {
                        const caller = jobsCallerFromAuth(context.auth);
                        // The same reading of the arguments as the call
                        let definition = args.definition;
                        if (definition === undefined && typeof args.yaml === 'string') {
                            const read = await s.yamlCheck(caller, { yaml: args.yaml });
                            if (read.errors.length > 0) throw new JobDefinitionError(400, 'invalid_yaml', 'the YAML has errors', undefined, { errors: read.errors });
                            if (read.jobs.length !== 1) throw JobDefinitionError.invalidField('yaml', 'yaml must hold exactly one job');
                            definition = read.jobs[0].definition;
                        }
                        const checked = await s.checkSave(caller, definition, typeof args.expectedRevision === 'number' ? args.expectedRevision : undefined);
                        const before = checked.current ? (await s.toYaml(caller, { ids: [checked.definition.name] })).yaml : '';
                        const after = (await s.toYaml(caller, { definition: checked.definition })).yaml;
                        const check: CliOutputBlock = checked.warnings.length
                            ? ({ type: 'callout', tone: 'warning', title: 'The job is valid, with warnings', value: checked.warnings.map((w) => `${w.field}: ${w.message} (${w.code})`).join('\n') } as CliOutputBlock)
                            : ({ type: 'callout', tone: 'success', value: `The job ${checked.definition.name} is valid` } as CliOutputBlock);
                        return { blocks: [check, diffBlock(before, after, 'yaml')] };
                    } catch (err) {
                        const errors = err instanceof JobDefinitionError ? ((err.toBody().errors ?? err.toBody().issues) as Array<{ line?: number; column?: number; message?: string; code?: string; field?: string }> | undefined) : undefined;
                        const detail = errors?.length ? `\n${errors.map((e) => `${e.line !== undefined ? `${e.line}:${e.column ?? 1} ` : e.field ? `${e.field}: ` : ''}${e.message ?? e.code ?? ''}`).join('\n')}` : '';
                        return { blocks: [{ type: 'callout', tone: 'danger', value: `${err instanceof Error ? err.message : String(err)}${detail}` } as CliOutputBlock] };
                    }
                },
                call: guarded(async (args, caller) => {
                    let definition = args.definition;
                    if (definition === undefined && typeof args.yaml === 'string') {
                        const read = await s.yamlCheck(caller, { yaml: args.yaml });
                        if (read.errors.length > 0) throw new JobDefinitionError(400, 'invalid_yaml', 'the YAML has errors', undefined, { errors: read.errors });
                        if (read.jobs.length !== 1) throw JobDefinitionError.invalidField('yaml', 'yaml must hold exactly one job');
                        definition = read.jobs[0].definition;
                    }
                    const wanted = (definition as { name?: unknown } | undefined)?.name;
                    const exists = typeof wanted === 'string' ? await s.get(caller, wanted).then(() => true, () => false) : false;
                    if (!exists) return json(await s.create(caller, { definition }));
                    const expected = typeof args.expectedRevision === 'number' ? args.expectedRevision : (await s.get(caller, String(wanted))).revision;
                    return json(await s.update(caller, String(wanted), { definition, expectedRevision: expected }));
                }),
            },
            {
                name: 'jobs_definitions_delete',
                description: 'Deletes a job defined at runtime (its run history stays)',
                inputSchema: schema({ name }, ['name']),
                requiredPermissions: [JobsPermissions.edit],
                annotations: { destructiveHint: true },
                call: guarded(async (args, caller) => {
                    await s.remove(caller, String(args.name ?? ''));
                    return json({ ok: true, name: args.name }, 'deleted');
                }),
            },
            {
                name: 'jobs_definitions_test',
                description: 'Runs a job now, outside its schedule and its history, as itself, and answers the finished run with its log (at most the job\'s timeout)',
                inputSchema: schema({ name, params: { type: 'object', description: "The values of the job's parameters (defaults fill the rest)" } }, ['name']),
                requiredPermissions: [JobsPermissions.manage],
                call: guarded(async (args, caller) => json(await s.test(caller, String(args.name ?? ''), { params: args.params }))),
            },
        ];
    }
}
