import { FlowStepError, type FlowStepType } from '@qodalis/cli-server-abstractions';
import { JobError, type CliJobScheduler } from './cli-job-scheduler';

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
            title: 'Trigger a job',
            group: 'Jobs',
            icon: '⏱️',
            description: 'Starts a job of the jobs plugin now. With "Wait for the run" the step ends when the job run does and fails when the job fails.',
            ports: ['out'],
            configSchema: {
                type: 'object',
                properties: {
                    // `format: job`: the Console offers the server's jobs (GET /api/v1/qcli/jobs, ids and names), so jobs added at runtime are listed too
                    job: { type: 'string', title: 'Job', description: 'The job to start (its id or name)', format: 'job', choices: { provider: 'jobs' } },
                    params: { type: 'object', title: 'Parameters', description: "The values of the job's parameters (templates are rendered); the defaults fill the rest" },
                    wait: { type: 'boolean', title: 'Wait for the run', description: 'End when the job run has finished; fail when it fails', default: false },
                },
                required: ['job'],
            },
            outputSchema: { type: 'object', properties: { runId: { type: 'string' }, status: { type: 'string' } } },
            requiredPermissions: ['jobs:manage'],
            async execute(ctx) {
                const wanted = String(ctx.config.job ?? '');
                const wait = ctx.config.wait === true;
                const job = scheduler.get(wanted) ?? scheduler.getAll().find((j) => j.name === wanted);
                if (!job) throw new FlowStepError('config_error', `unknown job: ${wanted}`);
                const known = new Set((await scheduler.queryExecutions({ jobIds: [job.id], limit: 5 })).items.map((e) => e.id));
                let queued: boolean;
                try {
                    const params = ctx.config.params && typeof ctx.config.params === 'object' ? (ctx.config.params as Record<string, unknown>) : undefined;
                    queued = (await scheduler.triggerAsync(job.id, params ? { params } : {})).queued;
                } catch (err) {
                    if (err instanceof JobError && err.code === 'invalid_input') throw new FlowStepError('config_error', err.message);
                    throw new FlowStepError('step_error', err instanceof Error ? err.message : String(err));
                }
                if (queued && !wait) return { port: 'out', output: { runId: null, queued: true } };
                // The execution is created as the run starts (a queued one when the one before it ends): look for it
                let runId: string | null = null;
                const give = Date.now() + (wait ? (ctx.timeoutMs ?? 300_000) : 1000);
                while (!runId && Date.now() < give && !ctx.signal.aborted) {
                    const current = queued ? undefined : scheduler.getRegistration(job.id)?.currentExecutionId;
                    if (current && !known.has(current)) runId = current;
                    else runId = (await scheduler.queryExecutions({ jobIds: [job.id], limit: 5 })).items.find((e) => !known.has(e.id))?.id ?? null;
                    if (!runId) await sleep(25);
                }
                if (!wait) return { port: 'out', output: { runId } };
                if (!runId) throw new FlowStepError('step_error', `the run of ${job.name} did not start in time`);
                for (;;) {
                    const run = (await scheduler.queryExecutions({ jobIds: [job.id], limit: 20 })).items.find((e) => e.id === runId);
                    if (run && run.status !== 'running') {
                        if (run.status === 'completed') return { port: 'out', output: { runId, status: run.status } };
                        throw new FlowStepError('step_error', `the job ${job.name} ${run.status === 'failed' ? 'failed' : run.status}${(run as { error?: string }).error ? `: ${(run as { error?: string }).error}` : ''}`, { runId, status: run.status });
                    }
                    if (ctx.signal.aborted || Date.now() > give) throw new FlowStepError('step_error', `the run of ${job.name} did not finish in time`, { runId });
                    await sleep(50);
                }
            },
        },
    ];
}
