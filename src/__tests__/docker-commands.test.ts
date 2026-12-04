/**
 * The `docker` terminal commands beyond the transcripts: confirmations (interactive answers, `--yes`, `-y`), streaming
 * (`logs --follow`, `stats --watch`, `system events --follow`), `--json` equal to the routes' answers, the audit entries
 * a command writes, permissions through `/execute`, and the root command.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { CliStreamingOutput, runCliOutputMethod, splitShellWords, commandMatches, type CliProcessCommand, type ICliCommandProcessor } from '@qodalis/cli-server-abstractions';
import { DOCKER, startDocker, until, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { protect, runCommand, runInteractive } from './command-test-helpers';

const harnesses: DockerHarness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(options: DockerHarnessOptions = {}) {
    const h = await startDocker(options);
    harnesses.push(h);
    return h;
}

/** Runs a command as a streaming terminal does (`interactive`), with an abort signal; returns the blocks as they are written. */
function stream(h: DockerHarness, line: string) {
    const [name, ...words] = splitShellWords(line);
    const chainCommands: string[] = [];
    const positionals: string[] = [];
    const args: Record<string, unknown> = {};
    let processor: ICliCommandProcessor | undefined = h.cli.registry.findProcessor(name);
    for (const w of words) {
        const flag = /^--([A-Za-z][\w-]*)$/.exec(w);
        if (flag) {
            args[flag[1]] = true;
            continue;
        }
        const sub = positionals.length === 0 ? processor?.processors?.find((p) => commandMatches(p, w)) : undefined;
        if (sub) {
            chainCommands.push(w);
            processor = sub;
        } else positionals.push(w);
    }
    const command = { command: name, chainCommands, rawCommand: line, positionals, args, interactive: true } as CliProcessCommand;
    const blocks: any[] = [];
    const out = new CliStreamingOutput((b) => blocks.push(b), { version: 2, command });
    const controller = new AbortController();
    const target = processor!;
    const done = runCliOutputMethod(() => target.handleOutputAsync!(command, out, controller.signal), out);
    return { blocks, controller, done };
}

describe('docker commands: confirmations', () => {
    it('an interactive terminal is asked, and a yes runs it', async () => {
        const h = await start();
        const r = await runInteractive(h.cli, 'docker rm worker', () => ({ value: true }));
        expect(r.prompts).toEqual([{ id: expect.any(String), kind: 'confirm', message: 'Remove container worker?', default: undefined }]);
        expect(r.plain).toBe('worker: removed');
        expect(r.exitCode).toBe(0);
        expect(h.engine.calls('DELETE', '/containers/')).toHaveLength(1);
    });

    it.each([
        ['docker rm worker', 'Not removed.', '/containers/'],
        ['docker rmi busybox:musl', 'Not removed.', '/images/'],
        ['docker images prune', 'Nothing removed.', '/images/prune'],
        ['docker images prune --all', 'Nothing removed.', '/images/prune'],
        ['docker stacks down jobs', 'Not removed.', '/containers/'],
        ['docker volumes rm old_data', 'Not removed.', '/volumes/'],
        ['docker volumes prune', 'Nothing removed.', '/volumes/prune'],
        ['docker networks rm backnet', 'Not removed.', '/networks/'],
        ['docker networks prune', 'Nothing removed.', '/networks/prune'],
    ])('%s: a no (or a cancel) changes nothing and says "%s"', async (line, text, prefix) => {
        for (const answer of [{ value: false }, { cancelled: true as const }]) {
            const h = await start();
            const r = await runInteractive(h.cli, line, () => answer);
            expect(r.plain).toBe(text);
            expect(r.exitCode).toBe(0);
            expect(h.engine.requests.filter((x) => x.method !== 'GET' && x.path.startsWith(prefix))).toHaveLength(0);
        }
    });

    it('--yes and -y answer without asking', async () => {
        const h = await start();
        const a = await runInteractive(h.cli, 'docker rm worker --yes', () => ({ cancelled: true }));
        expect(a.prompts).toEqual([]);
        expect(a.plain).toBe('worker: removed');
        const b = await runInteractive(h.cli, 'docker volumes rm old_data -y', () => ({ cancelled: true }));
        expect(b.prompts).toEqual([]);
        expect(b.plain).toBe('old_data: removed');
    });

    it('a request that cannot answer (/execute) ends with the error and exit 1, nothing changed', async () => {
        const h = await start();
        const r = await runCommand(h.cli, 'docker volumes prune');
        expect(r.exitCode).toBe(1);
        expect(r.plain).toBe('This command needs an answer (Remove every unused volume?). Run it in an interactive terminal, or pass --yes');
        expect(h.engine.requests.filter((x) => x.method === 'POST')).toHaveLength(0);
    });

    it('read-only is refused before asking', async () => {
        const h = await start({ settings: { readOnly: true } });
        const r = await runInteractive(h.cli, 'docker rm worker', () => ({ value: true }));
        expect(r.prompts).toEqual([]);
        expect(r.plain).toBe('Error: the Docker plugin is read-only');
        expect(r.exitCode).toBe(1);
    });
});

