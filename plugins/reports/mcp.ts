import { diffBlock, hasQdPermission, type CliOutputBlock } from '@qodalis/server-abstractions';
import { ReportError, type ReportRun } from './model';
import { ReportsPermissions as P, type ReportsCaller } from './records';
import { SYSTEM_CALLER, type ReportsService } from './service';

// The server's MCP tool shapes, repeated here so the plugin does not depend on @qodalis/server-node
type PropertySchema = { type: 'string' | 'integer' | 'boolean' | 'object'; description?: string; default?: unknown };
type ToolResult = { text: string; structured?: Record<string, unknown>; isError: boolean };
type ToolContext = { auth?: { userId?: string; userName?: string; permissions?: string[] } };

/** An MCP tool of the reports plugin (structurally the server's `McpTool`). */
export interface ReportsMcpTool {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, PropertySchema>; required: string[]; additionalProperties: false };
    requiredPermissions: string[];
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    /** The class of a call when the annotations do not say it (the MCP read-only mode keeps going by the annotations). */
    classify?(args: Record<string, unknown>): 'read' | 'change' | 'destructive';
    call(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
    /** A dry run that saves nothing, as output blocks (a refusal is a callout, never a throw) */
    preview?(args: Record<string, unknown>, context: ToolContext): Promise<{ blocks: CliOutputBlock[] }>;
}

const schema = (properties: Record<string, PropertySchema>, required: string[] = []): ReportsMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const json = (value: Record<string, unknown>, text?: string): ToolResult => ({ text: text ?? JSON.stringify(value, null, 2), structured: value, isError: false });

function callerOf(context: ToolContext): ReportsCaller {
    const auth = context.auth;
    if (!auth) return SYSTEM_CALLER;
    const can = (p: string) => hasQdPermission(auth.permissions, p);
    return { name: auth.userName, userId: auth.userId, signedIn: true, can, explorer: { userId: auth.userId, userName: auth.userName, hasPermission: can } };
}

/** A failed call: the message (with the path of a definition error, so the client can fix it) and, structured, the code and extra fields. */
function errorResult(err: unknown): ToolResult {
    if (err instanceof ReportError) {
        const path = typeof err.extra.path === 'string' && err.extra.path ? `${err.extra.path}: ` : '';
        return { text: `${path}${err.message}`, structured: err.toBody(), isError: true };
    }
    return { text: err instanceof Error ? err.message : String(err), isError: true };
}

const objectOf = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** A definition as the text the diff compares: pretty JSON without what the server stamps on every save */
const STAMPS = ['version', 'createdAt', 'updatedAt', 'updatedBy', 'origin', 'originSource', 'originTitle', 'originDetail'];
const definitionText = (def: unknown): string => JSON.stringify(Object.fromEntries(Object.entries(objectOf(def)).filter(([k]) => !STAMPS.includes(k))), null, 2);
const callout = (tone: 'danger' | 'success', value: string, title?: string): CliOutputBlock => ({ type: 'callout', tone, value, ...(title ? { title } : {}) }) as CliOutputBlock;

/** A run as the tools answer it: status, stats, texts and the first rows of each dataset. */
function runSummary(run: ReportRun): Record<string, unknown> {
    const datasets = Object.fromEntries(Object.entries(run.datasets).map(([id, d]) => [id, { columns: d.columns.map((c) => c.key), rowCount: d.rowCount, truncated: d.truncated, rows: d.rows.slice(0, MCP_ROWS), ...(d.error ? { error: d.error } : {}) }]));
    return { id: run.id, status: run.status, startedAt: run.startedAt, params: run.params, stats: run.stats, texts: run.texts, datasets };
}

/** Rows each dataset of `reports_run` returns. */
export const MCP_ROWS = 50;

/**
 * Reports tools. Read-only: `reports_list`, `reports_get` (`reports:read`), `reports_run` (summary and the first 50
 * rows of each dataset), `reports_export` (a signed download link, or `{ status: 'queued', runId }` for a format only a worker makes) (`reports:run`), `reports_run_status` (`reports:read`), and, to build reports,
 * `reports_providers`, `reports_sources`, `reports_schema` (`reports:write`, as the API). Left out of a read-only server
 * (they change data or run unsaved definitions): `reports_create`, `reports_update`, `reports_delete`, `reports_preview`
 * (`reports:write`; `reports_compile` only turns a builder model into a query and stays) and `reports_schedule_create|update|delete` (`reports:schedule`). A definition
 * error comes back with its path and message so the client can fix the definition.
 */
