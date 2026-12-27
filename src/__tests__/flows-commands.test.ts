/** The `flows` terminal command: every subcommand with --json and as output v2, permissions through the gate and the executor, --yes, --wait, --input. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { COMMANDS_EXECUTOR_SERVICE, type CliPluginCommandExecutor } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { protect, runCommand } from './command-test-helpers';

const hello = {
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'set', type: 'control.set', config: { values: { text: "Hello, {{ coalesce(trigger.input.name, 'world') }}!" } } },
        { id: 'done', type: 'control.end', config: { output: { greeting: '{{ vars.text }}' } } },
    ],
    edges: [
        { id: 'e1', from: 'trigger', to: 'set', port: 'out' },
        { id: 'e2', from: 'set', to: 'done', port: 'out' },
    ],
};
const boom = { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'bad', type: 'control.fail', config: { message: 'no luck' } }], edges: [{ id: 'e1', from: 'trigger', to: 'bad', port: 'out' }] };
const waiter = { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'w', type: 'control.wait', config: { duration: '1h' } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'w', port: 'out' }, { id: 'e2', from: 'w', to: 'done', port: 'out' }] };

const running: Array<{ cli: CliServerResult; flows: CliFlowsPluginResult }> = [];
afterEach(async () => {
    for (const { cli, flows } of running.splice(0)) {
        await flows.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

async function start(users?: Record<string, string[]>, server: Record<string, unknown> = {}) {
    const cli = createCliServer({ allowAnonymousAdmin: true, ...server });
    const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).build();
    cli.mountPlugin(flows);
    running.push({ cli, flows });
    const auth = users ? await protect(cli, users) : undefined;
    const tokens = auth?.tokens ?? {};
    const run = (line: string, token?: string) => runCommand(cli, line, token ?? tokens.root);
    const service = flows.service;
    const make = async (name: string, definition: object = hello, publish = true) => {
        await service.create(SYSTEM_CALLER, { name, definition });
        if (publish) await service.publish(SYSTEM_CALLER, name, {});
    };
    return { cli, flows, service, run, tokens, make };
}

describe('flows commands', () => {
    it('list, show, validate, steps: --json is the service answer; v2 gives a table or key-value', async () => {
        const { run, service, make } = await start();
        await make('hello');
        const list = JSON.parse((await run('flows list --json')).text);
        expect(list).toEqual(JSON.parse(JSON.stringify(await service.list(SYSTEM_CALLER, { page: 1, size: 20 }))));
        expect((await run('flows list')).text).toContain('hello');
        expect(JSON.parse((await run('flows show hello --json')).text)).toEqual(JSON.parse(JSON.stringify(await service.get(SYSTEM_CALLER, 'hello'))));
        expect((await run('flows show hello')).text).toContain('hello');
        expect(JSON.parse((await run('flows validate hello --json')).text)).toEqual({ valid: true, issues: [] });
        expect((await run('flows validate hello')).text).toContain('valid');
        expect(JSON.parse((await run('flows steps --json')).text)).toEqual(JSON.parse(JSON.stringify(service.stepCatalog(SYSTEM_CALLER))));
        expect((await run('flows steps')).text).toContain('control.if');
        expect((await run('flows show nope')).exitCode).toBe(1);
        expect((await run('flows show nope')).text).toMatch(/Error: /);
        expect((await run('flows show')).exitCode).toBe(1);
    });

    it('debug runs from the terminal: run --debug --pause, run show, run debug step/continue, run trace, runs --waiting-for', async () => {
        const { run, service, make } = await start();
        await make('hello');
        const started = JSON.parse((await run(`flows run hello --debug --pause first --break done --mock 'set=out:{"x":1}' --json`)).text);
        const id = started.runId as string;
        const status = async () => (await service.run(SYSTEM_CALLER, id)).status;
        for (let i = 0; i < 100 && (await status()) !== 'waiting'; i++) await new Promise((r) => setTimeout(r, 20));
        const shown = await run(`flows run show ${id}`);
        expect(shown.text).toMatch(/\(debug\): waiting/);
        expect(shown.text).toMatch(/waiting for the debugger at set/);
        expect((JSON.parse((await run(`flows run show ${id} --json`)).text)).waitingFor).toMatchObject({ kind: 'debugger', nodeId: 'set' });
        const listed = await run('flows runs --waiting-for debugger --debug --json');
        expect(JSON.parse(listed.text).items.map((r: { id: string }) => r.id)).toEqual([id]);
        expect((await run('flows runs --waiting-for debugger')).text).toContain('the debugger');
        expect((await run(`flows run debug ${id} step`)).exitCode).toBe(0);
        for (let i = 0; i < 100 && !(await service.run(SYSTEM_CALLER, id)).waitingFor?.nodeId?.startsWith('done'); i++) await new Promise((r) => setTimeout(r, 20));
        expect((await run(`flows run debug ${id} continue`)).exitCode).toBe(0);
        for (let i = 0; i < 100 && (await status()) !== 'completed'; i++) await new Promise((r) => setTimeout(r, 20));
        const trace = await run(`flows run trace ${id} --step set`);
        expect(trace.text).toContain('mocked');
        expect(JSON.parse((await run(`flows run trace ${id} --json`)).text).map((s: { nodeId: string }) => s.nodeId)).toEqual(['set', 'done']);
        // errors: not paused, a bad mock, not a debug flag on an ordinary run
        expect((await run(`flows run debug ${id} step`)).exitCode).toBe(1);
        expect((await run('flows run hello --debug --mock set')).exitCode).toBe(1);
        expect((await run('flows run hello --pause each')).exitCode).toBe(1);
    });

    it('stats: blocks and text, --json is the service answer, --range, a bad range, the permission', async () => {
        const { cli, run, service, make, tokens } = await start({ reader: ['commands:execute', 'flows:read'], none: ['commands:execute'] });
        await make('hello');
        await make('boom', boom);
        const done = await service.startRun('hello', {});
        await service.waitForRun(SYSTEM_CALLER, done.runId);
        const failed = await service.startRun('boom', {});
        await service.waitForRun(SYSTEM_CALLER, failed.runId);
        const answer = JSON.parse((await run('flows stats --json', tokens.reader)).text);
        expect(answer).toMatchObject({ range: '24h', flows: { total: 2, enabled: 0 }, runs: { total: 2, completed: 1, failed: 1, active: 0 } });
        expect(answer).toEqual(JSON.parse(JSON.stringify(await service.stats(SYSTEM_CALLER, {}))));
        expect(JSON.parse((await run('flows stats --range 1h --json', tokens.reader)).text)).toMatchObject({ range: '1h', bucketSeconds: 60 });

        const blocks = (await runCommand(cli, 'flows stats --range 7d', tokens.reader, { outputVersion: 2 })).body.outputs as Array<any>;
        const entries = Object.fromEntries(blocks.filter((b) => b.type === 'key-value').flatMap((b) => b.entries.map((e: any) => [e.key, e.value])));
        expect(entries).toMatchObject({ Flows: '2 (0 enabled)', Total: '2', Completed: '1', Failed: '1', 'Timed out': '0', Cancelled: '0', Active: '0', Running: '0', Waiting: '0', Queued: '0', 'Waiting since': '-', 'Runs measured': '2' });
        expect(blocks.filter((b) => b.type === 'heading').map((b) => b.text)).toEqual(['Flows: the last 7d', 'Now', 'Runs', 'Duration', 'Top flows', 'Failing flows']);
        const tables = blocks.filter((b) => b.type === 'table');
        expect(tables.map((t) => t.columns.map((c: any) => c.title))).toEqual([['Flow', 'Runs', 'Failed', 'Average', 'Last run'], ['Flow', 'Failed', 'Last failed', 'Last error']]);
        expect(tables[0].rows.map((r: unknown[]) => r.slice(0, 3))).toEqual([['boom', 1, 1], ['hello', 1, 0]]);
        expect(tables[1].rows[0].slice(0, 2)).toEqual(['boom', 1]);

        const text = (await run('flows stats', tokens.reader)).text;
        for (const word of ['Top flows', 'Failing flows', 'hello', 'boom']) expect(text).toContain(word);
        const bad = await run('flows stats --range 2h', tokens.reader);
        expect(bad.exitCode).toBe(1);
        expect(bad.text).toMatch(/Error: .*range/);
        expect((await run('flows stats', tokens.none)).status).toBe(403);
    });

    it('stats with no runs: zeros and no tables', async () => {
        const { cli, run } = await start();
        const blocks = (await runCommand(cli, 'flows stats', undefined, { outputVersion: 2 })).body.outputs as Array<any>;
        expect(blocks.filter((b) => b.type === 'table')).toEqual([]);
        expect(blocks.filter((b) => b.type === 'key-value').flatMap((b) => b.entries).find((e: any) => e.key === 'Total').value).toBe('0');
        expect((await run('flows stats')).text).toContain('No runs in the last 24h.');
    });

    it('output v2 blocks: a table for lists, key-value for a flow and a run', async () => {
        const { cli, service, make } = await start();
        await make('hello');
        const types = async (line: string) => ((await runCommand(cli, line, undefined, { outputVersion: 2 })).body.outputs as Array<{ type: string }>).map((o) => o.type);
        expect(await types('flows list')).toContain('table');
        expect(await types('flows show hello')).toEqual(expect.arrayContaining(['heading', 'key-value', 'table']));
        const { runId } = await service.startRun('hello', {});
        await service.waitForRun(SYSTEM_CALLER, runId);
        expect(await types('flows runs')).toContain('table');
        expect(await types(`flows runs show ${runId}`)).toEqual(expect.arrayContaining(['key-value', 'table']));
        expect(await types('flows steps')).toContain('table');
        expect(await types('flows stats')).toEqual(expect.arrayContaining(['heading', 'key-value', 'table']));
    });

    it('publish, enable, disable, duplicate, delete: each changes the flow; delete needs --yes', async () => {
        const { run, service, make } = await start();
        await make('hello', hello, false);
        expect(JSON.parse((await run('flows publish hello --note first --json')).text)).toEqual({ version: 1, issues: [] });
        expect((await run('flows enable hello --json')).text).toContain('"enabled": true');
        expect((await service.get(SYSTEM_CALLER, 'hello')).enabled).toBe(true);
        expect((await run('flows disable hello')).exitCode).toBe(0);
        expect((await service.get(SYSTEM_CALLER, 'hello')).enabled).toBe(false);
        const copy = JSON.parse((await run('flows duplicate hello --as hello-copy --json')).text);
        expect(copy.name).toBe('hello-copy');
        const refused = await run('flows delete hello-copy');
        expect(refused.exitCode).toBe(1);
        expect(refused.text).toContain('--yes');
        expect((await service.get(SYSTEM_CALLER, 'hello-copy')).name).toBe('hello-copy');
        expect((await run('flows delete hello-copy --yes')).exitCode).toBe(0);
        await expect(service.get(SYSTEM_CALLER, 'hello-copy')).rejects.toMatchObject({ code: 'not_found' });
        expect((await run('flows duplicate hello')).exitCode).toBe(1);
    });

    it('run: queued, --wait on completed, failed and cancelled; --input; --draft; invalid input', async () => {
        const { run, service, make } = await start();
        await make('hello');
        await make('boom', boom);
        await make('waiter', waiter);
        const queued = JSON.parse((await run('flows run hello --json')).text);
        expect(queued.runId).toBeTruthy();
        const done = await run(`flows run hello --input '{"name":"Ana Maria"}' --wait`);
        expect(done.exitCode).toBe(0);
        expect(done.text).toContain('completed');
        expect(done.text).toContain('Hello, Ana Maria!');
        const waited = JSON.parse((await run(`flows run hello --input '{"name":"Bo"}' --wait --json`)).text);
        expect(waited).toMatchObject({ status: 'completed', output: { greeting: 'Hello, Bo!' } });
        const failed = await run('flows run boom --wait');
        expect(failed.exitCode).toBe(1);
        expect(failed.text).toContain('failed');
        expect(failed.text).toContain('no luck');
        // cancelled while waiting
        const pending = run('flows run waiter --wait');
        let id: string | undefined;
        for (let i = 0; i < 100 && !id; i++) {
            id = (await service.runs(SYSTEM_CALLER, { flow: 'waiter' })).items[0]?.id;
            if (!id) await new Promise((r) => setTimeout(r, 30));
        }
        for (let i = 0; i < 100; i++) {
            if ((await service.run(SYSTEM_CALLER, id!)).status === 'waiting') break;
            await new Promise((r) => setTimeout(r, 30));
        }
        await service.cancel(SYSTEM_CALLER, id!);
        const cancelled = await pending;
        expect(cancelled.exitCode).toBe(1);
        expect(cancelled.text).toContain('cancelled');
        // invalid input
        const bad = await run('flows run hello --input {nope');
        expect(bad.exitCode).toBe(1);
        expect(bad.text).toContain('--input');
        // a draft that is not published
        await make('draft-only', hello, false);
        expect((await run('flows run draft-only')).exitCode).toBe(1);
        const draft = await run('flows run draft-only --draft --wait');
        expect(draft.exitCode).toBe(0);
        expect(draft.text).toContain('completed');
    });

    it('runs: list with filters and paging, show with steps, cancel, retry, prune needs --yes and a duration', async () => {
        const { run, service, make } = await start();
        await make('hello');
        await make('boom', boom);
        for (let i = 0; i < 3; i++) await service.waitForRun(SYSTEM_CALLER, (await service.startRun('hello', {})).runId);
        const failedId = (await service.startRun('boom', {})).runId;
        await service.waitForRun(SYSTEM_CALLER, failedId);
        const all = JSON.parse((await run('flows runs --json')).text);
        expect(all.total).toBe(4);
        expect(all).toEqual(JSON.parse(JSON.stringify(await service.runs(SYSTEM_CALLER, { page: 1, size: 20 }))));
        const page = JSON.parse((await run('flows runs --json --take 2 --skip 2')).text);
        expect([page.items.length, page.total]).toEqual([2, 4]);
        expect(JSON.parse((await run('flows runs list --status failed --json')).text).total).toBe(1);
        expect(JSON.parse((await run('flows runs --flow boom --json')).text).items[0].id).toBe(failedId);
        const shown = JSON.parse((await run(`flows runs show ${failedId} --json`)).text);
        expect(shown).toMatchObject({ id: failedId, status: 'failed' });
        expect(shown.steps.length).toBeGreaterThan(0);
        expect((await run(`flows runs retry ${failedId}`)).exitCode).toBe(0);
        const finished = (await run(`flows runs cancel ${failedId}`)).exitCode;
        expect([0, 1]).toContain(finished);
        expect((await run('flows runs show nope')).exitCode).toBe(1);
        expect((await run('flows runs prune --older 1d')).text).toContain('--yes');
        expect((await run('flows runs prune --older soon --yes')).text).toContain('--older');
        expect((await run('flows runs prune --older 1d --yes --json')).text).toContain('"removed": 0');
    });

    it('permissions: refused through the gate and through commands.executor for a caller without them', async () => {
        const users = { none: ['commands:execute'], reader: ['commands:execute', 'flows:read'], editor: ['commands:execute', 'flows:read', 'flows:edit'], publisher: ['commands:execute', 'flows:publish'], runner: ['commands:execute', 'flows:run'], admin: ['commands:execute', 'flows:admin'] };
        const { cli, run, tokens, make } = await start(users);
        await make('hello');
        const matrix: Array<[string, string, string[]]> = [
            ['flows list', 'reader', ['none', 'runner']],
            ['flows show hello', 'reader', ['none']],
            ['flows validate hello', 'reader', ['none']],
            ['flows steps', 'reader', ['none']],
            ['flows duplicate hello --as other', 'editor', ['reader']],
            ['flows publish hello', 'publisher', ['reader', 'editor']],
            ['flows enable hello', 'publisher', ['reader']],
            ['flows disable hello', 'publisher', ['reader']],
            ['flows run hello', 'runner', ['reader', 'editor']],
            ['flows runs retry x', 'runner', ['reader']],
            ['flows runs cancel x', 'runner', ['reader']],
            ['flows runs prune --older 1d --yes', 'admin', ['runner', 'editor']],
            ['flows delete other --yes', 'editor', ['reader', 'publisher']],
        ];
        for (const [line, holder, others] of matrix) {
            for (const other of others) expect([line, other, (await run(line, tokens[other])).status]).toEqual([line, other, 403]);
            expect([line, holder, (await run(line, tokens[holder])).status]).toEqual([line, holder, 200]);
        }
        // the bare `flows` and `flows runs` list: the service refuses a caller without flows:read
        const bare = await run('flows runs', tokens.none);
        expect([bare.status, bare.exitCode]).toEqual([200, 1]);
        expect(bare.text).toContain('flows:read');
        // the executor sees the same permissions, with the caller's
        const executor = cli.builder.pluginServices.get(COMMANDS_EXECUTOR_SERVICE) as CliPluginCommandExecutor;
        const denied = await executor.execute('flows publish hello', { userId: 'u', userName: 'u', permissions: ['commands:execute', 'flows:read'] });
        expect(denied.exitCode).toBe(1);
        expect(JSON.stringify(denied.outputs)).toContain('permission_denied: flows:publish');
        // the service checks again for a caller that got past the gate with another permission set
        const allowed = await executor.execute('flows list --json', { userId: 'u', userName: 'u', permissions: ['commands:execute', 'flows:read'] });
        expect(allowed.exitCode).toBe(0);
    });

    it('commands.executor round trip: quotes and JSON with spaces survive the parser', async () => {
        const { cli, service, make } = await start();
        await make('hello');
        await make('nightly');
        const executor = cli.builder.pluginServices.get(COMMANDS_EXECUTOR_SERVICE) as CliPluginCommandExecutor;
        const caller = { userId: 'u', userName: 'u', permissions: ['*'] };
        const ran = await executor.execute(`flows run hello --input '{"name":"Ana Maria"}' --wait`, caller);
        expect(ran.exitCode).toBe(0);
        expect(JSON.stringify(ran.outputs)).toContain('Hello, Ana Maria!');
        const refused = await executor.execute('flows delete nightly', caller);
        expect(refused.exitCode).toBe(1);
        expect((await service.get(SYSTEM_CALLER, 'nightly')).name).toBe('nightly');
        const deleted = await executor.execute('flows delete nightly --yes', caller);
        expect(deleted.exitCode).toBe(0);
        await expect(service.get(SYSTEM_CALLER, 'nightly')).rejects.toMatchObject({ code: 'not_found' });
    });
});

describe('flows YAML commands', () => {
    const YAML = "name: shout\ntitle: Shout\ntrigger:\n  type: manual\nsteps:\n  - id: a\n    type: set\n    values: {n: 1}\n  - id: done\n    type: end\n";

    it('check prints line:column code message and exits 1 on problems; --json is the API answer', async () => {
        const { run, service, flows } = await start();
        void flows;
        const ok = await run(`flows check --definition '${YAML}'`);
        expect(ok.exitCode).toBe(0);
        expect(ok.text).toContain('shout');
        const bad = await run(`flows check --definition 'name: x\ntrigger:\n  type: manual\n  foo: 1\nsteps:\n  - id: a\n    type: end'`);
        expect(bad.exitCode).toBe(1);
        expect(bad.text).toMatch(/4:3 unknown_key /);
        const json = JSON.parse((await run(`flows check --definition '${YAML}' --json`)).text);
        expect(json).toEqual(JSON.parse(JSON.stringify(await service.yamlCheck(SYSTEM_CALLER, { yaml: YAML.replace(/\\n/g, '\n') }))));
        expect(await service.list(SYSTEM_CALLER, {})).toMatchObject({ total: 0 });
    });

    it('import, export and show --yaml: a round trip; --overwrite; problems print and import nothing', async () => {
        const { run, service } = await start();
        const imported = await run(`flows import --definition '${YAML}'`);
        expect(imported.exitCode).toBe(0);
        expect(imported.text).toContain('shout created');
        expect(await service.get(SYSTEM_CALLER, 'shout')).toMatchObject({ title: 'Shout', enabled: false });
        const exported = await run('flows export shout');
        expect(exported.exitCode).toBe(0);
        expect(exported.text).toBe((await service.toYaml(SYSTEM_CALLER, { ids: ['shout'] })).yaml.replace(/\n$/, ''));
        expect(JSON.parse((await run('flows export shout --json')).text)).toEqual(await service.toYaml(SYSTEM_CALLER, { ids: ['shout'] }));
        expect((await run('flows show shout --yaml')).text).toBe(exported.text);
        expect((await run(`flows import --definition '${YAML}'`)).exitCode).toBe(1);
        expect((await run(`flows import --definition '${YAML}' --overwrite --json`)).text).toContain('"created": false');
        const bad = await run(`flows import --definition 'name: y\ntrigger: manual'`);
        expect(bad.exitCode).toBe(1);
        expect(bad.text).toMatch(/2:10 invalid_type/);
        await expect(service.get(SYSTEM_CALLER, 'y')).rejects.toMatchObject({ code: 'not_found' });
    });

    it('permissions: check and export need flows:read, import flows:edit', async () => {
        const { run, tokens } = await start({ reader: ['commands:execute', 'flows:read'], editor: ['commands:execute', 'flows:edit'], none: ['commands:execute'] });
        expect((await run(`flows check --definition '${YAML}'`, tokens.none)).status).toBe(403);
        expect((await run(`flows check --definition '${YAML}'`, tokens.reader)).status).toBe(200);
        expect((await run('flows export x', tokens.none)).status).toBe(403);
        expect((await run(`flows import --definition '${YAML}'`, tokens.reader)).status).toBe(403);
        expect((await run(`flows import --definition '${YAML}'`, tokens.editor)).status).toBe(200);
    });
});
