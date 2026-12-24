import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the jobs plugin publishes (its event catalog entries). */
export const JOBS_EVENTS: CliEventDeclaration[] = [
    { type: 'job:started', description: 'A job run started', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup', executionId: 'e1' } },
    { type: 'job:completed', description: 'A job run completed', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup', executionId: 'e1', duration: 1520 } },
    { type: 'job:failed', description: 'A job run failed', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup', executionId: 'e1', error: 'boom' } },
    { type: 'job:cancelled', description: 'A job run was cancelled', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup', executionId: 'e1' } },
    { type: 'job:timed_out', description: 'A job run exceeded its time limit', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup', executionId: 'e1' } },
    { type: 'job:retrying', description: 'A failed job run will be retried', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup', executionId: 'e1', attempt: 1, maxRetries: 3, delayMs: 1000 } },
    { type: 'job:paused', description: 'A job was paused', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup', status: 'paused' } },
    { type: 'job:resumed', description: 'A job was resumed', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup', status: 'active' } },
    { type: 'job:stopped', description: 'A job was stopped', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup', status: 'stopped' } },
    { type: 'job:triggered', description: 'A job was started by hand (API or MCP)', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup' } },
    { type: 'job:updated', description: "A job's settings were changed", group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup' } },
    { type: 'job:runs-deleted', description: 'One run or several runs of a job were deleted', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'cleanup', count: 4 } },
];

/** The events of jobs defined at runtime (added to the catalog with the others). */
export const JOB_DEFINITION_EVENTS: CliEventDeclaration[] = [
    { type: 'job:created', description: 'A job was defined at runtime (the Console, API, terminal or an import)', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'def:prune-flow-runs', name: 'prune-flow-runs', kind: 'command' } },
    { type: 'job:deleted', description: 'A job defined at runtime was deleted', group: 'Jobs', permission: 'jobs:read', sample: { jobId: 'def:prune-flow-runs', name: 'prune-flow-runs' } },
    { type: 'job:source-error', description: 'A job definition source (job files) failed to load', group: 'Jobs', permission: 'jobs:manage', sample: { source: 'files', message: 'Jobs: source files: a.job.yaml: line 3, column 1: ...', startup: false } },
];