describe('docker commands: output', () => {
    it('--json prints the route\'s answer, indented by 2, as one text block', async () => {
        const h = await start();
        const pairs: Array<[string, string]> = [
            ['docker ps --all --json', '/containers'], ['docker images --json', '/images'], ['docker stacks --json', '/stacks'], ['docker volumes --json', '/volumes'], ['docker networks --json', '/networks'],
            ['docker system info --json', '/info'], ['docker system df --json', '/df'], ['docker inspect web --json', '/containers/web'], ['docker stats web --json', '/stats?ids=web'], ['docker volumes inspect old_data --json', '/volumes/old_data'],
        ];
        for (const [line, path] of pairs) {
            const cmd = await runCommand(h.cli, line, undefined, { outputVersion: 2 });
            const rest = await request(h.cli.app).get(`${DOCKER}${path}`);
            expect(cmd.body.outputs).toHaveLength(1);
            expect(cmd.body.outputs[0].type).toBe('text');
            expect(cmd.body.outputs[0].value, line).toBe(JSON.stringify(rest.body, null, 2));
        }
    });

    it('ps is a typed table: status tones for state and health, a row opens the container', async () => {
        const h = await start();
        const table = (await runCommand(h.cli, 'docker ps', undefined, { outputVersion: 2 })).body.outputs[0];
        expect(table.columns.map((c: any) => [c.title, c.type])).toEqual([['Name', 'text'], ['Image', 'text'], ['State', 'status'], ['Status', 'text'], ['Health', 'status'], ['Ports', 'text'], ['Stack', 'text']]);
        expect(table.columns[2].tones).toEqual({ running: 'success', paused: 'warning', restarting: 'warning', removing: 'warning', created: 'muted', exited: 'muted', dead: 'error' });
        expect(table.columns[4].tones).toEqual({ healthy: 'success', unhealthy: 'error', starting: 'warning' });
        expect(table.rowCommands[0]).toBe('docker inspect cache');
        expect(table.rows.find((r: any[]) => r[0] === 'web')[5]).toBe('8080->80/tcp');
    });

    it('exec: stdout, then stderr warning-toned; the command\'s exit code; a long output is flagged', async () => {
        const h = await start();
        const r = await runCommand(h.cli, 'docker exec web echo hi', undefined, { outputVersion: 2 });
        expect(r.body.outputs).toEqual([{ type: 'text', value: 'hello from the container' }, { type: 'text', value: 'warning: demo', style: 'warning' }]);
        const big = await runCommand(h.cli, 'docker exec web yes', undefined, { outputVersion: 2 });
        expect(big.body.outputs.at(-1).value).toBe('The output was cut at 1 MB.');
    });

    it('the root command lists the hosts, the default host and the sub-commands', async () => {
        const h = await start({ settings: { readOnly: true } });
        const r = await runCommand(h.cli, 'docker', undefined, { outputVersion: 2 });
        expect(r.body.outputs.map((o: any) => o.type)).toEqual(['heading', 'table', 'key-value', 'heading', 'table']);
        expect(r.body.outputs[2].entries).toContainEqual({ key: 'Mode', value: 'read only' });
        expect(r.body.outputs[4].rows.map((row: string[]) => row[0])).toContain('stacks');
    });

    it('without an endpoint the root says no host is configured', async () => {
        const h = await start({ settings: { endpoint: '' } });
        const r = await runCommand(h.cli, 'docker', undefined, { outputVersion: 2 });
        expect(r.body.outputs[1]).toMatchObject({ type: 'text', style: 'warning' });
        expect((await runCommand(h.cli, 'docker ps')).plain).toBe('Error: unknown Docker host: local');
    });
});

