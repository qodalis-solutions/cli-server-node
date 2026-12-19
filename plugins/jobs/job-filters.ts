import type { JobDto } from './cli-job-scheduler';
import { jobHasTags } from './cli-job-scheduler';
import { jobRunOutcome } from './cli-jobs-stats';

/** The filters of `/jobs/stats` and `/jobs/executions` the server applies (`runStatus` and `jobState` on the paged executions) (announced as `jobs.filters` in `/capabilities`). */
export const JOB_FILTERS = ['search', 'status', 'tag', 'group', 'runStatus', 'jobState'] as const;

/** The job states `status` filters by: the Console's status filter values (`all` matches every job). */
export const JOB_STATE_FILTERS = ['all', 'active', 'running', 'paused', 'stopped', 'failing'] as const;
export type JobStateFilter = (typeof JOB_STATE_FILTERS)[number];

export function isJobStateFilter(value: string | undefined): value is JobStateFilter {
    return value !== undefined && (JOB_STATE_FILTERS as readonly string[]).includes(value.toLowerCase());
}

/** Whether the job is in the state (`active` includes scheduled and running jobs, `failing` is a failed last run). */
export function matchesJobState(job: JobDto, state: JobStateFilter): boolean {
    switch (state) {
        case 'all':
            return true;
        case 'active':
            return job.status === 'active' || (job.status as string) === 'scheduled' || (job.status as string) === 'running';
        case 'running':
            return (job.status as string) === 'running' || !!job.currentExecutionId || (job.activeRuns ?? 0) > 0;
        case 'failing':
            return !!job.lastRunStatus && jobRunOutcome(job.lastRunStatus) === 'failed';
        default:
            return job.status === state;
    }
}

/** Case-insensitive substring of the job's id, name, description, group or a tag. */
export function jobMatchesSearch(job: JobDto, search: string): boolean {
    const needle = search.trim().toLowerCase();
    if (!needle) return true;
    return [job.id, job.name, job.description, job.group, ...(job.tags ?? [])].some((v) => !!v && v.toLowerCase().includes(needle));
}

export interface JobFilterParams {
    jobIds: string[];
    search?: string;
    state?: JobStateFilter;
    group?: string;
    tags: string[];
}

/**
 * The jobs matching every filter (AND, also with the named `jobIds`): undefined for no filter at all
 * (every job), an empty list when nothing matches.
 */
export function resolveFilteredJobIds(jobs: JobDto[], p: JobFilterParams): string[] | undefined {
    const filtered = !!p.search?.trim() || (p.state !== undefined && p.state !== 'all') || !!p.group || p.tags.length > 0;
    if (!filtered) return p.jobIds.length === 0 ? undefined : p.jobIds;
    const group = p.group?.toLowerCase();
    const named = p.jobIds.length > 0 ? new Set(p.jobIds) : undefined;
    return jobs
        .filter((j) => !named || named.has(j.id))
        .filter((j) => !group || (j.group !== undefined && j.group.toLowerCase() === group))
        .filter((j) => jobHasTags(j, p.tags))
        .filter((j) => !p.search || jobMatchesSearch(j, p.search))
        .filter((j) => !p.state || matchesJobState(j, p.state))
        .map((j) => j.id);
}
