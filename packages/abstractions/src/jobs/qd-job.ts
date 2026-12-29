import type { ParameterDefinition } from '../definitions/parameters';
import { IQdJobExecutionContext } from './qd-job-execution-context';

/** A scheduled or on-demand background job. */
export interface IQdJob {
    /**
     * The parameters a run may be given (a trigger or test with `{ params }`); the checked values, defaults applied, arrive in
     * `context.params`. A job that declares none takes none.
     */
    params?: ParameterDefinition[];
    /**
     * Executes the job's work.
     * @param context - Execution context providing a logger.
     * @param signal - Abort signal for cancellation and timeout.
     */
    executeAsync(context: IQdJobExecutionContext, signal: AbortSignal): Promise<void>;
}