describe('docker commands: streaming', () => {
    it('logs --follow prints the tail, then new lines as they come, until aborted (exit 0)', async () => {
        const h = await start();
        const run = stream(h, 'docker logs web --follow');
        await until(() => run.blocks.length > 0);
        h.engine.pushLog('web', 'stdout', 'a fresh line');
        h.engine.pushLog('web', 'stderr', 'a fresh problem');
        await until(() => run.blocks.some((b) => b.value === 'a fresh problem'));
        expect(run.blocks.find((b) => b.value === 'a fresh line')).toMatchObject({ type: 'text' });
        expect(run.blocks.find((b) => b.value === 'a fresh problem').style).toBe('warning');
        run.controller.abort();
        expect(await run.done).toBe(0);
    });

    it('stats --watch replaces the same table (id) every 2 s until aborted', async () => {
        const h = await start();
        const run = stream(h, 'docker stats web --watch');
        await until(() => run.blocks.filter((b) => b.type === 'table').length >= 2, 6000);
        const tables = run.blocks.filter((b) => b.type === 'table');
        expect(new Set(tables.map((t) => t.id))).toEqual(new Set(['docker-stats']));
        run.controller.abort();
        expect(await run.done).toBe(0);
    }, 10_000);

    it('system events --follow prints the recent events, then those that arrive', async () => {
        const h = await start();
        const run = stream(h, 'docker system events --follow');
        await until(() => h.engine.calls('GET', '/events').length >= 2);
        h.engine.pushEvent({ Type: 'container', Action: 'start', Actor: { ID: 'abc123abc123abc123', Attributes: { name: 'newbie' } }, time: 1796000000 });
        await until(() => run.blocks.some((b) => b.type === 'table' && b.rows.some((r: any[]) => r[3] === 'newbie')));
        run.controller.abort();
        expect(await run.done).toBe(0);
    });
});

