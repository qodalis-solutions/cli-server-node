import type { CliAttentionItemInput, ICliAttentionProvider } from '@qodalis/cli-server-abstractions';
import { jobRunOutcome } from './cli-jobs-stats';
import type { CliJobScheduler } from './cli-job-scheduler';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Failed runs read at most (newest first). */
const MAX_RUNS = 5000;

/** The Console path of a job's page (the Jobs module's `/jobs/<id>`). */
export function jobConsolePath(jobId: string): string {
    return `/jobs/${encodeURIComponent(jobId)}`;
}

/**
 * "Needs attention": the jobs whose runs failed (failed or timed out) in the last 24 hours, one `warning` item per
 * job: count = failed runs, time = the newest failure, path = the job's Console page. The same rule as the Console's
 * Jobs module, whose item the Console drops when the server returns items with `source: "jobs"`.
 */
export function createJobsAttentionProvider(scheduler: Pick<CliJobScheduler, 'queryExecutions'>, now: () => number = Date.now): ICliAttentionProvider {
    return {
        name: 'jobs',
        getAsync: async (): Promise<CliAttentionItemInput[]> => {
            const until = now();
            const page = await scheduler.queryExecutions({
                statuses: ['failed', 'timed_out'],
                since: new Date(until - DAY_MS),
                limit: MAX_RUNS,
            });
            const jobs = new Map<string, { name: string; count: number; last: number; lastIso: string }>();
            for (const run of page.items) {
                if (jobRunOutcome(run.status) !== 'failed') continue;
                const started = Date.parse(run.startedAt);
                const job = jobs.get(run.jobId) ?? { name: run.jobName || run.jobId, count: 0, last: Number.NEGATIVE_INFINITY, lastIso: run.startedAt };
                job.count++;
                if (started > job.last) {
                    job.last = started;
                    job.lastIso = run.startedAt;
                    job.name = run.jobName || job.name;
                }
                jobs.set(run.jobId, job);
            }
            return [...jobs.entries()]
                .sort(([ai, a], [bi, b]) => b.count - a.count || (ai < bi ? -1 : ai > bi ? 1 : 0))
                .map(([jobId, job]) => ({
                    id: `job:${jobId}`,
                    level: 'warning' as const,
                    title: job.name,
                    detail: `${job.count} failed ${job.count === 1 ? 'run' : 'runs'} in the last 24 hours`,
                    count: job.count,
                    time: job.lastIso,
                    path: jobConsolePath(jobId),
                    source: 'jobs',
                }));
        },
    };
}
