/** The step registry: the built-in metadata against the contract's table (section 7), ports, and the schema check. */
import { describe, it, expect } from 'vitest';
import type { FlowStepType } from '@qodalis/cli-server-abstractions';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';

const registry = new FlowStepRegistry();
registerBuiltInSteps(registry);

const TABLE: Record<string, { group: string; ports: string[]; required: string[]; permissions: string[] }> = {
    'trigger.manual': { group: 'trigger', ports: ['out'], required: [], permissions: [] },
    'trigger.event': { group: 'trigger', ports: ['out'], required: ['event'], permissions: [] },
    'trigger.schedule': { group: 'trigger', ports: ['out'], required: ['cron'], permissions: [] },
    'trigger.webhook': { group: 'trigger', ports: ['out'], required: [], permissions: [] },
    'control.set': { group: 'control', ports: ['out'], required: ['values'], permissions: [] },
    'control.if': { group: 'control', ports: ['true', 'false'], required: ['condition'], permissions: [] },
    'control.switch': { group: 'control', ports: ['default'], required: ['value', 'cases'], permissions: [] },
    'control.wait': { group: 'control', ports: ['out'], required: [], permissions: [] },
    'control.end': { group: 'control', ports: [], required: [], permissions: [] },
    'control.fail': { group: 'control', ports: [], required: ['message'], permissions: [] },
    'control.assert': { group: 'control', ports: ['out'], required: ['condition'], permissions: [] },
    'control.subflow': { group: 'control', ports: ['out'], required: ['flow'], permissions: ['flows:run'] },
    'control.loop': { group: 'control', ports: ['each', 'done'], required: ['items'], permissions: [] },
    'control.waitForEvent': { group: 'control', ports: ['out', 'timeout'], required: ['event', 'timeout'], permissions: [] },
    'action.log': { group: 'action', ports: ['out'], required: ['message'], permissions: [] },
    'action.command': { group: 'action', ports: ['out'], required: ['command'], permissions: ['commands:execute'] },
    'action.http': { group: 'action', ports: ['out'], required: ['url'], permissions: ['http:request'] },
    'action.publishEvent': { group: 'action', ports: ['out'], required: ['event'], permissions: ['events:publish'] },
    'action.notify': { group: 'action', ports: ['out'], required: ['title', 'message'], permissions: [] },
    'cache.invalidate': { group: 'action', ports: ['out'], required: ['namespace'], permissions: ['flows:cache'] },
};

describe('built-in step metadata', () => {
    it('registers exactly the types of the contract', () => {
        expect(registry.catalog().map((e) => e.type).sort()).toEqual(Object.keys(TABLE).sort());
    });

    it.each(Object.entries(TABLE))('%s: group, ports, required fields and required permissions', (type, expected) => {
        const entry = registry.catalog().find((e) => e.type === type)!;
        expect(entry.group).toBe(expected.group);
        expect(entry.ports).toEqual(expected.ports);
        expect((entry.configSchema.required as string[] | undefined) ?? []).toEqual(expected.required);
        expect(entry.requiredPermissions).toEqual(expected.permissions);
        expect(entry.available).toBe(true);
        expect(entry.plugin).toBe('flows');
        expect(entry.title.length).toBeGreaterThan(0);
        expect(entry.configSchema.type).toBe('object');
    });

    it('control steps are inline (pure) and actions are not', () => {
        for (const type of ['control.set', 'control.if', 'control.switch', 'control.end', 'control.fail', 'control.assert', 'control.loop', 'action.log']) expect(registry.get(type)!.inline, type).toBe(true);
        for (const type of ['control.wait', 'control.subflow', 'control.waitForEvent', 'action.command', 'action.http', 'action.publishEvent', 'action.notify']) expect(registry.get(type)!.inline, type).toBeUndefined();
    });

    it('the control steps carry their executor, triggers and actions only metadata until the action steps are built', () => {
        for (const entry of registry.catalog()) {
            const execute = registry.get(entry.type)!.execute;
            // control.subflow gets its executor from the plugin (it needs the service)
            if ((entry.group === 'control' && !['control.subflow', 'control.waitForEvent'].includes(entry.type)) || entry.type === 'action.log') expect(execute, entry.type).toBeTypeOf('function');
            else expect(execute, entry.type).toBeUndefined();
        }
    });

    it('trigger.schedule is available only when the jobs plugin says so', () => {
        const without = new FlowStepRegistry();
        registerBuiltInSteps(without, { scheduleAvailable: () => false });
        expect(without.catalog().find((e) => e.type === 'trigger.schedule')!.available).toBe(false);
        expect(without.isAvailable('trigger.schedule')).toBe(false);
        expect(without.isAvailable('trigger.manual')).toBe(true);
    });
});

describe('ports', () => {
    it('control.switch has a case port per case, in order, then default', () => {
        expect(registry.ports('control.switch', { cases: ['a', 'b'] })).toEqual(['case:a', 'case:b', 'default']);
        expect(registry.ports('control.switch', {})).toEqual(['default']);
        expect(registry.ports('control.switch', { cases: ['a', 'a', 5] })).toEqual(['case:a', 'default']);
    });

    it('a node also has the port error, except triggers, control.end and control.fail', () => {
        expect(registry.nodePorts('action.http')).toEqual(['out', 'error']);
        expect(registry.nodePorts('control.if')).toEqual(['true', 'false', 'error']);
        expect(registry.nodePorts('control.switch', { cases: ['x'] })).toEqual(['case:x', 'default', 'error']);
        expect(registry.nodePorts('trigger.event')).toEqual(['out']);
        expect(registry.nodePorts('control.end')).toEqual([]);
        expect(registry.nodePorts('control.fail')).toEqual([]);
        expect(registry.nodePorts('nope')).toEqual([]);
    });

    it('the catalog answers the plugin that added a type, and sorts by group then type', () => {
        const mine = new FlowStepRegistry();
        registerBuiltInSteps(mine);
        const step: FlowStepType = { type: 'demo.echo', title: 'Echo', group: 'demo', ports: ['out'], configSchema: { type: 'object', properties: {} } };
        mine.register(step, 'demo');
        const catalog = mine.catalog();
        expect(catalog.find((e) => e.type === 'demo.echo')!.plugin).toBe('demo');
        expect(catalog.map((e) => `${e.group}/${e.type}`)).toEqual([...catalog.map((e) => `${e.group}/${e.type}`)].sort((a, b) => a.localeCompare(b)));
        mine.unregister('demo.echo');
        expect(mine.has('demo.echo')).toBe(false);
    });

    it('register replaces a type of the same name', () => {
        const mine = new FlowStepRegistry();
        mine.register({ type: 'demo.a', title: 'A', group: 'demo', ports: ['out'], configSchema: {} });
        mine.register({ type: 'demo.a', title: 'A2', group: 'demo', ports: ['out'], configSchema: {} }, 'demo');
        expect(mine.get('demo.a')!.title).toBe('A2');
        expect(mine.pluginOf('demo.a')).toBe('demo');
    });
});

describe('plugin step names (checked when a plugin shares its steps, Task 10b)', () => {
    it('this slice only stores the type names it is given', () => {
        const mine = new FlowStepRegistry();
        mine.register({ type: 'messaging.send', title: 'Send', group: 'messaging', ports: ['out'], configSchema: {} }, 'messaging');
        expect(mine.has('messaging.send')).toBe(true);
    });
});
