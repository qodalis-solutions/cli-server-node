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
    type ICliCommandParameterDescriptor,
} from '@qodalis/cli-server-abstractions';
import { CliServerPermissions as P } from '../auth/cli-server-auth';
import { processorPermissions } from '../auth/cli-server-auth-gate';
import { buildCliCommand } from '../mcp/providers/commands-provider';
import { publishCommandExecuted } from './cli-command-events';
import type { ICliCommandRegistry } from './cli-command-registry';
import type { ICliCommandExecutorService } from './cli-command-executor-service';

const FLAG = /^--?([A-Za-z][\w-]*)(?:=([\s\S]*))?$/;
/** A word that starts another flag (a negative number such as `-5` does not). */
const FLAG_START = /^--?[A-Za-z]/;

/**
 * Parses a raw command line the way the web terminal sends it, built with the MCP provider's `buildCliCommand`
 * (`rawCommand` stays the line as given):
 * - The leading words that name sub-commands are the chain; the first word that does not (a flag, a value) ends it,
 *   so a sub-command's name after that is a positional.
 * - A flag is read by the `parameters` of the processors along the chain (by name or alias; an alias is stored under
 *   the parameter's name). A **boolean** flag never takes the next word: `--yes nightly` leaves `nightly` a positional;
 *   `--yes=false` / `--yes=true` set it explicitly, as real booleans (as MCP delivers them).
 * - Any other flag, declared or not, takes the next word as its value unless that word starts another flag; `-5` and
 *   `-0.5` are values. At the end of the line, or before another flag, it is `true`. `--name=value` always sets
 *   `value`. Values stay strings (the server does not coerce them for the HTTP path either).
 * - `--` ends flag parsing: everything after it is a positional.
 * - Words are split as a shell does, so a quoted word with spaces stays one word.
 */
export function parseRawCommand(registry: ICliCommandRegistry, raw: string): CliProcessCommand {
    const [name = '', ...words] = splitShellWords(raw);
    const chain: string[] = [];
    const positionals: string[] = [];
    const args: Record<string, unknown> = {};
    const root = registry.findProcessor(name);
    const descriptors: ICliCommandParameterDescriptor[] = [...(root?.parameters ?? [])];
    let processor = root;
    let i = 0;
    for (; i < words.length && !words[i].startsWith('-'); i++) {
        const sub = processor?.processors?.find((p) => commandMatches(p, words[i]));
        if (!sub) break;
        chain.push(words[i]);
        processor = sub;
        descriptors.push(...(sub.parameters ?? []));
    }
    const strip = (flag: string) => flag.replace(/^-+/, '').toLowerCase();
    const describe = (flag: string) =>
        descriptors.find((d) => d.name.toLowerCase() === flag.toLowerCase() || (d.aliases ?? []).some((a) => strip(a) === flag.toLowerCase()));
    for (; i < words.length; i++) {
        if (words[i] === '--') {
            positionals.push(...words.slice(i + 1));
            break;
        }
        const flag = FLAG.exec(words[i]);
        if (!flag) {
            positionals.push(words[i]);
            continue;
        }
        const descriptor = describe(flag[1]);
        const key = descriptor?.name ?? flag[1];
        if ((descriptor?.type ?? '').toLowerCase() === 'boolean') {
            args[key] = flag[2] === undefined ? true : flag[2].toLowerCase() === 'false' ? false : flag[2].toLowerCase() === 'true' ? true : flag[2];
        } else if (flag[2] !== undefined) {
            args[key] = flag[2];
        } else if (words[i + 1] !== undefined && words[i + 1] !== '--' && !FLAG_START.test(words[i + 1])) {
            args[key] = words[++i];
        } else {
            args[key] = true;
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
