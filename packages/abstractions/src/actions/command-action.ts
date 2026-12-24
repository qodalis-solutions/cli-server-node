import type { CliCaller } from '../cli-caller';
import type { CliPluginCommandExecutor } from '../commands/command-access';

export interface CommandActionDeps {
    executor: CliPluginCommandExecutor;
}

export interface CommandActionInput {
    /** Raw command lines, run in order. */
    commands: string[];
    /** Keep running after a command exits non-zero (default false). */
    continueOnError?: boolean;
}

export interface CommandActionResult {
    /** The first non-zero exit code, 0 when every command passed. */
    exitCode: number;
    /** The outputs of every command that ran, in order. */
    outputs: unknown[];
    /** Their texts, joined with a newline. */
    text: string;
}

/**
 * Runs commands in order as `caller` through the plugin command executor. Stops at the first non-zero exit code unless
 * `continueOnError`. A refused command (missing permission, unknown) is an exit code 1 with its text, not an exception.
 */
export async function runCommandAction(deps: CommandActionDeps, input: CommandActionInput, caller: CliCaller, signal?: AbortSignal): Promise<CommandActionResult> {
    let exitCode = 0;
    const outputs: unknown[] = [];
    const texts: string[] = [];
    for (const command of input.commands) {
        if (signal?.aborted) break;
        const response = await deps.executor.execute(command, caller, signal);
        outputs.push(...(response.outputs ?? []));
        texts.push(deps.executor.text(response));
        if (response.exitCode !== 0) {
            if (exitCode === 0) exitCode = response.exitCode;
            if (!input.continueOnError) break;
        }
    }
    return { exitCode, outputs, text: texts.join('\n') };
}
