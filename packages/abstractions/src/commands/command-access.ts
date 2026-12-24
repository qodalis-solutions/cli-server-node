import type { CliCaller } from '../cli-caller';
import type { CliStructuredResponse } from '../cli-structured-response';
import { hasCliPermission } from '../config/config-types';

/** The plugin service name of the executor (`builder.pluginServices`), present before any plugin mounts. */
export const COMMANDS_EXECUTOR_SERVICE = 'commands.executor';

/** Runs terminal commands for a plugin (the flows plugin, runtime jobs) as a given caller. */
export interface CliPluginCommandExecutor {
    /**
     * Runs a raw command line (`echo hello --flag`) as `caller`, who is also the ambient caller (`getCliCaller()`)
     * while it runs. Answers exit code 1 and the text `permission_denied: <missing, comma separated>` without running
     * anything when the caller lacks a permission, and exit code 1 for an unknown or blocked command.
     */
    execute(rawCommand: string, caller: CliCaller, signal?: AbortSignal): Promise<CliStructuredResponse>;
    /** `commands:execute` and the `requiredPermissions` of the command's processor chain. */
    requiredPermissions(rawCommand: string): string[];
    /** The plain text of a response, as the MCP command tools return it. */
    text(response: CliStructuredResponse): string;
}

/** The permissions of `required` that `granted` does not cover (the server's matcher: trailing `*`, renamed permissions). */
export function missingPermissions(required: readonly string[], granted: readonly string[] | undefined): string[] {
    return required.filter((permission) => !hasCliPermission(granted, permission));
}
