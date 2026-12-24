/** The shared command action: ordered commands, stop at the first failure, refusals as exit code 1. */
import { describe, it, expect } from 'vitest';
import { createCliServer } from '../create-cli-server';
import { DefaultLibraryAuthor } from '../abstractions/cli-command-author';
import { ICliCommandProcessor } from '../abstractions';
import { COMMANDS_EXECUTOR_SERVICE, CliCaller, CliPluginCommandExecutor, CliStructuredResponse, runCommandAction } from '@qodalis/cli-server-abstractions';

const caller: CliCaller = { userId: 'u1', userName: 'ann', permissions: ['commands:execute'] };

/** An executor answering from a table: `ok:<text>` exits 0, `fail:<n>:<text>` exits n. */
function fake(): { executor: CliPluginCommandExecutor; ran: string[] } {
    const ran: string[] = [];
    return {
        ran,
        executor: {
            requiredPermissions: () => [],
            text: (r: CliStructuredResponse) => r.outputs.map((o) => (o as { value: string }).value).join(''),
            execute: async (raw) => {
                ran.push(raw);
                const [kind, a, b] = raw.split(':');
                const exitCode = kind === 'fail' ? Number(a) : 0;
                return { exitCode, outputs: [{ type: 'text', value: kind === 'fail' ? b : a }] };
            },
        },
    };
}

describe('command action', () => {
    it('runs the commands in order and joins the texts with a newline', async () => {
        const { executor, ran } = fake();
        const res = await runCommandAction({ executor }, { commands: ['ok:one', 'ok:two'] }, caller);
        expect(ran).toEqual(['ok:one', 'ok:two']);
        expect(res.exitCode).toBe(0);
        expect(res.text).toBe('one\ntwo');
        expect(res.outputs).toEqual([{ type: 'text', value: 'one' }, { type: 'text', value: 'two' }]);
    });

    it('command action stops at the first failing command unless continueOnError', async () => {
        const { executor, ran } = fake();
        const res = await runCommandAction({ executor }, { commands: ['ok:a', 'fail:3:bad', 'ok:c'] }, caller);
        expect(ran).toEqual(['ok:a', 'fail:3:bad']);
        expect(res.exitCode).toBe(3);
        expect(res.text).toBe('a\nbad');
    });

    it('continueOnError runs all and reports the first non-zero exit code', async () => {
        const { executor, ran } = fake();
        const res = await runCommandAction({ executor }, { commands: ['fail:2:x', 'ok:b', 'fail:5:y'], continueOnError: true }, caller);
        expect(ran).toHaveLength(3);
        expect(res.exitCode).toBe(2);
        expect(res.text).toBe('x\nb\ny');
    });

    it('stops when the signal is aborted', async () => {
        const { executor, ran } = fake();
        const ctrl = new AbortController();
        ctrl.abort();
        const res = await runCommandAction({ executor }, { commands: ['ok:a'] }, caller, ctrl.signal);
        expect(ran).toEqual([]);
        expect(res).toEqual({ exitCode: 0, outputs: [], text: '' });
    });

    it('a permission refusal surfaces as exit code 1 with the permission_denied text', async () => {
        const proc: ICliCommandProcessor = { command: 'secret', description: 's', author: DefaultLibraryAuthor, version: '1.0.0', requiredPermissions: ['secret:read'], handleAsync: async () => 'x' };
        const cli = createCliServer({ configure: (b) => b.addProcessor(proc) });
        const executor = cli.builder.pluginServices.get(COMMANDS_EXECUTOR_SERVICE) as CliPluginCommandExecutor;
        const res = await runCommandAction({ executor }, { commands: ['secret', 'secret'] }, caller);
        expect(res.exitCode).toBe(1);
        expect(res.text).toBe('permission_denied: secret:read');
    });
});
