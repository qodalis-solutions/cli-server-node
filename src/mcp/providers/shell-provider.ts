import { getQdCaller, type QdCaller } from '@qodalis/server-abstractions';
import { QdServerPermissions } from '../../auth/qd-server-auth';
import { QdShellRunError, type QdShellRunner, type ShellRunResult } from '../../services/qd-shell-runner';
import { McpTool, McpToolCallContext, McpToolProvider, McpToolResult, mcpError, mcpObjectSchema } from '../mcp-types';

/** The caller of a shell tool: the signed-in one, else the ambient one, else the anonymous caller of an open (anonymous mode) shell. */
const ANONYMOUS: QdCaller = { userId: 'anonymous', userName: 'anonymous', permissions: [] };
const callerOf = (context: McpToolCallContext): QdCaller => (context.auth as unknown as QdCaller | undefined) ?? getQdCaller() ?? ANONYMOUS;

const refusal = (err: unknown): McpToolResult => {
    if (err instanceof QdShellRunError) return mcpError(`${err.code}: ${err.message}`);
    return mcpError(`Error: ${(err as Error)?.message ?? err}`);
};

const runText = (r: ShellRunResult): string =>
    [
        r.timedOut ? 'The command timed out and was killed.' : r.exitCode === null ? 'The command was killed.' : `Exit code: ${r.exitCode}`,
        ...(r.truncated ? ['The output is cut: the first and the last part are shown.'] : []),
        '',
        r.output,
    ].join('\n');

/**
 * The shell as tools, over the runner (one command without a terminal): `shell_run`, `shell_start`, `shell_read` and `shell_stop`, all
 * needing `shell:execute`. It has tools only where the runner is available (the shell on, in `users` or `anonymous` mode).
 */
export class ShellMcpToolProvider implements McpToolProvider {
    readonly name = 'shell';

    constructor(private readonly runner: QdShellRunner) {}

    getTools(): McpTool[] {
        if (!this.runner.available()) return [];
        const runner = this.runner;
        const required = [QdServerPermissions.ShellExecute];
        const command = { type: 'string' as const, description: 'The command line, run by the server\'s shell (`sh -c`)' };
        const cwd = { type: 'string' as const, description: 'Working directory (an existing directory; relative paths start at the shell\'s directory)' };
        const id = { type: 'string' as const, description: 'The id `shell_start` returned' };
        return [
            {
                name: 'shell_run',
                description:
                    'Run one command in the server\'s shell, without a terminal, and wait for it: returns the exit code and the output (stdout and stderr together, at most 256 KiB: the first and the last part). It cannot read input. Ends after the timeout (default 60 s).',
                inputSchema: mcpObjectSchema(
                    { command, cwd, timeoutSeconds: { type: 'integer', description: 'Kill the command after this many seconds (default 60)', minimum: 1 } },
                    ['command'],
                ),
                requiredPermissions: required,
                annotations: { destructiveHint: true },
                call: async (args, context) => {
                    try {
                        const timeoutMs = typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds * 1000 : undefined;
                        const result = await runner.run(
                            { command: args.command as string, ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}), ...(timeoutMs ? { timeoutMs } : {}) },
                            callerOf(context),
                            context.signal,
                        );
                        return { text: runText(result), structured: { ...result }, isError: false };
                    } catch (err) {
                        return refusal(err);
                    }
                },
            },
            {
                name: 'shell_start',
                description: 'Start a command in the background (a server, a long build) and return its id; read its output with `shell_read`, end it with `shell_stop`.',
                inputSchema: mcpObjectSchema({ command, cwd }, ['command']),
                requiredPermissions: required,
                annotations: { destructiveHint: true },
                call: async (args, context) => {
                    try {
                        const { id: started } = await runner.start({ command: args.command as string, ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}) }, callerOf(context));
                        return { text: `Started: ${started}`, structured: { id: started }, isError: false };
                    } catch (err) {
                        return refusal(err);
                    }
                },
            },
            {
                name: 'shell_read',
                description: 'Read the output of a background command since the offset `after` (default 0), with the offset to continue from and whether it still runs.',
                inputSchema: mcpObjectSchema({ id, after: { type: 'integer', description: 'The `next` of the previous read (default 0: everything kept)', minimum: 0 } }, ['id']),
                requiredPermissions: required,
                annotations: { readOnlyHint: true },
                call: async (args, context) => {
                    try {
                        const state = runner.read(args.id as string, callerOf(context), typeof args.after === 'number' ? { after: args.after } : {});
                        const head = state.running ? 'Running.' : `Ended, exit code: ${state.exitCode ?? 'killed'}.`;
                        return { text: `${head} Next offset: ${state.next}\n\n${state.output}`, structured: { ...state }, isError: false };
                    } catch (err) {
                        return refusal(err);
                    }
                },
            },
            {
                name: 'shell_stop',
                description: 'Kill a background command and everything it started.',
                inputSchema: mcpObjectSchema({ id }, ['id']),
                requiredPermissions: required,
                annotations: { destructiveHint: true },
                call: async (args, context) => {
                    try {
                        await runner.stop(args.id as string, callerOf(context));
                        return { text: `Stopped: ${args.id as string}`, structured: { id: args.id as string, stopped: true }, isError: false };
                    } catch (err) {
                        return refusal(err);
                    }
                },
            },
        ];
    }
}
