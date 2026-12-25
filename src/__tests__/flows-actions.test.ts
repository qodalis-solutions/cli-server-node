/** Custom actions (contract section 7a): a stored definition becomes the step `custom.<name>`; end to end through the engine. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { counting } from '../../scripts/flows-harness';
import { CliFlowsBuilder, SYSTEM_CALLER, validateAction } from '../../plugins/flows/index';
import { effectivePermissions } from '../../plugins/flows/actions/step';
import { F, SECRET, flowWith, publish, run, startActionsRig, type ActionsRig } from './flows-actions-helpers';

const open: ActionsRig[] = [];
afterEach(async () => {
    for (const r of open.splice(0)) await r.close();
});
const start = async (options: Parameters<typeof startActionsRig>[0] = {}) => {
    const r = await startActionsRig(options);
    open.push(r);
    return r;
};
const make = (rig: ActionsRig, definition: object) => rig.flows.actions.create(SYSTEM_CALLER, { definition });

const greet = { name: 'greet', title: 'Greet', permissions: ['commands:execute'], inputs: [{ name: 'name', type: 'string', required: true, default: 'world' }], run: { type: 'command', commands: ['echo Hello, {{ input.name }}'] } };
const ticket = (url: string) => ({
    name: 'create_ticket',
    title: 'Create a ticket',
    permissions: ['http:request'],
    group: 'Help desk',
    inputs: [
        { name: 'subject', title: 'Subject', type: 'string', required: true },
        { name: 'priority', type: 'select', options: ['low', 'normal', 'high'], default: 'normal' },
    ],
    run: { type: 'http', method: 'POST', url: `${url}/api/tickets`, headers: { Authorization: 'Bearer {{ secrets.desk }}' }, body: { subject: '{{ input.subject }}', priority: '{{ input.priority }}' } },
    output: 'result.body.id',
});

describe('custom actions in the catalog', () => {
    it('creating one adds it to /steps and /schema with its settings and a new ETag; deleting removes it again', async () => {
        const rig = await start();
        const steps0 = await request(rig.cli.app).get(`${F}/steps`);
        const schema0 = await request(rig.cli.app).get(`${F}/schema`);
        await make(rig, ticket(rig.baseUrl));
        const steps = await request(rig.cli.app).get(`${F}/steps`);
        expect(steps.headers.etag).not.toBe(steps0.headers.etag);
        const entry = (steps.body as Array<Record<string, any>>).find((s) => s.type === 'custom.create_ticket')!;
        expect(entry).toMatchObject({ title: 'Create a ticket', group: 'Help desk', available: true, ports: ['out'], requiredPermissions: ['http:request'], plugin: 'custom' });
        expect(entry.configSchema).toMatchObject({
            type: 'object',
            required: ['subject'],
            properties: { subject: { type: 'string', title: 'Subject' }, priority: { type: 'string', enum: ['low', 'normal', 'high'], default: 'normal', title: 'priority' } },
        });
        const schema = await request(rig.cli.app).get(`${F}/schema`);
        expect(schema.headers.etag).not.toBe(schema0.headers.etag);
        expect(JSON.stringify(schema.body)).toContain('custom.create_ticket');
        await rig.flows.actions.remove(SYSTEM_CALLER, 'create_ticket');
        expect(((await request(rig.cli.app).get(`${F}/steps`)).body as Array<{ type: string }>).some((s) => s.type === 'custom.create_ticket')).toBe(false);
    });

    it('defaults to the group Custom, an icon and the name as title', async () => {
        const rig = await start();
        await make(rig, { name: 'plain', run: { type: 'command', commands: ['echo x'] } });
        const entry = rig.flows.registry.catalog().find((s) => s.type === 'custom.plain')!;
        expect(entry).toMatchObject({ title: 'plain', group: 'Custom', available: true });
        expect(entry.icon).toBeTruthy();
    });
});

describe('running custom actions end to end', () => {
    it('a command action runs through the real executor as the flow and answers { exitCode, outputs, text } (or the output expression)', async () => {
        const rig = await start();
        await make(rig, greet);
        await publish(rig, 'say-hi', flowWith('custom.greet', { name: 'Ana' }, { permissions: ['commands:execute'] }));
        const done = await run(rig, 'say-hi');
        expect(done.status).toBe('completed');
        expect(rig.ran).toEqual(['echo Hello, Ana']);
        expect(done.output).toEqual({ out: { exitCode: 0, outputs: expect.any(Array), text: 'Hello, Ana' } });
    });

    it('a command that fails is command_failed with the output kept; a command the flow may not run is permission_denied', async () => {
        const rig = await start();
        await make(rig, { name: 'broken', permissions: ['commands:execute'], run: { type: 'command', commands: ['boom'] } });
        await publish(rig, 'fails', flowWith('custom.broken', {}, { permissions: ['commands:execute'] }));
        const failed = await run(rig, 'fails');
        expect(failed.status).toBe('failed');
        expect(failed.error).toMatchObject({ code: 'command_failed', nodeId: 'act' });
        // a flow without commands:execute
        await make(rig, greet);
        await publish(rig, 'no-perm2', flowWith('custom.greet', { name: 'x' }));
        const denied = await run(rig, 'no-perm2');
        expect(denied.status).toBe('failed');
        expect(denied.error).toMatchObject({ code: 'permission_denied' });
    });

    it('inside an action a permission is held only when the flow and the action both list it: an action with no list runs nothing that needs one', async () => {
        const rig = await start();
        await make(rig, { name: 'noperm', run: { type: 'command', commands: ['echo x'] } });
        await publish(rig, 'f-noperm', flowWith('custom.noperm', {}, { permissions: ['commands:execute'] }));
        expect((await run(rig, 'f-noperm')).error).toMatchObject({ code: 'permission_denied' });
        // the action holds it, the flow does not
        await make(rig, { name: 'hasperm', permissions: ['commands:execute'], run: { type: 'command', commands: ['echo x'] } });
        await publish(rig, 'f-hasperm', flowWith('custom.hasperm', {}));
        expect((await run(rig, 'f-hasperm')).error).toMatchObject({ code: 'permission_denied' });
        // an http action without http:request in its list is refused even when the flow grants it
        await make(rig, { ...ticket(rig.baseUrl), name: 'nohttp', permissions: [] });
        await publish(rig, 'f-nohttp', flowWith('custom.nohttp', { subject: 's' }, { permissions: ['http:request'] }));
        expect((await run(rig, 'f-nohttp')).error).toMatchObject({ code: 'permission_denied' });
        expect(rig.requests).toHaveLength(0);
        // both hold it
        await publish(rig, 'f-both', flowWith('custom.hasperm', {}, { permissions: ['commands:execute'] }));
        expect((await run(rig, 'f-both')).status).toBe('completed');
    });

    it('the run of an action reads secrets only as bare references (secret_expression when saving)', async () => {
        const rig = await start();
        const ok = { name: 'web', permissions: ['http:request'], run: { type: 'http', url: 'https://example.test/x', headers: { A: '{{ secrets.desk }}' } } };
        expect(validateAction(ok)).toEqual([]);
        const bad = validateAction({ ...ok, run: { ...ok.run, headers: { A: '{{ upper(secrets.desk) }}' } } });
        expect(bad).toMatchObject([{ code: 'secret_expression', field: 'run.headers.A' }]);
        await expect(make(rig, { ...ok, run: { ...ok.run, headers: { A: '{{ secrets.desk + "x" }}' } } })).rejects.toMatchObject({ code: 'invalid_definition' });
    });

    it('a wildcard on one side is cut by the other side: effectivePermissions keeps what both grant', () => {
        expect(effectivePermissions(['*'], ['http:request'])).toEqual(['http:request']);
        expect(effectivePermissions(['users:*', 'http:request'], ['users:read', 'flows:run'])).toEqual(['users:read']);
        expect(effectivePermissions(['commands:execute'], [])).toEqual([]);
        expect(effectivePermissions(undefined, ['x:y'])).toEqual([]);
    });

    it('saving an action needs every permission it lists (403 permission_escalation), on create and update; GET and the step catalog return the list', async () => {
        const rig = await start();
        const editor = { userId: 'e', userName: 'eve', can: (p: string) => ['flows:edit', 'flows:read', 'http:request'].includes(p), permissions: ['flows:edit', 'flows:read', 'http:request'] };
        await expect(rig.flows.actions.create(editor, { definition: greet })).rejects.toMatchObject({ status: 403, code: 'permission_escalation', message: expect.stringMatching(/^the action \S+ grants permissions you do not hold/) });
        await expect(rig.flows.actions.create(editor, { definition: { ...greet, permissions: ['commands:execute', 'users:*'] } })).rejects.toMatchObject({ code: 'permission_escalation' });
        const made1 = await rig.flows.actions.create(editor, { definition: { name: 'web', permissions: ['http:request'], run: { type: 'http', url: 'https://example.test/x' } } });
        expect((await rig.flows.actions.get(editor, 'web')).definition.permissions).toEqual(['http:request']);
        expect(rig.flows.registry.catalog().find((e) => e.type === 'custom.web')).toMatchObject({ actionPermissions: ['http:request'] });
        // rewriting a command into an action the editor could not run is refused
        await expect(rig.flows.actions.update(editor, 'web', { definition: { name: 'web', permissions: ['http:request', 'commands:execute'], run: { type: 'command', commands: ['users delete bob'] } }, expectedRevision: made1.revision })).rejects.toMatchObject({ code: 'permission_escalation' });
        expect(await rig.flows.actions.validate(editor, { definition: { ...greet, permissions: 'x' } })).toMatchObject({ issues: [{ field: 'permissions' }] });
    });

    it('an http action renders its templates, sends the secret, answers by the output expression, and the secret never reaches the stored run', async () => {
        const rig = await start();
        await make(rig, ticket(rig.baseUrl));
        await publish(rig, 'open-ticket', flowWith('custom.create_ticket', { subject: 'Printer on fire' }, { permissions: ['http:request'] }));
        const done = await run(rig, 'open-ticket');
        expect(done.status).toBe('completed');
        expect(done.output).toEqual({ out: 'T-1' });
        expect(rig.requests).toHaveLength(1);
        expect(rig.requests[0]).toMatchObject({ method: 'POST', url: '/api/tickets' });
        expect(rig.requests[0].headers.authorization).toBe(`Bearer ${SECRET}`);
        expect(JSON.parse(rig.requests[0].body)).toEqual({ subject: 'Printer on fire', priority: 'normal' });
        const stored = JSON.stringify([await rig.flows.store.getRun(done.id), (await rig.flows.store.listSteps(done.id, { page: 1, size: 50, skip: 0 })).items]);
        expect(stored).not.toContain(SECRET);
    });

    it('the output can be a template object, and the default output is the whole result', async () => {
        const rig = await start();
        await make(rig, { ...ticket(rig.baseUrl), name: 'ticket_obj', output: { ticket: '{{ result.body.id }}', status: '{{ result.status }}', subject: '{{ input.subject }}' } });
        await make(rig, { ...ticket(rig.baseUrl), name: 'ticket_all', output: undefined });
        await publish(rig, 'obj', flowWith('custom.ticket_obj', { subject: 'S' }, { permissions: ['http:request'] }));
        await publish(rig, 'all', flowWith('custom.ticket_all', { subject: 'S' }, { permissions: ['http:request'] }));
        expect((await run(rig, 'obj')).output).toEqual({ out: { ticket: 'T-1', status: 200, subject: 'S' } });
        expect((await run(rig, 'all')).output).toMatchObject({ out: { status: 200, body: { id: 'T-1' } } });
    });

    it('an http action fails with permission_denied when the flow lacks http:request (also at publish: the flow must list it)', async () => {
        const rig = await start();
        await make(rig, ticket(rig.baseUrl));
        const flow = await rig.flows.service.create(SYSTEM_CALLER, { name: 'no-http', definition: flowWith('custom.create_ticket', { subject: 'S' }) });
        await expect(rig.flows.service.publish(SYSTEM_CALLER, flow.id, {})).rejects.toMatchObject({ code: 'invalid_definition', details: { issues: [expect.objectContaining({ code: expect.stringMatching(/permission/) })] } });
    });

    it('an http_status failure takes the error branch and its answer is readable there', async () => {
        const rig = await start();
        rig.answer.status = 503;
        rig.answer.body = { message: 'desk is down' };
        await make(rig, ticket(rig.baseUrl));
        await publish(rig, 'branch', flowWith('custom.create_ticket', { subject: 'S' }, { permissions: ['http:request'], onError: true }));
        const done = await run(rig, 'branch');
        expect(done.status).toBe('completed');
        expect(done.output).toEqual({ error: 'http_status', body: { message: 'desk is down' } });
    });

    it('a flow action starts the named flow with its input; wait true ends with its result, wait false answers at once', async () => {
        const rig = await start();
        await publish(rig, 'inner', {
            schema: 1,
            nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'done', type: 'control.end', config: { output: { echo: '{{ trigger.input.word }}' } } }],
            edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }],
        });
        await make(rig, { name: 'call_inner', permissions: ['flows:run'], inputs: [{ name: 'word', type: 'string' }], run: { type: 'flow', flow: 'inner', input: { word: '{{ input.word }}' } } });
        await make(rig, { name: 'fire_inner', permissions: ['flows:run'], inputs: [{ name: 'word', type: 'string' }], run: { type: 'flow', flow: 'inner', input: { word: '{{ input.word }}' }, wait: false } });
        await publish(rig, 'outer-wait', flowWith('custom.call_inner', { word: 'hi' }, { permissions: ['flows:run'] }));
        await publish(rig, 'outer-fire', flowWith('custom.fire_inner', { word: 'hi' }, { permissions: ['flows:run'] }));
        const waited = await run(rig, 'outer-wait');
        expect(waited.status).toBe('completed');
        expect(waited.output).toMatchObject({ out: { status: 'completed', output: { echo: 'hi' } } });
        const fired = await run(rig, 'outer-fire');
        expect(fired.output).toMatchObject({ out: { status: 'started' } });
        // A failing inner flow fails the step with its status
        await publish(rig, 'inner-bad', { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'x', type: 'control.fail', config: { message: 'nope' } }], edges: [{ id: 'e1', from: 'trigger', to: 'x', port: 'out' }] });
        await make(rig, { name: 'call_bad', permissions: ['flows:run'], run: { type: 'flow', flow: 'inner-bad' } });
        await publish(rig, 'outer-bad', flowWith('custom.call_bad', {}, { permissions: ['flows:run'] }));
        const failed = await run(rig, 'outer-bad');
        expect(failed.status).toBe('failed');
        expect(failed.error).toMatchObject({ code: 'step_error', message: expect.stringContaining('the flow inner-bad failed: nope') });
    });
});

describe('inputs', () => {
    it('required inputs are enforced at publish (config check) and at run; defaults fill the rest', async () => {
        const rig = await start();
        await make(rig, ticket(rig.baseUrl));
        const flow = await rig.flows.service.create(SYSTEM_CALLER, { name: 'missing', definition: flowWith('custom.create_ticket', {}, { permissions: ['http:request'] }) });
        await expect(rig.flows.service.publish(SYSTEM_CALLER, flow.id, {})).rejects.toMatchObject({ code: 'invalid_definition', details: { issues: [expect.objectContaining({ code: 'missing_field', nodeId: 'act', field: 'subject' })] } });
        const bad = await rig.flows.service.create(SYSTEM_CALLER, { name: 'bad-select', definition: flowWith('custom.create_ticket', { subject: 'S', priority: 'urgent' }, { permissions: ['http:request'] }) });
        await expect(rig.flows.service.publish(SYSTEM_CALLER, bad.id, {})).rejects.toMatchObject({ code: 'invalid_definition' });
        // at run: a template that renders to nothing is a missing required input
        await publish(rig, 'templated', flowWith('custom.create_ticket', { subject: '{{ trigger.input.subject }}' }, { permissions: ['http:request'] }));
        const empty = await run(rig, 'templated', {});
        expect(empty.status).toBe('failed');
        expect(empty.error).toMatchObject({ code: 'config_error' });
        const filled = await run(rig, 'templated', { subject: 'From input' });
        expect(filled.status).toBe('completed');
        expect(JSON.parse(rig.requests.at(-1)!.body)).toEqual({ subject: 'From input', priority: 'normal' });
    });

    it('number, boolean, json and text inputs keep their types in the templates', async () => {
        const rig = await start();
        await make(rig, {
            name: 'typed',
            inputs: [
                { name: 'count', type: 'number', default: 3 },
                { name: 'flag', type: 'boolean', default: false },
                { name: 'data', type: 'json' },
                { name: 'note', type: 'text' },
            ],
            permissions: ['http:request'],
            run: { type: 'http', method: 'POST', url: `${rig.baseUrl}/typed`, body: { count: '{{ input.count }}', flag: '{{ input.flag }}', data: '{{ input.data }}', note: '{{ input.note }}' } },
        });
        await publish(rig, 'typed-flow', flowWith('custom.typed', { flag: true, data: { a: [1, 2] }, note: 'line1\nline2' }, { permissions: ['http:request'] }));
        expect((await run(rig, 'typed-flow')).status).toBe('completed');
        expect(JSON.parse(rig.requests[0].body)).toEqual({ count: 3, flag: true, data: { a: [1, 2] }, note: 'line1\nline2' });
    });
});

describe('changing and deleting', () => {
    it('an update changes the behaviour of the next run without republishing the flow', async () => {
        const rig = await start();
        const created = await make(rig, greet);
        await publish(rig, 'greeter', flowWith('custom.greet', { name: 'Ana' }, { permissions: ['commands:execute'] }));
        expect((await run(rig, 'greeter')).output).toMatchObject({ out: { text: 'Hello, Ana' } });
        const updated = await rig.flows.actions.update(SYSTEM_CALLER, 'greet', { definition: { ...greet, run: { type: 'command', commands: ['echo Goodbye, {{ input.name }}'] } }, expectedRevision: created.revision });
        expect(updated.revision).toBe(2);
        expect((await run(rig, 'greeter')).output).toMatchObject({ out: { text: 'Goodbye, Ana' } });
    });

    it('a stale revision answers conflict with the current one and changes nothing', async () => {
        const rig = await start();
        await make(rig, greet);
        await rig.flows.actions.update(SYSTEM_CALLER, 'greet', { definition: { ...greet, title: 'Two' }, expectedRevision: 1 });
        await expect(rig.flows.actions.update(SYSTEM_CALLER, 'greet', { definition: { ...greet, title: 'Three' }, expectedRevision: 1 })).rejects.toMatchObject({ status: 409, code: 'conflict', details: { revision: 2 } });
        expect((await rig.flows.actions.get(SYSTEM_CALLER, 'greet')).title).toBe('Two');
        await expect(rig.flows.actions.update(SYSTEM_CALLER, 'greet', { definition: { ...greet, name: 'renamed' }, expectedRevision: 2 })).rejects.toMatchObject({ code: 'invalid_field', field: 'name' });
    });

    it('deleting an action a flow uses answers 409 in_use with the flows; force deletes it: publishing answers unknown_type and a run fails with step_unavailable', async () => {
        const rig = await start();
        await make(rig, greet);
        await publish(rig, 'uses-greet', flowWith('custom.greet', { name: 'x' }, { permissions: ['commands:execute'] }));
        const draftOnly = await rig.flows.service.create(SYSTEM_CALLER, { name: 'draft-uses', definition: flowWith('custom.greet', { name: 'y' }, { permissions: ['commands:execute'] }) });
        await expect(rig.flows.actions.remove(SYSTEM_CALLER, 'greet')).rejects.toMatchObject({ status: 409, code: 'in_use', details: { flows: ['draft-uses', 'uses-greet'] } });
        await rig.flows.actions.remove(SYSTEM_CALLER, 'greet', { force: true });
        await expect(rig.flows.service.publish(SYSTEM_CALLER, draftOnly.id, {})).rejects.toMatchObject({ code: 'invalid_definition', details: { issues: [expect.objectContaining({ code: 'unknown_type' })] } });
        const failed = await run(rig, 'uses-greet');
        expect(failed.status).toBe('failed');
        expect(failed.error).toMatchObject({ code: 'step_unavailable', nodeId: 'act' });
        // an action nobody uses is simply deleted
        await make(rig, { name: 'unused', run: { type: 'command', commands: ['echo x'] } });
        await rig.flows.actions.remove(SYSTEM_CALLER, 'unused');
        await expect(rig.flows.actions.get(SYSTEM_CALLER, 'unused')).rejects.toMatchObject({ status: 404 });
    });
});

describe('code actions', () => {
    it('addAction: origin code, listed and usable, read-only (409 code_action), a name stored actions cannot take', async () => {
        const rig = await start({ configure: (b) => b.addAction(greet) });
        const view = await rig.flows.actions.get(SYSTEM_CALLER, 'greet');
        expect(view).toMatchObject({ id: 'code:greet', origin: 'code', type: 'custom.greet', revision: 1 });
        expect((await rig.flows.actions.list(SYSTEM_CALLER, {})).items.map((a) => [a.name, a.origin])).toEqual([['greet', 'code']]);
        await expect(rig.flows.actions.update(SYSTEM_CALLER, 'greet', { definition: greet, expectedRevision: 1 })).rejects.toMatchObject({ status: 409, code: 'code_action' });
        await expect(rig.flows.actions.remove(SYSTEM_CALLER, 'greet')).rejects.toMatchObject({ status: 409, code: 'code_action' });
        await expect(rig.flows.actions.create(SYSTEM_CALLER, { definition: greet })).rejects.toMatchObject({ status: 409, code: 'name_taken' });
        await publish(rig, 'code-greet', flowWith('custom.greet', { name: 'Code' }, { permissions: ['commands:execute'] }));
        expect((await run(rig, 'code-greet')).output).toMatchObject({ out: { text: 'Hello, Code' } });
    });

    it('a wrong code action fails the build with its first problem', () => {
        expect(() => new CliFlowsBuilder().useMemory().addAction({ name: 'Bad Name', run: { type: 'command', commands: ['echo'] } }).build()).toThrow(/the action Bad Name is not valid: name:/);
    });
});

describe('validation', () => {
    const issues = (definition: unknown) => validateAction(definition) as Array<{ code: string; field: string; message: string }>;
    const ok = { name: 'a', run: { type: 'command', commands: ['echo'] } };

    it('names, inputs (unique names, types, select options, defaults, at most 30) and the kind fields', () => {
        expect(issues(ok)).toEqual([]);
        expect(issues({ ...ok, name: 'Has-Dash' })).toEqual([expect.objectContaining({ field: 'name' })]);
        expect(issues({ ...ok, inputs: [{ name: 'a', type: 'string' }, { name: 'a', type: 'number' }] }).map((i) => i.field)).toEqual(['inputs.1.name']);
        expect(issues({ ...ok, inputs: [{ name: 'Bad', type: 'string' }] })[0].field).toBe('inputs.0.name');
        expect(issues({ ...ok, inputs: [{ name: 'x', type: 'colour' }] })[0].field).toBe('inputs.0.type');
        expect(issues({ ...ok, inputs: [{ name: 'x', type: 'select' }] })[0]).toMatchObject({ code: 'missing_field', field: 'inputs.0.options' });
        expect(issues({ ...ok, inputs: [{ name: 'x', type: 'select', options: ['a'], default: 'b' }] })[0].field).toBe('inputs.0.default');
        expect(issues({ ...ok, inputs: [{ name: 'x', type: 'number', default: 'one' }] })[0].field).toBe('inputs.0.default');
        expect(issues({ ...ok, inputs: Array.from({ length: 31 }, (_, i) => ({ name: `i${i}`, type: 'string' })) })[0].field).toBe('inputs');
        expect(issues({ name: 'a' })[0]).toMatchObject({ code: 'missing_field', field: 'run' });
        expect(issues({ name: 'a', run: { type: 'command', commands: [] } })[0].field).toBe('run.commands');
        expect(issues({ name: 'a', run: { type: 'http' } })[0].field).toBe('run.url');
        expect(issues({ name: 'a', run: { type: 'http', url: 'https://x.test', method: 'FETCH' } })[0].field).toBe('run.method');
        expect(issues({ name: 'a', run: { type: 'flow' } })[0].field).toBe('run.flow');
        expect(issues({ name: 'a', run: { type: 'ssh' } })[0].field).toBe('run.type');
    });

    it('every template and the output are parsed, and unknown roots are issues', () => {
        expect(issues({ ...ok, run: { type: 'command', commands: ['echo {{ input.name }} {{ secrets.k }} {{ run.id }} {{ flow.name }}'] } })).toEqual([]);
        expect(issues({ ...ok, run: { type: 'command', commands: ['echo {{ '] } })[0]).toMatchObject({ code: 'invalid_expression', field: 'run.commands.0' });
        expect(issues({ ...ok, run: { type: 'command', commands: ['echo {{ vars.x }}'] } })[0]).toMatchObject({ code: 'invalid_expression', field: 'run.commands.0', message: expect.stringContaining('vars is not available') });
        expect(issues({ ...ok, run: { type: 'command', commands: ['echo {{ trigger.input }}'] } })[0].code).toBe('invalid_expression');
        expect(issues({ ...ok, output: 'result.text' })).toEqual([]);
        expect(issues({ ...ok, output: 'result.x +' })[0]).toMatchObject({ code: 'invalid_expression', field: 'output' });
        expect(issues({ ...ok, output: 'secrets.k' })[0]).toMatchObject({ code: 'invalid_expression', field: 'output', message: expect.stringContaining('secrets is not available') });
        expect(issues({ ...ok, output: { a: '{{ input.x }} {{ result.y }}' } })).toEqual([]);
        expect(issues({ ...ok, output: { a: '{{ run.id }}' } })[0].field).toBe('output.a');
    });
});

describe('YAML', () => {
    it('a flow reads and writes a custom action like a plugin step: type custom.<name> with its settings under with', async () => {
        const rig = await start();
        await make(rig, greet);
        const yaml = 'name: yaml-greet\npermissions: [commands:execute]\ntrigger:\n  type: manual\nsteps:\n  - id: hi\n    type: custom.greet\n    with:\n      name: Ana\n';
        const checked = await rig.flows.service.yamlCheck(SYSTEM_CALLER, { yaml });
        expect(checked.errors).toEqual([]);
        expect(checked.flows[0].definition.nodes.find((n: any) => n.id === 'hi')).toMatchObject({ type: 'custom.greet', config: { name: 'Ana' } });
        const imported = await rig.flows.service.importYaml(SYSTEM_CALLER, { yaml });
        expect(imported.flows[0].name).toBe('yaml-greet');
        const exported = await rig.flows.service.toYaml(SYSTEM_CALLER, { ids: ['yaml-greet'] });
        expect(exported.yaml).toContain('type: custom.greet');
        expect(exported.yaml).toMatch(/with:\n\s+name: Ana/);
        const back = await rig.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: exported.yaml });
        expect(back.errors).toEqual([]);
        // an unknown setting is an error at its position, like any step
        const wrong = await rig.flows.service.yamlCheck(SYSTEM_CALLER, { yaml: yaml.replace('name: Ana', 'nam: Ana') });
        expect(wrong.errors).toEqual([expect.objectContaining({ code: 'invalid_field', line: 9, column: 7 })]);
    });
});

describe('jobs', () => {
    it('a runtime job of kind custom.<name> runs the action (the jobs kinds list it)', async () => {
        const rig = await start();
        await make(rig, greet);
        const { CliJobsBuilder, SYSTEM_JOBS_CALLER } = await import('../../plugins/jobs/index');
        const jobs = new CliJobsBuilder().setCommandExecutor(() => rig.cli.builder.pluginServices.get('commands.executor') as never).build(rig.cli.eventBus);
        rig.cli.mountPlugin(jobs);
        await jobs.ready;
        try {
            expect(jobs.definitions.kinds().find((k) => k.type === 'custom.greet')).toMatchObject({ available: true, title: 'Greet' });
            await jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'greeting-job', permissions: ['commands:execute'], run: { type: 'custom.greet', with: { name: 'Job' } } } });
            const result = await jobs.definitions.test(SYSTEM_JOBS_CALLER, 'greeting-job');
            expect(result.status).toBe('completed');
            expect(rig.ran).toContain('echo Hello, Job');
        } finally {
            await jobs.scheduler.stop();
            await jobs.dispose();
        }
    });
});

describe('several instances on one database', () => {
    it('the refresh finds an action another instance wrote (and its deletion) and costs one statement when nothing changed', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'flows-actions-'));
        const dbA = new Database(join(dir, 'flows.db'));
        const dbB = new Database(join(dir, 'flows.db'));
        const recB = counting(sqliteConnection(dbB));
        const instances: Array<{ dispose(): Promise<void> | void }> = [];
        const a = new CliFlowsBuilder().useConnection(sqliteConnection(dbA)).setConsoleDir(false).setActionRefresh(0).background(false).build();
        try {
            await a.ready;
            // The second instance starts once the schema exists (two first starts at once race on the migration table)
            const b = new CliFlowsBuilder().useConnection(recB.connection).setConsoleDir(false).setActionRefresh(0).background(false).build();
            instances.push(b);
            await b.ready;
            expect(b.registry.has('custom.greet')).toBe(false);
            await a.actions.create(SYSTEM_CALLER, { definition: greet });
            // Nothing changed on B's side: the first refresh finds it
            recB.reset();
            expect(await b.actions.refresh()).toBe(true);
            expect(b.registry.isAvailable('custom.greet')).toBe(true);
            expect(b.registry.get('custom.greet')?.title).toBe('Greet');
            // Unchanged: exactly one statement (the stamp)
            recB.reset();
            expect(await b.actions.refresh()).toBe(false);
            expect(recB.statements).toHaveLength(1);
            expect(recB.statements[0]).toMatch(/COUNT\(\*\).*MAX\("UpdatedAt"\).*QcliFlowActions/s);
            // A change on A: updated on B's next refresh
            await a.actions.update(SYSTEM_CALLER, 'greet', { definition: { ...greet, title: 'Greeter' }, expectedRevision: 1 });
            expect(await b.actions.refresh()).toBe(true);
            expect(b.registry.get('custom.greet')?.title).toBe('Greeter');
            // A deletion on A: gone from B's registry
            await a.actions.remove(SYSTEM_CALLER, 'greet');
            expect(await b.actions.refresh()).toBe(true);
            expect(b.registry.has('custom.greet')).toBe(false);
        } finally {
            await a.dispose();
            for (const i of instances) await i.dispose();
            dbA.close();
            dbB.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('an event starts exactly one run', () => {
    it('after two server:plugins-changed events and a source reload, one published event starts one run (and the same event id twice starts one)', async () => {
        const rig = await start();
        await publish(rig, 'on-ping', { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.event', config: { event: 'once:ping' } }, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }] });
        await rig.flows.service.setEnabled(SYSTEM_CALLER, 'on-ping', true);
        await rig.flows.triggers.sync();
        await rig.cli.eventBus.publish('server:plugins-changed', {});
        await rig.cli.eventBus.publish('server:plugins-changed', {});
        for (const source of rig.flows.sources.list()) if (source.reloadable) await rig.flows.sources.reload(source.id);
        await new Promise((r) => setTimeout(r, 50));
        await rig.cli.eventBus.publish('once:ping', { n: 1 });
        await rig.flows.triggers.flush();
        const count = async () => (await rig.flows.store.listRuns({ paging: { page: 1, size: 1, skip: 0 } } as never)).total;
        expect(await count()).toBe(1);
        // The run id is derived from the event id: delivering the same event again is dropped by the dedup key
        const event = { id: 'same-id', type: 'once:ping', data: { n: 2 }, timestamp: Date.now(), source: 'core', hops: 0 };
        (rig.flows.triggers as unknown as { onEvent(e: unknown): void }).onEvent(event);
        (rig.flows.triggers as unknown as { onEvent(e: unknown): void }).onEvent(event);
        await rig.flows.triggers.flush();
        expect(await count()).toBe(2);
    });
});
