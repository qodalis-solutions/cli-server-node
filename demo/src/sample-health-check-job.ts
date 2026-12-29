import { IQdJob, IQdJobExecutionContext } from '@qodalis/server-abstractions';

export class SampleHealthCheckJob implements IQdJob {
    async executeAsync(context: IQdJobExecutionContext, signal: AbortSignal): Promise<void> {
        context.logger.info('Running health check...');

        await new Promise((resolve) => setTimeout(resolve, 500));

        if (signal.aborted) return;

        context.logger.info('Health check passed');
    }
}
