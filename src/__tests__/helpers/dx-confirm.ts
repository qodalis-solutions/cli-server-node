import type { DataExplorerCaller, DataExplorerExecuteRequest, DataExplorerResult } from '@qodalis/cli-server-abstractions';

/** Anything with the executor's `executeAsync`. */
interface Runner {
    executeAsync(request: DataExplorerExecuteRequest, caller?: DataExplorerCaller, run?: never): Promise<DataExplorerResult>;
}

/**
 * Runs a request the way a client does after the person agreed: the first call (which answers
 * `confirmation_required` when the request changes data), then the second with the token of that answer.
 */
export async function confirmedRun(executor: Runner, request: DataExplorerExecuteRequest, caller?: DataExplorerCaller): Promise<DataExplorerResult> {
    const first = await executor.executeAsync(request, caller);
    if (first.errorCode !== 'confirmation_required') return first;
    return executor.executeAsync({ ...request, confirmationToken: first.confirmation!.token }, caller);
}
