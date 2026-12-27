/** The last trigger error of a `trigger.task` flow (refusals its owner must fix) and the Console module's menu badge declaration. */
import { afterEach, describe, expect, it } from 'vitest';
import { SYSTEM_CALLER } from '../../plugins/flows/index';
import { TASKS_CONSOLE_MODULE } from '../../plugins/tasks/console-page';
import { ORDERS, addFlowMember, disposeBoth, newProject, newTask, publishFlow, runsOf, startBoth, until } from './tasks-flows-helpers';

afterEach(disposeBoth);

const USERS = { ann: ['tasks:use', 'flows:read'] };
const noop = [{ id: 'noop', type: 'control.set', config: { values: {} } }];

it('the Console module declares the menu badge', () => {
    expect(TASKS_CONSOLE_MODULE.widgets).toEqual(['menu']);
});

describe.each(ORDERS)('lastTriggerError of trigger.task (%s)', (order) => {
    it('a flow without tasks:use: forbidden "the flow is not granted tasks:use"; a flow that is not a member: not_member with the key of its own config; a member starts and has none', async () => {
        const w = await startBoth({ order, users: USERS });
        await newProject(w, 'ann', 'RB');
        const nogrant = await publishFlow(w, 'nogrant', { type: 'trigger.task', config: { on: ['created'], project: 'RB' } }, noop, []);
        await addFlowMember(w, 'RB', nogrant, 'member');
        const lonely = await publishFlow(w, 'lonely', { type: 'trigger.task', config: { on: ['created'], project: 'RB' } }, noop);
        const fine = await publishFlow(w, 'fine', { type: 'trigger.task', config: { on: ['created'], project: 'RB' } }, noop);
        await addFlowMember(w, 'RB', fine, 'member');
        await until(() => w.flows.triggers.index.match('task:created').length === 3 || undefined, 'the index');
        await newTask(w, 'ann', 'RB', { title: 'a secret title' });
        await until(async () => (await runsOf(w, 'fine')).length === 1, 'the member flow runs');
        const read = async (id: string) => (await until(async () => (await w.flows.service.get(SYSTEM_CALLER, id)).lastTriggerError)) as { message: string; code: string; at: string };
        expect(await read(nogrant)).toMatchObject({ code: 'forbidden', message: 'the flow is not granted tasks:use' });
        const l = await read(lonely);
        expect(l).toMatchObject({ code: 'not_member', message: 'the flow is not a member of the project RB' });
        expect(JSON.stringify(l)).not.toContain('secret');
        expect((await w.flows.service.get(SYSTEM_CALLER, fine)).lastTriggerError).toBeUndefined();
        // GET /flows answers it too
        const list = (await w.flowApi('get', '', 'root')).body.items as Array<{ name: string; lastTriggerError?: { code: string } }>;
        expect(list.find((f) => f.name === 'lonely')?.lastTriggerError).toMatchObject({ code: 'not_member' });
        // adding the flow and the next event starts it, which clears the error
        await addFlowMember(w, 'RB', lonely, 'member');
        await newTask(w, 'ann', 'RB');
        await until(async () => (await runsOf(w, 'lonely')).length >= 1, 'the flow starts once a member');
        await until(async () => !(await w.flows.service.get(SYSTEM_CALLER, lonely)).lastTriggerError, 'the error to clear');
    });
});
