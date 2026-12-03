import { CliCommandParameterDescriptor, CliProcessCommand, getCliCaller, type CliOutputAction, type CliOutputTone, type ICliOutput } from '@qodalis/cli-server-abstractions';
import { ConsoleMarketplaceActor, ConsoleMarketplaceError } from '../services/console-marketplace';

/** Shared pieces of the `admin` sub-commands' output (output v2). */

export const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
export const json = (value: unknown) => JSON.stringify(value, null, 2);

/** `--yes` / `-y`: answers the confirm of a command that changes or removes something. */
export const yesParam = (what: string) => new CliCommandParameterDescriptor('yes', `${what} without asking`, false, 'boolean', ['y']);

/** A boolean flag (`--force`, `--force=true`). */
export const flag = (value: unknown) => value === true || value === 'true';

/** Who runs the command: the signed-in caller, else `anonymous` (a server without sign-in). */
export function terminalActor(): ConsoleMarketplaceActor {
    const caller = getCliCaller();
    return caller ? { userId: caller.userId, userName: caller.userName } : { userName: 'anonymous' };
}

/**
 * Asks `message` (flag `yes`); `-y` and each of `alsoYes` (`force`) given on the command line answer yes too. With
 * `defaultYes` a request that cannot answer prompts goes ahead; without it, it needs `--yes` (the confirm throws).
 */
export async function confirmed(out: ICliOutput, command: CliProcessCommand, message: string, options: { alsoYes?: string[]; defaultYes?: boolean } = {}): Promise<boolean> {
    if (['y', ...(options.alsoYes ?? [])].some((f) => flag(command.args?.[f]))) return true;
    return out.confirm(message, { flag: 'yes', ...(options.defaultYes ? { default: true } : {}) });
}

/**
 * Runs a plugin store call: a refusal (`ConsoleMarketplaceError`) becomes one error text `Error: <reason>` (a line
 * `  <key>: <message>` per setting refused, then `hint(err)` when given) and exit code 1; other errors are thrown.
 */
export async function storeCall(out: ICliOutput, fn: () => Promise<number | void>, hint?: (err: ConsoleMarketplaceError) => string | undefined): Promise<number> {
    try {
        return (await fn()) ?? 0;
    } catch (err) {
        if (err instanceof ConsoleMarketplaceError) {
            out.error(refusalText(err, hint));
            return 1;
        }
        throw err;
    }
}

/** The callout of a change that runs after a restart. */
export const RESTART_TITLE = 'Restart required';
export const RESTART_TEXT = 'Restart the server to apply it: admin restart (or the Console).';
export const RESTART_ACTION: CliOutputAction = { label: 'Restart', command: 'admin restart' };

/** `source` as people read it: `marketplace` is the plugin store. */
export function sourceText(source: string | null | undefined): string {
    if (!source) return '-';
    return source === 'marketplace' ? 'plugin store' : source;
}

/** Tones of the status of a plugin in the plugin store (search, info). */
export const STORE_STATUS_TONES: Record<string, CliOutputTone> = {
    installed: 'success',
    'update available': 'warning',
    installable: 'info',
    blocked: 'error',
    'in code': 'muted',
};

/** Writes the actions when there are some. */
export function writeActions(out: ICliOutput, actions: CliOutputAction[]): void {
    if (actions.length) out.actions(actions);
}

/** The error text of a refusal, as {@link storeCall} writes it. */
export function refusalText(err: ConsoleMarketplaceError, hint?: (err: ConsoleMarketplaceError) => string | undefined): string {
    const lines = [`Error: ${err.message}`, ...Object.entries(err.errors ?? {}).map(([key, message]) => `  ${key}: ${message}`)];
    const extra = hint?.(err);
    if (extra) lines.push(extra);
    return lines.join('\n');
}

/**
 * Runs a store change under a progress: done with the result's line, or failed with the refusal (`Error: ...`) and
 * exit code 1. Returns the result, or the exit code.
 */
export async function underProgress<T>(
    out: ICliOutput,
    label: string,
    fn: () => Promise<T>,
    done: (r: T) => string,
    options: { hint?: (err: ConsoleMarketplaceError) => string | undefined; quiet?: boolean } = {},
): Promise<T | number> {
    const { hint, quiet } = options;
    // `--json`: no progress, the JSON is the whole output (a refusal is one error text)
    if (quiet) {
        try {
            return await fn();
        } catch (err) {
            if (err instanceof ConsoleMarketplaceError) {
                out.error(refusalText(err, hint));
                return 1;
            }
            throw err;
        }
    }
    const progress = out.progress(label);
    try {
        const result = await fn();
        progress.done(done(result));
        return result;
    } catch (err) {
        if (err instanceof ConsoleMarketplaceError) {
            progress.fail(refusalText(err, hint));
            return 1;
        }
        progress.fail(`Error: ${(err as Error)?.message ?? err}`);
        throw err;
    }
}
