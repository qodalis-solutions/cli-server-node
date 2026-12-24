import { FlowStepError, type FlowStepType } from '@qodalis/cli-server-abstractions';
import type { CliJobScheduler } from './cli-job-scheduler';

/** The part of the scheduler the step uses. */
export type JobsFlowScheduler = Pick<CliJobScheduler, 'get' | 'getAll' | 'getRegistration' | 'triggerAsync' | 'queryExecutions'>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

/**
 * The flow step `jobs.trigger`, shared with the flows plugin as the service `flows.steps:jobs`: starts a job now (by id
 * or name) and answers the id of the execution it started (`runId`; null while the run is only queued).
 */
export function createJobsFlowSteps(scheduler: JobsFlowScheduler): FlowStepType[] {
    return [
        {
            type: 'jobs.trigger',
            title: 'Trigger job',
            group: 'jobs',
            icon: '⏱️',
            description: 'Starts a job of the jobs plugin now, by its id or name',
            ports: ['out'],
            configSchema: {
                type: 'object',
                properties: { job: { type: 'string', title: 'Job', description: 'The job id or name' } },
                required: ['job'],
            },
            outputSchema: { type: 'object', properties: { runId: { type: 'string' } } },
            requiredPermissions: ['jobs:manage'],
            async execute(ctx) {
                const wanted = String(ctx.config.job ?? '');
                const job = scheduler.get(wanted) ?? scheduler.getAll().find((j) => j.name === wanted);
                if (!job) throw new FlowStepError('config_error', `unknown job: ${wanted}`);
                const known = new Set((await scheduler.queryExecutions({ jobIds: [job.id], limit: 5 })).items.map((e) => e.id));
                let queued: boolean;
                try {
                    queued = (await scheduler.triggerAsync(job.id)).queued;
                } catch (err) {
                    throw new FlowStepError('step_error', err instanceof Error ? err.message : String(err));
                }
                if (queued) return { port: 'out', output: { runId: null, queued: true } };
                // The execution is created as the run starts: look for it for a moment
                for (let i = 0; i < 40; i++) {
                    const current = scheduler.getRegistration(job.id)?.currentExecutionId;
                    if (current && !known.has(current)) return { port: 'out', output: { runId: current } };
                    const fresh = (await scheduler.queryExecutions({ jobIds: [job.id], limit: 5 })).items.find((e) => !known.has(e.id));
                    if (fresh) return { port: 'out', output: { runId: fresh.id } };
                    await sleep(25);
                }
                return { port: 'out', output: { runId: null } };
            },
        },
    ];
}
