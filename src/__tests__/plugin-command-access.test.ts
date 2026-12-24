/** `commands.executor` for plugins: commands run as a caller, refused without their permissions, never run unchecked. */
import { describe, it, expect } from 'vitest';
import { CliCommandParameterDescriptor } from '@qodalis/cli-server-abstractions';
import { parseRawCommand } from '../services/cli-plugin-command-executor';
import { createCliServer } from '../create-cli-server';
import { ICliCommandProcessor } from '../abstractions';
import { DefaultLibraryAuthor } from '../abstractions/cli-command-author';
import { COMMANDS_EXECUTOR_SERVICE, CliCaller, CliEvent, CliPluginCommandExecutor, getCliCaller, missingPermissions } from '@qodalis/cli-server-abstractions';
import { guardedFetch as moved } from '@qodalis/cli-server-abstractions';
import { guardedFetch } from '../../plugins/messaging/safe-http';

const caller = (permissions: string[], extra: Partial<CliCaller> = {}): CliCaller => ({ userId: 'u1', userName: 'ann', permissions, ...extra });

function proc(command: string, opts: Partial<ICliCommandProcessor> = {}): ICliCommandProcessor {
    return { command, description: command, author: DefaultLibraryAuthor, version: '1.0.0', handleAsync: async () => `${command} ok`, ...opts };
}

function setup() {
    const ran: string[] = [];
    const cli = createCliServer({
        configure: (b) => {
            b.addProcessor(proc('who', { handleAsync: async () => (ran.push('who'), getCliCaller()?.userId ?? 'nobody') }));
            b.addProcessor(proc('secret', { requiredPermissions: ['secret:read'], handleAsync: async () => (ran.push('secret'), 'the secret') }));
            b.addProcessor(proc('blocked', { handleAsync: async () => (ran.push('blocked'), 'ran') }));
            b.addProcessor(
                proc('flags', {
                    acceptsValue: true,
                    parameters: [
                        new CliCommandParameterDescriptor('yes', 'confirm', false, 'boolean', ['-y']),
                        new CliCommandParameterDescriptor('n', 'count', false, 'number'),
                        new CliCommandParameterDescriptor('name', 'name', false, 'string'),
                    ],
                    processors: [proc('sub', { parameters: [new CliCommandParameterDescriptor('force', 'force', false, 'boolean')] })],
                }),
            );
            b.addProcessor(
                proc('tree', {
                    processors: [proc('leaf', { requiredPermissions: ['tree:leaf'], acceptsValue: true, parameters: [], handleAsync: async (c) => `leaf ${c.value ?? ''} ${JSON.stringify(c.args)}` })],
                }),
            );
        },
    });
    const executor = cli.builder.pluginServices.get(COMMANDS_EXECUTOR_SERVICE) as CliPluginCommandExecutor;
    return { cli, executor, ran };
}

describe('commands.executor', () => {
    it('is a plugin service before any plugin mounts', () => {
        const { executor } = setup();
        expect(typeof executor.execute).toBe('function');
        expect(typeof executor.requiredPermissions).toBe('function');
        expect(typeof executor.text).toBe('function');
    });

    it('runs a command as the given caller', async () => {
        const { executor } = setup();
        const res = await executor.execute('who', caller(['commands:execute']));
        expect(res.exitCode).toBe(0);
        expect(executor.text(res)).toBe('u1');
    });

    it('the command sees the caller through getCliCaller', async () => {
        const seen: unknown[] = [];
        const cli = createCliServer({ configure: (b) => b.addProcessor(proc('peek', { handleAsync: async () => (seen.push(getCliCaller()), 'ok') })) });
        const executor = cli.builder.pluginServices.get(COMMANDS_EXECUTOR_SERVICE) as CliPluginCommandExecutor;
        const c = caller(['commands:execute'], { sessionId: 's1' });
        await executor.execute('peek', c);
        expect(seen).toEqual([c]);
        expect(getCliCaller()).toBeUndefined();
    });

    it('refuses a command whose permission the caller lacks and does not run it', async () => {
        const { executor, ran } = setup();
        const res = await executor.execute('secret', caller(['commands:execute']));
        expect(res.exitCode).toBe(1);
        expect(executor.text(res)).toBe('permission_denied: secret:read');
        expect(ran).toEqual([]);
        const none = await executor.execute('who', caller([]));
        expect(executor.text(none)).toBe('permission_denied: commands:execute');
        expect(ran).toEqual([]);
    });

    it('names every missing permission of the chain, comma separated', async () => {
        const { executor } = setup();
        const res = await executor.execute('tree leaf x', caller([]));
        expect(executor.text(res)).toBe('permission_denied: commands:execute, tree:leaf');
        expect(executor.requiredPermissions('tree leaf x')).toEqual(['commands:execute', 'tree:leaf']);
    });

    it('a caller with a wildcard permission passes', async () => {
        const { executor, ran } = setup();
        expect((await executor.execute('secret', caller(['*']))).exitCode).toBe(0);
        expect((await executor.execute('secret', caller(['commands:execute', 'secret:*']))).exitCode).toBe(0);
        expect(ran).toEqual(['secret', 'secret']);
        expect(missingPermissions(['a:b', 'c:d'], ['a:*'])).toEqual(['c:d']);
    });

    it('parses sub-commands, values and flags as the terminal does', async () => {
        const { executor } = setup();
        const res = await executor.execute(`tree leaf "hello world" --n 3 --flag --k=v`, caller(['*']));
        expect(executor.text(res)).toBe('leaf hello world {"n":"3","flag":true,"k":"v"}');
    });

    it('unknown command answers exit code 1', async () => {
        const { executor } = setup();
        const res = await executor.execute('nope', caller(['*']));
        expect(res.exitCode).toBe(1);
        expect(executor.text(res)).toContain('Unknown command');
        expect((await executor.execute('', caller(['*']))).exitCode).toBe(1);
    });

    it('a blocked processor is refused as for a request', async () => {
        const { cli, executor, ran } = setup();
        cli.executor.addFilter({ isAllowed: (p) => p.command !== 'blocked' });
        const res = await executor.execute('blocked', caller(['*']));
        expect(res.exitCode).toBe(1);
        expect(executor.text(res)).toContain('disabled');
        expect(ran).toEqual([]);
    });

    it('command:executed is published', async () => {
        const { cli, executor } = setup();
        const events: CliEvent[] = [];
        cli.eventBus.subscribe('command:executed', (e) => void events.push(e));
        await executor.execute('who', caller(['*']));
        await executor.execute('secret', caller(['commands:execute']));
        await executor.execute('nope', caller(['*']));
        expect(events.map((e) => ({ ...e.data, durationMs: undefined }))).toEqual([{ command: 'who', success: true, durationMs: undefined, userId: 'u1' }]);
        expect(events[0].audience).toEqual({ permission: 'audit:read' });
    });

    it('passes the abort signal to the executor', async () => {
        let aborted: boolean | undefined;
        const cli = createCliServer({
            configure: (b) =>
                b.addProcessor(proc('wait', { handleAsync: async (_c, signal) => (aborted = signal?.aborted, 'done') })),
        });
        const executor = cli.builder.pluginServices.get(COMMANDS_EXECUTOR_SERVICE) as CliPluginCommandExecutor;
        const ctrl = new AbortController();
        ctrl.abort();
        await executor.execute('wait', caller(['*']), ctrl.signal);
        expect(aborted).toBe(true);
    });
});