describe('docker commands: audit, identity and permissions', () => {
    it('a command that changes something writes the same audit entry as the route, with the signed-in user', async () => {
        const h = await start();
        const { plugin, tokens } = await protect(h.cli, { ops: ['commands:execute', 'docker:read', 'docker:manage', 'docker:exec', 'docker:admin'] });
        disposables.push(() => plugin.dispose());
        expect((await runCommand(h.cli, 'docker restart web', tokens.ops)).plain).toBe('web: restarted');
        expect(h.audit).toHaveLength(1);
        expect(h.audit[0]).toMatchObject({
            event: 'docker.container.restart', username: 'ops', actor: 'ops', target: 'docker:local/container/web', properties: { host: 'local', container: 'web' },
        });
        expect((await runCommand(h.cli, 'docker exec web "id -un"', tokens.ops)).plain).toBe('root');
        expect(h.audit[1]).toMatchObject({ event: 'docker.exec.run', username: 'ops', properties: { command: ['id', '-un'], exitCode: 0 } });
        expect(JSON.stringify(h.audit[1])).not.toContain('"stdout"');
    });

    it('exec: an interactive session is a session block (sessions: true), an error otherwise; capabilities say sessions', async () => {
        const h = await start();
        const caps = await request(h.cli.app).get('/api/v1/qcli/capabilities');
        expect(caps.body.sessions).toBe(true);
        const send = (body: object) => request(h.cli.app).post('/api/v1/qcli/execute').send({ command: 'docker', chainCommands: ['exec'], outputVersion: 2, ...body });
        const without = await send({ rawCommand: 'docker exec web', positionals: ['web'], args: {} });
        expect(without.body.exitCode).toBe(1);
        expect(without.body.outputs[0].value).toContain('interactive session');
        const withSessions = await send({ rawCommand: 'docker exec web', positionals: ['web'], args: {}, sessions: true });
        expect(withSessions.body.outputs).toEqual([{ type: 'session', path: '/ws/v1/qcli/docker/exec', params: { host: 'local', container: 'web' }, title: 'web' }]);
        // -it swallowed the container: the words are read again from the raw command line
        const it = await send({ rawCommand: 'docker exec -it web sh', positionals: ['sh'], args: { it: 'web' }, sessions: true });
        expect(it.body.outputs[0]).toMatchObject({ type: 'session', params: { container: 'web', cmd: 'sh' } });
        // a stopped container and read-only mode are refused before any session block
        const stopped = await send({ rawCommand: 'docker exec worker', positionals: ['worker'], args: {}, sessions: true });
        expect(stopped.body.exitCode).toBe(1);
        expect(stopped.body.outputs[0].value).toBe('Error: container worker is not running');
        // v1 downgrade: text
        const v1 = await send({ rawCommand: 'docker exec web', positionals: ['web'], args: {}, sessions: true, outputVersion: 1 });
        expect(JSON.stringify(v1.body.outputs)).toContain('Interactive session');
    });

    describe('docker exec: options before the container, the command after it verbatim', () => {
        const exec = async (h: DockerHarness, line: string) => {
            const r = await runCommand(h.cli, line, undefined, { outputVersion: 2 });
            return { exitCode: r.exitCode, text: r.body.outputs.map((o: any) => o.value ?? o).join('\n') };
        };
        const lastCmd = (h: DockerHarness) => h.engine.calls('POST', '/containers/').at(-1)!.body.Cmd;

        it('keeps the flags of the command: uname -a, ls -la /, sh -c "echo a; exit 3"', async () => {
            const h = await start();
            expect((await exec(h, 'docker exec web uname -a')).text).toBe('Linux web 6.1.0 #1 SMP x86_64 GNU/Linux');
            expect(lastCmd(h)).toEqual(['uname', '-a']);
            expect((await exec(h, 'docker exec web ls -la /')).text).toBe('total 0');
            expect(lastCmd(h)).toEqual(['ls', '-la', '/']);
            expect(await exec(h, 'docker exec web sh -c "echo a; exit 3"')).toEqual({ exitCode: 3, text: 'a' });
            expect(lastCmd(h)).toEqual(['sh', '-c', 'echo a; exit 3']);
        });

        it('--host (and any option) after the container belongs to the command; before it, it is ours', async () => {
            const h = await start();
            expect((await exec(h, 'docker exec web echo --host remote')).text).toBe('--host remote');
            expect(lastCmd(h)).toEqual(['echo', '--host', 'remote']);
            expect((await exec(h, 'docker exec --host nope web ls')).text).toBe('Error: unknown Docker host: nope');
            expect((await exec(h, 'docker exec -u root --workdir /tmp web id -un')).text).toBe('root');
            const create = h.engine.calls('POST', '/containers/').at(-1)!.body;
            expect(create).toMatchObject({ Cmd: ['id', '-un'], User: 'root', WorkingDir: '/tmp' });
            expect((await exec(h, 'docker exec --timeout=0 web ls')).text).toBe('Error: --timeout must be a whole number from 1 to 300');
            expect((await exec(h, 'docker exec --timeout 1 web "sleep 60"')).text).toBe('Error: the command did not finish in 1 s');
        });

        it('the session block carries the command verbatim: -it web sh -c "echo a; exit 3"', async () => {
            const h = await start();
            const send = (line: string) => request(h.cli.app).post('/api/v1/qcli/execute').send({ command: 'docker', chainCommands: ['exec'], rawCommand: line, positionals: [], args: { it: 'web', c: 'echo a; exit 3' }, outputVersion: 2, sessions: true });
            const res = await send('docker exec -it web sh -c "echo a; exit 3"');
            const block = res.body.outputs[0];
            expect(block).toMatchObject({ type: 'session', params: { container: 'web', cmd: 'sh "-c" "echo a; exit 3"' } });
            // the socket splits it back into exactly the words that were typed
            const { splitShellWords } = await import('@qodalis/cli-server-abstractions');
            expect(splitShellWords(block.params.cmd)).toEqual(['sh', '-c', 'echo a; exit 3']);
        });
    });

    it('permissions are enforced through /execute: the root needs docker:read, a sub-command adds its own', async () => {
        const h = await start();
        const { plugin, tokens } = await protect(h.cli, {
            none: ['commands:execute'],
            reader: ['commands:execute', 'docker:read'],
            manager: ['commands:execute', 'docker:read', 'docker:manage'],
            admin: ['commands:execute', 'docker:read', 'docker:admin'],
            exec: ['commands:execute', 'docker:read', 'docker:exec'],
        });
        disposables.push(() => plugin.dispose());
        const status = async (line: string, role: string) => (await runCommand(h.cli, line, tokens[role])).status;
        expect(await status('docker ps', 'none')).toBe(403);
        expect(await status('docker ps', 'reader')).toBe(200);
        expect(await status('docker stop web', 'reader')).toBe(403);
        expect(await status('docker stop web', 'manager')).toBe(200);
        expect(await status('docker pull busybox:musl', 'manager')).toBe(200);
        expect(await status('docker rm worker --yes', 'manager')).toBe(403);
        expect(await status('docker rm worker --yes', 'admin')).toBe(200);
        expect(await status('docker exec web ls', 'admin')).toBe(403);
        expect(await status('docker exec web ls', 'exec')).toBe(200);
        expect(await status('docker stacks down jobs --yes', 'manager')).toBe(403);
        expect(await status('docker stacks start jobs', 'manager')).toBe(200);
        expect(await status('docker volumes create x', 'manager')).toBe(403);
        expect(await status('docker images prune --yes', 'reader')).toBe(403);
    });
});
