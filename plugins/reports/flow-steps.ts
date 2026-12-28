import { FlowStepError, hasCliPermission, type FlowStepType } from '@qodalis/cli-server-abstractions';
import { ReportError } from './model';
import type { ReportsService } from './service';
import type { ReportsCaller } from './records';

/** The part of the reports service the step uses. */
export type ReportsFlowService = Pick<ReportsService, 'runReportById' | 'exportReport' | 'createLink'> & Partial<Pick<ReportsService, 'exportersList'>>;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The reports caller a flow step acts as: the flow's identity and permissions (`reports:run` is checked per report). */
function callerOf(ctx: { caller: { userId?: string; userName?: string; permissions?: string[] } }): ReportsCaller {
    const can = (p: string) => hasCliPermission(ctx.caller.permissions, p);
    return { name: ctx.caller.userName, userId: ctx.caller.userId, signedIn: true, can, explorer: { userId: ctx.caller.userId, userName: ctx.caller.userName, hasPermission: can } };
}

/**
 * The flow step `reports.generate`, shared with the flows plugin as the service `flows.steps:reports`: runs a report as the flow
 * and, with a `format`, makes the file and a download link. The run is stored like any run of the Console.
 */
export function createReportsFlowSteps(service: () => ReportsFlowService): FlowStepType[] {
    return [
        {
            type: 'reports.generate',
            title: 'Generate a report',
            group: 'Reports',
            icon: '📊',
            description: 'Runs a report with these parameters. With a format the step also makes the file and answers a download link (valid for 24 hours); a format only a worker can make fails the step with format_unavailable (it names the formats that work).',
            ports: ['out'],
            requiredPermissions: ['reports:run'],
            configSchema: {
                type: 'object',
                properties: {
                    report: { type: 'string', title: 'Report', description: 'The report id', format: 'report', choices: { provider: 'reports' } },
                    parameters: { type: 'object', title: 'Parameters', description: "The report's parameters (a date range as { from, to } or a preset); templates are rendered" },
                    format: { type: 'string', title: 'Format', description: 'csv, xlsx or pdf, as the server offers; leave empty for the run only', choices: { provider: 'reports.formats' } },
                    wait: { type: 'boolean', title: 'Wait', description: 'Wait for the run (reports run to completion in the step); false is the same here and is kept for later', default: true },
                },
                required: ['report'],
            },
            outputSchema: { type: 'object', properties: { runId: { type: 'string' }, status: { type: 'string' }, fileId: { type: 'string' }, url: { type: 'string' } } },
            async execute(ctx) {
                const id = String(ctx.config.report ?? '');
                const caller = callerOf(ctx);
                const params = isObject(ctx.config.parameters) ? ctx.config.parameters : {};
                const format = typeof ctx.config.format === 'string' && ctx.config.format ? ctx.config.format : undefined;
                try {
                    if (!format) {
                        const run = await service().runReportById(id, { params }, caller);
                        return { port: 'out', output: { runId: run.id, status: run.status } };
                    }
                    // A format only a worker can make (pdf, png without a browser here) is not waited for: the report plugin hands such
                    // an export to a worker and tells by an event, which a step cannot wait on without a hook into the flows plugin
                    const here = service().exportersList?.().map((e) => e.format);
                    if (here && !here.includes(format)) throw new FlowStepError('format_unavailable', `the format "${format}" is not available in a flow step; formats that work: ${here.join(', ')}`);
                    // The export is a stored run that keeps its rows and the file: the link is made from it
                    const file = await service().exportReport(id, { format, params }, caller);
                    const link = await service().createLink(id, file.run.id, { format }, caller);
                    return { port: 'out', output: { runId: file.run.id, status: file.run.status, fileId: file.name, url: link.url } };
                } catch (err) {
                    if (err instanceof ReportError) throw new FlowStepError(err.code === 'not_found' ? 'config_error' : err.code === 'forbidden' ? 'permission_denied' : 'step_error', err.message);
                    throw err;
                }
            },
        },
    ];
}