export class ReportsMcpToolProvider {
    readonly name = 'reports';

    constructor(private readonly service: ReportsService) {}

    getTools(): ReportsMcpTool[] {
        const s = this.service;
        const guarded =
            (fn: (args: Record<string, unknown>, caller: ReportsCaller) => Promise<ToolResult>) =>
            async (args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> => {
                try {
                    return await fn(args, callerOf(context));
                } catch (err) {
                    return errorResult(err);
                }
            };
        const previewed =
            (fn: (args: Record<string, unknown>, caller: ReportsCaller) => Promise<CliOutputBlock[]>) =>
            async (args: Record<string, unknown>, context: ToolContext): Promise<{ blocks: CliOutputBlock[] }> => {
                try {
                    return { blocks: await fn(args, callerOf(context)) };
                } catch (err) {
                    return { blocks: [callout('danger', errorResult(err).text)] };
                }
            };
        const paramsOf = (args: Record<string, unknown>): Record<string, unknown> => (args.params && typeof args.params === 'object' ? (args.params as Record<string, unknown>) : {});
        return [
            {
                name: 'reports_list',
                description: 'Lists reports: id, title, category, origin (code or ui). Filter by category or a text in the id, title or description',
                inputSchema: schema({ q: { type: 'string', description: 'Text to search' }, category: { type: 'string' }, origin: { type: 'string', description: 'code, ui or a definition source id' }, page: { type: 'integer', default: 1 }, size: { type: 'integer', description: 'Reports per page (1-100)', default: 25 } }),
                requiredPermissions: [P.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const r = await s.listReports({ q: typeof args.q === 'string' ? args.q : undefined, category: typeof args.category === 'string' ? args.category : undefined, origin: typeof args.origin === 'string' ? args.origin : undefined, page: Number(args.page) || 1, size: Number(args.size) || 25 }, caller);
                    return json({ ...r }, r.items.map((i) => `${i.id}: ${i.title}${i.category ? ` [${i.category}]` : ''}`).join('\n') || 'No reports');
                }),
            },
            {
                name: 'reports_get',
                description: 'One report definition: parameters, datasets and blocks',
                inputSchema: schema({ id: { type: 'string', description: 'The report id' } }, ['id']),
                requiredPermissions: [P.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json({ ...(await s.getReport(String(args.id ?? ''), caller)) })),
            },
            {
                name: 'reports_origins',
                description: 'The report definition sources (code, plugins, configuration, files, directory, package, url, custom): id, title, kind, mode, number of reports, when loaded, and the error of a failed load',
                inputSchema: schema({}),
                requiredPermissions: [P.Admin],
                annotations: { readOnlyHint: true },
                call: guarded(async (_args, caller) => {
                    const sources = s.listDefinitionSources(caller);
                    return json({ sources }, sources.map((o) => `${o.id} (${o.kind}, ${o.mode}): ${o.reports} report(s)${o.error ? ` - ERROR ${o.error}` : ''}`).join('\n'));
                }),
            },
            {
                name: 'reports_run',
                description: `Runs a report: the status, stats, texts and the first ${MCP_ROWS} rows of each dataset. params: an object of parameter values (a date range: a preset such as last-7-days or { from, to }); timeZone: IANA, default UTC`,
                inputSchema: schema({ id: { type: 'string', description: 'The report id' }, params: { type: 'object', description: 'Parameter values by key' }, timeZone: { type: 'string', description: 'IANA time zone, default UTC' } }, ['id']),
                requiredPermissions: [P.Run],
                annotations: { readOnlyHint: true },
                // A run is stored (and counted): a change, although a read-only MCP client may run reports
                classify: () => 'change',
                call: guarded(async (args, caller) => {
                    const run = await s.runReportById(String(args.id ?? ''), { params: paramsOf(args), timeZone: typeof args.timeZone === 'string' ? args.timeZone : 'UTC' }, caller);
                    return json(runSummary(run));
                }),
            },
            {
                name: 'reports_export',
                description: 'Runs a report, exports it (csv, json, html, svg, xlsx, pdf or png) and returns a signed download link that works without signing in',
                inputSchema: schema(
                    { id: { type: 'string', description: 'The report id' }, format: { type: 'string', description: 'csv, json, html, svg, xlsx, pdf or png' }, params: { type: 'object', description: 'Parameter values by key' }, timeZone: { type: 'string' }, dataset: { type: 'string', description: 'csv: one dataset' }, block: { type: 'string', description: 'svg, png: one chart block' } },
                    ['id', 'format'],
                ),
                requiredPermissions: [P.Run],
                annotations: { readOnlyHint: true },
                // Stores a run and issues a signed link that works without signing in
                classify: () => 'change',
                call: guarded(async (args, caller) => {
                    const id = String(args.id ?? '');
                    const format = String(args.format ?? '');
                    const result = await s.exportReportOrQueue(id, { format, params: paramsOf(args), timeZone: typeof args.timeZone === 'string' ? args.timeZone : 'UTC', dataset: typeof args.dataset === 'string' ? args.dataset : undefined, block: typeof args.block === 'string' ? args.block : undefined }, caller);
                    if ('queued' in result) return json({ status: 'queued', runId: result.queued.runId }, `Queued: a worker makes the ${format} file (run ${result.queued.runId}). Ask reports_run_status for it`);
                    const file = result.file;
                    const link = await s.createLink(id, file.run.id, { format }, caller);
                    return json({ name: file.name, size: file.bytes.length, url: link.url, expiresAt: link.expiresAt }, `${file.name}: ${link.url} (until ${link.expiresAt})`);
                }),
            },
            {
                name: 'reports_run_status',
                description: 'How a run handed to a worker is going (an export in a format only the worker makes): queued, running, done (with the signed download link) or failed (with the error)',
                inputSchema: schema({ runId: { type: 'string', description: 'The runId reports_export answered' } }, ['runId']),
                requiredPermissions: [P.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const view = await s.runStatus(String(args.runId ?? ''), caller);
                    return json({ ...view }, view.status === 'done' && view.file ? `${view.file.name}: ${view.file.url} (until ${view.file.expiresAt})` : `Run ${view.runId}: ${view.status}${view.error ? ` (${view.error.message})` : ''}`);
                }),
            },
            {
                name: 'reports_providers',
                description: 'The data providers a report dataset can read from (data-explorer, code, ...): id and title',
                inputSchema: schema({}),
                requiredPermissions: [P.Write],
                annotations: { readOnlyHint: true },
                call: guarded(async (_args, caller) => json({ providers: s.listProviders(caller) })),
            },
            {
                name: 'reports_sources',
                description: 'The sources you may use in datasets, with their provider, query language, dialect and capabilities (query, builder, schema, parameters). Filter by provider',
                inputSchema: schema({ provider: { type: 'string', description: 'A provider id; omitted: every provider' } }),
                requiredPermissions: [P.Write],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json({ sources: await s.sources(typeof args.provider === 'string' && args.provider ? args.provider : undefined, caller) })),
            },
            {
                name: 'reports_schema',
                description: 'The tables and columns of a source (for the visual builder model and for writing queries)',
                inputSchema: schema({ provider: { type: 'string' }, source: { type: 'string' } }, ['provider', 'source']),
                requiredPermissions: [P.Write],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => json({ ...(await s.sourceSchema(String(args.provider ?? ''), String(args.source ?? ''), caller)) })),
            },
            {
                name: 'reports_create',
                description: 'Creates a UI report from a full definition ({ id, title, parameters, datasets, blocks, ... }); the same validation as the API. A definition error answers the path and message. Read the guide topic reports and the columns of the data source (data tools) before you write the definition.',
                inputSchema: schema({ definition: { type: 'object', description: 'The report definition (id, title, description?, category?, requiredPermission?, parameters, datasets, blocks)' } }, ['definition']),
                requiredPermissions: [P.Write],
                preview: previewed(async (args, caller) => {
                    // The checks of the save (permission, definition, sources, free id); the datasets are not run
                    const def = await s.checkCreate(args.definition, caller);
                    return [callout('success', `The definition of "${def.id}" is valid: ${def.parameters.length} parameter(s), ${def.datasets.length} dataset(s), ${def.blocks.length} block(s)`), diffBlock('', definitionText(def), 'json')];
                }),
                call: guarded(async (args, caller) => json({ ...(await s.createReport(args.definition, caller)) })),
            },
            {
                name: 'reports_update',
                description: 'Replaces a UI report with a full definition. The definition carries the `version` you read with reports_get; a stale version fails (read it again and re-apply your change)',
                inputSchema: schema({ id: { type: 'string', description: 'The report id' }, definition: { type: 'object', description: 'The full definition, with its version' } }, ['id', 'definition']),
                requiredPermissions: [P.Write],
                preview: previewed(async (args, caller) => {
                    const { def, current } = await s.checkUpdate(String(args.id ?? ''), args.definition, caller);
                    return [callout('success', `The definition of "${def.id}" is valid: ${def.parameters.length} parameter(s), ${def.datasets.length} dataset(s), ${def.blocks.length} block(s)`), diffBlock(definitionText(current), definitionText(def), 'json')];
                }),
                call: guarded(async (args, caller) => json({ ...(await s.updateReport(String(args.id ?? ''), args.definition, caller)) })),
            },
            {
                name: 'reports_delete',
                description: 'Deletes a UI report with its runs and schedules (a code report cannot be deleted)',
                inputSchema: schema({ id: { type: 'string' } }, ['id']),
                requiredPermissions: [P.Write],
                annotations: { destructiveHint: true },
                call: guarded(async (args, caller) => {
                    await s.deleteReport(String(args.id ?? ''), caller);
                    return json({ deleted: String(args.id ?? '') });
                }),
            },
            {
                name: 'reports_preview',
                description: `Runs a definition without saving it (at most 200 rows per dataset): the status, stats, texts and the first ${MCP_ROWS} rows of each dataset. Use it to check a definition before reports_create`,
                inputSchema: schema({ definition: { type: 'object' }, params: { type: 'object', description: 'Parameter values by key' }, timeZone: { type: 'string', description: 'IANA time zone, default UTC' }, maxRows: { type: 'integer', description: 'Rows per dataset, up to 200' } }, ['definition']),
                requiredPermissions: [P.Write],
                // Runs an unsaved definition (hidden in the MCP read-only mode) but writes nothing
                classify: () => 'read',
                call: guarded(async (args, caller) => {
                    const run = await s.preview({ definition: args.definition, params: paramsOf(args), timeZone: typeof args.timeZone === 'string' ? args.timeZone : 'UTC', maxRows: Number(args.maxRows) || undefined }, caller);
                    return json(runSummary(run));
                }),
            },
            {
                name: 'reports_compile',
                description: 'Compiles a visual builder model to the query it runs ({ query, language, parameters })',
                inputSchema: schema({ provider: { type: 'string' }, source: { type: 'string' }, model: { type: 'object', description: 'The builder model: from, columns, where, orderBy, limit' } }, ['provider', 'source', 'model']),
                requiredPermissions: [P.Write],
                // Only turns the model into the query text: nothing runs, nothing is written, no address is contacted
                annotations: { readOnlyHint: true },
                classify: () => 'read',
                call: guarded(async (args, caller) => json({ ...(await s.compile({ provider: String(args.provider ?? ''), source: String(args.source ?? ''), model: args.model as never }, caller)) })),
            },
            {
                name: 'reports_schedule_create',
                description: 'Adds a schedule to a report: { name, cron (5 fields), timeZone?, params?, formats?, delivery? ({ kind: "messaging", channel: email|sms|push|chat, to: [...], attach? }), enabled? }',
                inputSchema: schema({ reportId: { type: 'string' }, schedule: { type: 'object' } }, ['reportId', 'schedule']),
                requiredPermissions: [P.Schedule],
                call: guarded(async (args, caller) => json({ ...(await s.createSchedule(String(args.reportId ?? ''), objectOf(args.schedule), caller)) })),
            },
            {
                name: 'reports_schedule_update',
                description: 'Changes a schedule: the fields given replace the current ones (name, cron, timeZone, params, formats, delivery, enabled)',
                inputSchema: schema({ reportId: { type: 'string' }, scheduleId: { type: 'string' }, schedule: { type: 'object' } }, ['reportId', 'scheduleId', 'schedule']),
                requiredPermissions: [P.Schedule],
                call: guarded(async (args, caller) => json({ ...(await s.updateSchedule(String(args.reportId ?? ''), String(args.scheduleId ?? ''), objectOf(args.schedule), caller)) })),
            },
            {
                name: 'reports_schedule_delete',
                description: 'Deletes a schedule of a report',
                inputSchema: schema({ reportId: { type: 'string' }, scheduleId: { type: 'string' } }, ['reportId', 'scheduleId']),
                requiredPermissions: [P.Schedule],
                annotations: { destructiveHint: true },
                call: guarded(async (args, caller) => {
                    await s.deleteSchedule(String(args.reportId ?? ''), String(args.scheduleId ?? ''), caller);
                    return json({ deleted: String(args.scheduleId ?? '') });
                }),
            },
        ];
    }
}
