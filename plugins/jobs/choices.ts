import type { QdChoiceRegistration } from '@qodalis/server-abstractions';
import type { QdJobScheduler } from './qd-job-scheduler';

/** `jobs`: the jobs of the server by id (what the `jobs.trigger` step takes), the name as label; for `jobs:read`. */
export function createJobsChoices(scheduler: () => QdJobScheduler): QdChoiceRegistration[] {
    return [
        {
            id: 'jobs',
            permission: 'jobs:read',
            provider: () =>
                scheduler()
                    .getAll()
                    .sort((a, b) => (a.name ?? a.id).toLowerCase().localeCompare((b.name ?? b.id).toLowerCase()))
                    .map((j) => ({ value: j.id, label: j.name ?? j.id, description: j.id })),
        },
    ];
}
