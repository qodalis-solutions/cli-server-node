import type { CliAttentionItemInput, ICliAttentionProvider } from '@qodalis/cli-server-abstractions';
import { jobRunOutcome } from './cli-jobs-stats';
import type { CliJobScheduler } from './cli-job-scheduler';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Runs read at most (newest first). */
const MAX_RUNS = 5000;
/** Jobs listed, the worst success rate first (as the Console's Jobs module). */
const MAX_JOBS = 5;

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
                since: new Date(until - DAY_MS),
                limit: MAX_RUNS,
            });
            const jobs = new Map<string, { name: string; count: number; succeeded: number; last: number; lastIso: string }>();
            for (const run of page.items) {
                const outcome = jobRunOutcome(run.status);
                if (outcome !== 'failed' && outcome !== 'succeeded') continue;
                const job = jobs.get(run.jobId) ?? { name: run.jobName || run.jobId, count: 0, succeeded: 0, last: Number.NEGATIVE_INFINITY, lastIso: run.startedAt };
                jobs.set(run.jobId, job);
                if (outcome === 'succeeded') {
                    job.succeeded++;
                    continue;
                }
                const started = Date.parse(run.startedAt);
                job.count++;
                if (started > job.last) {
                    job.last = started;
                    job.lastIso = run.startedAt;
                    job.name = run.jobName || job.name;
                }
            }
            const rate = (j: { count: number; succeeded: number }) => j.succeeded / (j.succeeded + j.count);
            return [...jobs.entries()]
                .filter(([, j]) => j.count > 0)
                .sort(([ai, a], [bi, b]) => rate(a) - rate(b) || (ai < bi ? -1 : ai > bi ? 1 : 0))
                .slice(0, MAX_JOBS)
                .map(([jobId, job]) => ({
                    id: `jobs:${jobId}`,
                    level: 'warning' as const,
                    title: job.name,
                    detail: `${job.count} failed ${job.count === 1 ? 'run' : 'runs'} in the last 24 hours`,
                    count: job.count,
                    // The store's text may be in any ISO 8601 form: served as the other servers write times
                    time: Number.isFinite(job.last) ? new Date(job.last).toISOString() : job.lastIso,
                    path: jobConsolePath(jobId),
                    source: 'jobs',
                }));
        },
    };
}
