import { hasCliPermission } from '@qodalis/cli-server-abstractions';
import { ReportError } from './model';
import { ReportsPermissions as P, type ReportsCaller } from './records';
import { SYSTEM_CALLER, type ReportsService } from './service';

// The server's MCP tool shapes, repeated here so the plugin does not depend on @qodalis/cli-server-node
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
    call(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

const schema = (properties: Record<string, PropertySchema>, required: string[] = []): ReportsMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const json = (value: Record<string, unknown>, text?: string): ToolResult => ({ text: text ?? JSON.stringify(value, null, 2), structured: value, isError: false });

function callerOf(context: ToolContext): ReportsCaller {
    const auth = context.auth;
    if (!auth) return SYSTEM_CALLER;
    const can = (p: string) => hasCliPermission(auth.permissions, p);
    return { name: auth.userName, userId: auth.userId, signedIn: true, can, explorer: { userId: auth.userId, userName: auth.userName, hasPermission: can } };
}

/** Rows each dataset of `reports_run` returns. */
export const MCP_ROWS = 50;

/**
 * Reports tools, all read-only: `reports_list`, `reports_get` (`reports:read`), `reports_run` (summary and the first 50
 * rows of each dataset) and `reports_export` (a signed download link) (`reports:run`).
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
                    return { text: err instanceof ReportError || err instanceof Error ? err.message : String(err), isError: true };
                }
            };
        const paramsOf = (args: Record<string, unknown>): Record<string, unknown> => (args.params && typeof args.params === 'object' ? (args.params as Record<string, unknown>) : {});
        return [
            {
                name: 'reports_list',
                description: 'Lists reports: id, title, category, origin (code or ui). Filter by category or a text in the id, title or description',
                inputSchema: schema({ q: { type: 'string', description: 'Text to search' }, category: { type: 'string' }, page: { type: 'integer', default: 1 }, size: { type: 'integer', description: 'Reports per page (1-100)', default: 25 } }),
                requiredPermissions: [P.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const r = await s.listReports({ q: typeof args.q === 'string' ? args.q : undefined, category: typeof args.category === 'string' ? args.category : undefined, page: Number(args.page) || 1, size: Number(args.size) || 25 }, caller);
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
                name: 'reports_run',
                description: `Runs a report: the status, stats, texts and the first ${MCP_ROWS} rows of each dataset. params: an object of parameter values (a date range: a preset such as last-7-days or { from, to }); timeZone: IANA, default UTC`,
                inputSchema: schema({ id: { type: 'string', description: 'The report id' }, params: { type: 'object', description: 'Parameter values by key' }, timeZone: { type: 'string', description: 'IANA time zone, default UTC' } }, ['id']),
                requiredPermissions: [P.Run],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const run = await s.runReportById(String(args.id ?? ''), { params: paramsOf(args), timeZone: typeof args.timeZone === 'string' ? args.timeZone : 'UTC' }, caller);
                    const datasets = Object.fromEntries(Object.entries(run.datasets).map(([id, d]) => [id, { columns: d.columns.map((c) => c.key), rowCount: d.rowCount, truncated: d.truncated, rows: d.rows.slice(0, MCP_ROWS), ...(d.error ? { error: d.error } : {}) }]));
                    return json({ id: run.id, status: run.status, startedAt: run.startedAt, params: run.params, stats: run.stats, texts: run.texts, datasets });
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
                call: guarded(async (args, caller) => {
                    const id = String(args.id ?? '');
                    const format = String(args.format ?? '');
                    const file = await s.exportReport(id, { format, params: paramsOf(args), timeZone: typeof args.timeZone === 'string' ? args.timeZone : 'UTC', dataset: typeof args.dataset === 'string' ? args.dataset : undefined, block: typeof args.block === 'string' ? args.block : undefined }, caller);
                    const link = await s.createLink(id, file.run.id, { format }, caller);
                    return json({ name: file.name, size: file.bytes.length, url: link.url, expiresAt: link.expiresAt }, `${file.name}: ${link.url} (until ${link.expiresAt})`);
                }),
            },
        ];
    }
}
