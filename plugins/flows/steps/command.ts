import { FlowStepError, missingPermissions, runCommandAction, type CliPluginCommandExecutor, type FlowStepContext, type FlowStepResult } from '@qodalis/cli-server-abstractions';

/** The text of a failed command kept in the error message. */
const MAX_MESSAGE = 2000;

export interface CommandStepDeps {
    executor: CliPluginCommandExecutor;
}

/** `action.command`: runs a terminal command as the flow through the shared command action. */
export function createCommandStep(deps: CommandStepDeps): (ctx: FlowStepContext) => Promise<FlowStepResult> {
    return async (ctx) => {
        const command = String(ctx.config.command ?? '');
        // The executor refuses too, but with a text; the step names the missing permissions as the error they are
        const missing = missingPermissions(deps.executor.requiredPermissions(command), ctx.caller.permissions);
        if (missing.length) throw new FlowStepError('permission_denied', `the flow does not grant ${missing.join(', ')}, which the command needs`);
        const result = await runCommandAction(deps, { commands: [command] }, ctx.caller, ctx.signal);
        const output = { exitCode: result.exitCode, outputs: result.outputs, text: result.text };
        if (result.exitCode !== 0) throw new FlowStepError('command_failed', result.text.slice(0, MAX_MESSAGE) || `the command exited with ${result.exitCode}`, output);
        return { port: 'out', output };
    };
}
