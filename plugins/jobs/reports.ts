/**
 * The reports the jobs plugin ships ("Runs by outcome per day", "Failed runs by job"), added to the reports plugin when it
 * is installed. Structural types only: this package does not depend on `@qodalis/cli-server-plugin-reports`.
 */
import type { ICliJobScheduler } from './cli-job-scheduler';

/** The part of the reports plugin's `ICliReports` used here. */
export interface ShippedReports {
    add(definition: Record<string, unknown>): void;
    addDataSource(id: string, handler: (params: Record<string, any>) => Promise<{ columns: string[]; rows: unknown[][] }>): void;
}

const MAX_RUNS = 100_000;
const PAGE = 1000;

async function executionsIn(scheduler: Pick<ICliJobScheduler, 'queryExecutions'>, range: { from: string; to: string } | null, statuses?: string[]) {
    const out: Array<{ jobId: string; jobName: string; status: string; startedAt: string }> = [];
    for (let offset = 0; offset < MAX_RUNS; offset += PAGE) {
        const page = await scheduler.queryExecutions({ ...(range ? { since: new Date(range.from), until: new Date(range.to) } : {}), ...(statuses ? { statuses } : {}), limit: PAGE, offset });
        out.push(...page.items);
        if (page.items.length < PAGE || offset + PAGE >= page.total) break;
    }
    return out;
}

/** Adds the jobs reports and their data sources. */
export function registerJobsReports(reports: ShippedReports, scheduler: Pick<ICliJobScheduler, 'queryExecutions'>): void {
    reports.addDataSource('jobs.runs-by-outcome', async (params) => {
        const counts = new Map<string, number>();
        for (const e of await executionsIn(scheduler, params.range ?? null)) {
            const key = `${e.startedAt.slice(0, 10)}\u0000${e.status}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        const rows = [...counts].map(([k, n]) => [...k.split('\u0000'), n]).sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1])));
        return { columns: ['day', 'outcome', 'runs'], rows };
    });
    reports.addDataSource('jobs.failed-by-job', async (params) => {
        const byJob = new Map<string, { name: string; failures: number; last: string }>();
        for (const e of await executionsIn(scheduler, params.range ?? null, ['failed', 'timed_out'])) {
            const j = byJob.get(e.jobId) ?? { name: e.jobName, failures: 0, last: '' };
            j.failures++;
            if (e.startedAt > j.last) j.last = e.startedAt;
            byJob.set(e.jobId, j);
        }
        const rows = [...byJob].map(([id, j]) => [id, j.name, j.failures, j.last]).sort((a, b) => Number(b[2]) - Number(a[2]) || String(a[0]).localeCompare(String(b[0])));
        return { columns: ['jobId', 'job', 'failures', 'lastFailure'], rows };
    });
    const range = { key: 'range', label: 'Range', type: 'dateRange', default: 'last-30-days' };
    reports.add({
        id: 'jobs.runs-by-outcome',
        title: 'Runs by outcome per day',
        description: 'How many job runs ended each way, per day',
        category: 'Jobs',
        icon: '⏱️',
        requiredPermission: 'jobs:read',
        parameters: [range],
        datasets: [{ id: 'runs', source: { provider: 'code', source: 'jobs.runs-by-outcome' }, columns: [{ key: 'day', type: 'date', label: 'Day' }, { key: 'outcome', type: 'string', label: 'Outcome', format: 'badge' }, { key: 'runs', type: 'integer', label: 'Runs' }] }],
        blocks: [
            { id: 'total', type: 'stat', dataset: 'runs', value: 'runs', aggregate: 'sum', label: 'Runs', width: 4 },
            { id: 'by-day', type: 'chart', dataset: 'runs', title: 'Runs per day', width: 12, chart: { kind: 'bar', x: 'day', bucket: 'day', stacked: true, splitBy: 'outcome', series: [{ column: 'runs', aggregate: 'sum', label: 'Runs' }] } },
            { id: 'table', type: 'table', dataset: 'runs', sort: { column: 'day', desc: true } },
        ],
    });
    reports.add({
        id: 'jobs.failed-by-job',
        title: 'Failed runs by job',
        description: 'The jobs whose runs failed or timed out',
        category: 'Jobs',
        icon: '⏱️',
        requiredPermission: 'jobs:read',
        parameters: [range],
        datasets: [{ id: 'failures', source: { provider: 'code', source: 'jobs.failed-by-job' }, columns: [{ key: 'jobId', type: 'string', label: 'Job id' }, { key: 'job', type: 'string', label: 'Job' }, { key: 'failures', type: 'integer', label: 'Failed runs' }, { key: 'lastFailure', type: 'datetime', label: 'Last failure' }] }],
        blocks: [
            { id: 'total', type: 'stat', dataset: 'failures', value: 'failures', aggregate: 'sum', label: 'Failed runs', width: 4 },
            { id: 'by-job', type: 'chart', dataset: 'failures', title: 'Failures per job', chart: { kind: 'bar', x: 'job', horizontal: true, limit: 10, series: [{ column: 'failures', aggregate: 'sum', label: 'Failed runs' }] } },
            { id: 'table', type: 'table', dataset: 'failures', columns: ['job', 'failures', 'lastFailure'] },
        ],
    });
}