describe('guarded fetch', () => {
    it('messaging still blocks a private address through the moved guardedFetch', async () => {
        expect(guardedFetch).toBe(moved);
        await expect(guardedFetch('http://127.0.0.1:9/hook', { headers: {} })).rejects.toThrow(/private or special address/);
        await expect(guardedFetch('http://169.254.169.254/latest', { headers: {} })).rejects.toThrow(/private or special address/);
        await expect(guardedFetch('ftp://example.com/x', { headers: {} })).rejects.toThrow(/http or https/);
    });
});

describe('raw command flags', () => {
    const parse = (raw: string) => {
        const { cli } = setup();
        const c = parseRawCommand(cli.registry, raw);
        return { chain: c.chainCommands, args: c.args, positionals: c.positionals, value: c.value };
    };

    it('a boolean flag does not swallow the next positional', () => {
        expect(parse('flags --yes nightly')).toMatchObject({ args: { yes: true }, positionals: ['nightly'], value: 'nightly' });
        expect(parse('flags -y nightly')).toMatchObject({ args: { yes: true }, positionals: ['nightly'] });
        expect(parse('flags sub --force nightly')).toMatchObject({ chain: ['sub'], args: { force: true }, positionals: ['nightly'] });
    });

    it('--flag=false sets a boolean explicitly', () => {
        expect(parse('flags --yes=false x').args).toEqual({ yes: false });
        expect(parse('flags --yes=true x').args).toEqual({ yes: true });
    });

    it('a typed flag takes its value', () => {
        expect(parse('flags --n 5 --name bob rest')).toMatchObject({ args: { n: '5', name: 'bob' }, positionals: ['rest'] });
        expect(parse('flags --name=bob').args).toEqual({ name: 'bob' });
    });

    it('a negative number is a value', () => {
        expect(parse('flags --n -5').args).toEqual({ n: '-5' });
        expect(parse('flags --n -0.5 x')).toMatchObject({ args: { n: '-0.5' }, positionals: ['x'] });
    });

    it('an undeclared flag takes the next word or is true at the end', () => {
        expect(parse('flags --other thing rest')).toMatchObject({ args: { other: 'thing' }, positionals: ['rest'] });
        expect(parse('flags --other')).toMatchObject({ args: { other: true } });
        expect(parse('flags --other --name x').args).toEqual({ other: true, name: 'x' });
    });

    it('-- ends flags', () => {
        expect(parse('flags --yes -- --name x -y')).toMatchObject({ args: { yes: true }, positionals: ['--name', 'x', '-y'] });
    });

    it('quoted words with spaces stay one word', () => {
        expect(parse(`flags --name "big dog" 'a b'`)).toMatchObject({ args: { name: 'big dog' }, positionals: ['a b'], value: 'a b' });
    });

    it('sub-command words after a flag are positionals', () => {
        expect(parse('flags --name x sub')).toMatchObject({ chain: [], args: { name: 'x' }, positionals: ['sub'] });
        expect(parse('flags --yes sub')).toMatchObject({ chain: [], positionals: ['sub'] });
        expect(parse('flags sub --force')).toMatchObject({ chain: ['sub'] });
    });
});
