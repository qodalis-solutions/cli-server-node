import {
    CliCaller,
    CliPluginCommandExecutor,
    CliStructuredResponse,
    commandMatches,
    ICliEventBus,
    missingPermissions,
    renderOutputText,
    runAsCliCaller,
    splitShellWords,
    type CliProcessCommand,
} from '@qodalis/cli-server-abstractions';
import { CliServerPermissions as P } from '../auth/cli-server-auth';
import { processorPermissions } from '../auth/cli-server-auth-gate';
import { buildCliCommand } from '../mcp/providers/commands-provider';
import { publishCommandExecuted } from './cli-command-events';
import type { ICliCommandRegistry } from './cli-command-registry';
import type { ICliCommandExecutorService } from './cli-command-executor-service';

const FLAG = /^--?([A-Za-z][\w-]*)(?:=([\s\S]*))?$/;

/**
 * Parses a raw command line the way the web terminal sends it: the leading words that name sub-commands become the
 * chain, `--name value`, `--name=value` and `-n value` are args (a lone flag is true), the rest are positionals.
 * Built with the MCP provider's `buildCliCommand`; `rawCommand` stays the line as given.
 */
export function parseRawCommand(registry: ICliCommandRegistry, raw: string): CliProcessCommand {
    const [name = '', ...words] = splitShellWords(raw);
    const chain: string[] = [];
    const positionals: string[] = [];
    const args: Record<string, unknown> = {};
    let processor = registry.findProcessor(name);
    for (let i = 0; i < words.length; i++) {
        const flag = FLAG.exec(words[i]);
        if (flag) {
            if (flag[2] !== undefined) args[flag[1]] = flag[2];
            else if (words[i + 1] !== undefined && !/^--?[A-Za-z]/.test(words[i + 1])) args[flag[1]] = words[++i];
            else args[flag[1]] = true;
            continue;
        }
        const sub = positionals.length === 0 ? processor?.processors?.find((p) => commandMatches(p, words[i])) : undefined;
        if (sub) {
            chain.push(words[i]);
            processor = sub;
        } else {
            positionals.push(words[i]);
        }
    }
    const value = positionals.join(' ');
    const command = buildCliCommand([name, ...chain], value !== '', { ...args, ...(value !== '' ? { value } : {}) });
    return { ...command, rawCommand: raw.trim(), positionals, ...(value !== '' ? { value } : {}) };
}

/** `commands.executor`: the server's command executor for plugins, which run commands as a caller they name. */
export class CliPluginCommandExecutorService implements CliPluginCommandExecutor {
    constructor(
        private readonly registry: ICliCommandRegistry,
        private readonly executor: ICliCommandExecutorService,
        private readonly eventBus: () => ICliEventBus | undefined,
    ) {}

    requiredPermissions(rawCommand: string): string[] {
        const command = parseRawCommand(this.registry, rawCommand);
        return [P.CommandsExecute, ...processorPermissions(this.registry, command.command, command.chainCommands)];
    }

    text(response: CliStructuredResponse): string {
        return renderOutputText(response.outputs ?? []);
    }

    async execute(rawCommand: string, caller: CliCaller, signal?: AbortSignal): Promise<CliStructuredResponse> {
        const command = parseRawCommand(this.registry, rawCommand);
        const missing = missingPermissions(
            [P.CommandsExecute, ...processorPermissions(this.registry, command.command, command.chainCommands)],
            caller.permissions,
        );
        if (missing.length) {
            return { exitCode: 1, outputs: [{ type: 'text', value: `permission_denied: ${missing.join(', ')}`, style: 'error' }] };
        }
        const started = Date.now();
        let response: CliStructuredResponse | undefined;
        try {
            response = await runAsCliCaller(caller, () => this.executor.executeAsync(command, signal));
            return response;
        } finally {
            await publishCommandExecuted(this.eventBus(), this.registry, command.command, !!response && response.exitCode === 0, Date.now() - started, caller.userId);
        }
    }
}
