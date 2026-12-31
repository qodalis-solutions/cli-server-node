import { SitePermissions, SiteError } from '../model';
import type { SiteService } from '../service';
import { command, confirmed, group, jsonOutParam, need, pagingParams, paging, printJson, printList, resolvePage, resolveSite, yesParam, type Ctx } from './helpers';
import { CliCommandParameterDescriptor, col, type ICliCommandProcessor } from '@qodalis/server-abstractions';

const KEYS = ['name', 'flow', 'confirm', 'failure', 'message', 'page', 'enabled', 'per-visitor', 'per-site', 'recipe', 'form'];

/** `key=value` words as an object; a key not in `allowed` is refused. */
function pairsOf(c: Ctx, allowed: string[] = KEYS): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of c.pairs) {
        if (!allowed.includes(key) && !key.startsWith('param-')) throw new SiteError(`unknown setting "${key}"`, 400, key, 'usage');
        out[key] = value;
    }
    return out;
}

/** An action by its id or its exact name (ids are random, the name is what a person remembers). */
async function actionId(service: SiteService, c: Ctx, siteId: string, ref: string): Promise<string> {
    const all = (await service.actions.list(siteId, { size: 100 }, c.caller)).items as Array<{ id: string; name: string }>;
    const found = all.find((a) => a.id === ref) ?? all.find((a) => a.name === ref);
    if (!found) throw new SiteError(`the site has no action "${ref}"`, 404, undefined, 'not_found');
    return found.id;
}

/** `site actions list|recipes|add|set|enable|disable|remove|stats|test|usage`: the buttons of a site that start a flow. */
export function actionsGroup(service: SiteService): ICliCommandProcessor {
    const api = service.actions;
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the actions of a site: the flow each starts, its state and how often it was pressed',
        usage: 'site actions list <site> [--page n --size n] [--json]',
        example: 'site actions list shop',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site actions list <site>'));
            const result = await api.list(site.id, paging(c).query, c.caller);
            printList(c, result, 'No actions.', [col.code('Id'), col.text('Name'), col.text('Flow'), col.text('State'), col.text('On'), col.text('Last 7 days'), col.text('Last pressed')], (a: any) => [a.id, a.name, a.flow.name ?? '', a.flow.state, a.enabled ? 'yes' : 'no', String(a.stats.last7Days), a.stats.lastAt ?? '']);
        },
    });
    const recipes = command(service, {
        command: 'recipes',
        mark: 'read',
        description: 'Lists the ready-made choices for what a button does (and what each needs)',
        usage: 'site actions recipes [--json]',
        example: 'site actions recipes',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const { items } = api.recipes(c.caller);
            if (c.wantsJson) return void printJson(c, items);
            printList(c, { items, total: items.length }, 'No recipes.', [col.code('Id'), col.text('Name'), col.text('Asks'), col.text('Ready')], (r: any) => [r.id, r.label, r.fields.map((f: any) => f.name).join(', '), r.needs.every((n: any) => n.installed && n.allowed !== false) ? 'yes' : r.needs.find((n: any) => !n.installed || n.allowed === false).hint]);
        },
    });
    const add = command(service, {
        command: 'add',
        description: 'Adds an action: from a recipe (recipe=email-me param-to=… page=<site>:/path) or bound to an existing flow (flow=<name>)',
        usage: 'site actions add <site> recipe=<recipe> page=<page> [param-<field>=<value>…] [name=…] [confirm=…] [message=…] [failure=…]  |  site actions add <site> flow=<flow> name=…',
        example: 'site actions add shop recipe=notify-me page=shop:/pricing name="Request a callback" message="We will call you"',
        permission: SitePermissions.Edit,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site actions add <site> …'));
            const v = pairsOf(c);
            if (v.recipe) {
                const page = await resolvePage(c, v.page ?? (() => { throw new SiteError('page=<site>:/path is required for a recipe', 400, 'page', 'usage'); })());
                const params = Object.fromEntries(Object.entries(v).filter(([k]) => k.startsWith('param-')).map(([k, val]) => [k.slice(6), val]));
                const done = (await api.fromRecipe(site.id, { recipe: v.recipe, params, target: { kind: 'button', pageId: page.id, blockId: '', field: '' }, ...(v.name ? { name: v.name } : {}), ...(v.confirm ? { confirm: v.confirm } : {}), ...(v.failure ? { failure: v.failure } : {}), ...(v.message ? { success: { type: 'message', text: v.message } } : {}) }, c.caller)) as any;
                c.out.success(`Action "${done.action.name}" (${done.action.id}) made with its flow ${done.flow.name}. Link a button to it with { "type": "action", "actionId": "${done.action.id}" }.`);
                return;
            }
            if (!v.flow) throw new SiteError('give recipe=<recipe> or flow=<flow>', 400, undefined, 'usage');
            if (!v.name) throw new SiteError('name=<text> is required', 400, 'name', 'usage');
            const made = (await api.create(site.id, { name: v.name, flowId: v.flow, enabled: true, ...(v.confirm ? { confirm: v.confirm } : {}), ...(v.failure ? { failure: v.failure } : {}), ...(v.message ? { success: { message: v.message } } : {}) }, c.caller)) as { id: string };
            c.out.success(`Action "${v.name}" (${made.id}) added.`);
        },
    });
    const set = command(service, {
        command: 'set',
        description: 'Changes an action (name, flow, confirm, message, failure, page, per-visitor, per-site) or the values of its recipe (param-<field>=…)',
        usage: 'site actions set <site> <id> key=value…',
        example: 'site actions set shop callback per-visitor=3 message="Thanks"',
        permission: SitePermissions.Edit,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site actions set <site> <id> …'));
            const id = await actionId(service, c, site.id, need(c, 1, 'site actions set <site> <id> …'));
            const v = pairsOf(c);
            const params = Object.fromEntries(Object.entries(v).filter(([k]) => k.startsWith('param-')).map(([k, val]) => [k.slice(6), val]));
            if (Object.keys(params).length) await api.editRecipe(site.id, id, { params }, c.caller);
            const own = Object.keys(v).filter((k) => !k.startsWith('param-'));
            if (own.length) {
                const current = (await api.get(site.id, id, c.caller)) as any;
                const { flow: _f, stats: _s, ...action } = current;
                const next: any = { ...action };
                if (v.name) next.name = v.name;
                if (v.flow) next.flowId = v.flow;
                if (v.confirm !== undefined) next.confirm = v.confirm || undefined;
                if (v.failure !== undefined) next.failure = v.failure || undefined;
                if (v.message !== undefined) next.success = v.message ? { message: v.message } : undefined;
                if (v.page) next.success = { pageId: (await resolvePage(c, v.page)).id };
                if (v['per-visitor'] || v['per-site']) next.limit = { ...(action.limit ?? {}), ...(v['per-visitor'] ? { perVisitor: Number(v['per-visitor']) } : {}), ...(v['per-site'] ? { perSite: Number(v['per-site']) } : {}) };
                if (v.enabled !== undefined) next.enabled = v.enabled === 'true';
                await api.put(site.id, id, next, c.caller);
            }
            c.out.success(`Action "${id}" changed.`);
        },
    });
    const toggle = (name: 'enable' | 'disable') =>
        command(service, {
            command: name,
            description: name === 'enable' ? 'Turns an action on (its buttons work and are written enabled)' : 'Turns an action off (its buttons are written disabled; a press answers 404)',
            usage: `site actions ${name} <site> <id>`,
            example: `site actions ${name} shop callback`,
            permission: SitePermissions.Edit,
            async run(c) {
                const site = await resolveSite(c, need(c, 0, `site actions ${name} <site> <id>`));
                const id = await actionId(service, c, site.id, need(c, 1, `site actions ${name} <site> <id>`));
                await api.setEnabled(site.id, id, { enabled: name === 'enable' }, c.caller);
                c.out.success(`Action "${id}" is ${name === 'enable' ? 'on' : 'off'}.`);
            },
        });
    const remove = command(service, {
        command: 'remove',
        mark: 'destructive',
        description: 'Removes an action no button uses; flow=1 removes the flow too when a recipe made it',
        usage: 'site actions remove <site> <id> [flow=1] --yes',
        example: 'site actions remove shop callback flow=1 --yes',
        permission: SitePermissions.Edit,
        parameters: [yesParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site actions remove <site> <id>'));
            const id = await actionId(service, c, site.id, need(c, 1, 'site actions remove <site> <id>'));
            if (!confirmed(c, `remove the action "${id}"`)) return 1;
            await api.remove(site.id, id, { flow: pairsOf(c).flow ?? '' }, c.caller);
            c.out.success(`Action "${id}" removed.`);
        },
    });
    const stats = command(service, {
        command: 'stats',
        mark: 'read',
        description: 'Shows how often an action was pressed and the last refusal',
        usage: 'site actions stats <site> <id> [--json]',
        example: 'site actions stats shop callback',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site actions stats <site> <id>'));
            const a = (await api.get(site.id, await actionId(service, c, site.id, need(c, 1, 'site actions stats <site> <id>')), c.caller)) as any;
            if (c.wantsJson) return void printJson(c, a.stats);
            c.out.text(`Pressed ${a.stats.total} time(s), ${a.stats.last7Days} in the last 7 days${a.stats.lastAt ? `, last at ${a.stats.lastAt}` : ''}.`);
            if (a.stats.lastRefused) c.out.text(`Last refusal: ${a.stats.lastRefused.reason} at ${a.stats.lastRefused.at}.`);
        },
    });
    const test = command(service, {
        command: 'test',
        description: 'Runs the action\'s flow once as a test (not counted, limits not applied)',
        usage: 'site actions test <site> <id>',
        example: 'site actions test shop callback',
        permission: SitePermissions.Edit,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site actions test <site> <id>'));
            const done = (await api.test(site.id, await actionId(service, c, site.id, need(c, 1, 'site actions test <site> <id>')), c.caller)) as { runId: string };
            c.out.success(`Test run ${done.runId} started.`);
        },
    });
    const usage = command(service, {
        command: 'usage',
        mark: 'read',
        description: 'Lists the buttons (pages and parts) that use an action',
        usage: 'site actions usage <site> <id> [--json]',
        example: 'site actions usage shop callback',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site actions usage <site> <id>'));
            const result = await api.usage(site.id, await actionId(service, c, site.id, need(c, 1, 'site actions usage <site> <id>')), c.caller);
            printList(c, { items: result.items, total: result.items.length }, 'No button uses this action.', [col.text('Where'), col.code('Block')], (u: any) => [u.partId ? `part ${u.partName}` : `page ${u.pageTitle}`, u.blockId]);
        },
    });
    void CliCommandParameterDescriptor;
    return group('actions', 'Buttons that start a flow: list, recipes, add, set, enable, disable, remove, stats, test, usage', [list, recipes, add, set, toggle('enable'), toggle('disable'), remove, stats, test, usage]);
}

/** `site automations list|set|remove|test`: everything a site does by itself (buttons, forms, events and schedules with their flows). */
export function automationsGroup(service: SiteService): ICliCommandProcessor {
    const api = service.actions;
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists what a site does by itself: buttons, forms, events and schedules with their flows (what a flow was given is shown with flows:read)',
        usage: 'site automations list <site> [kind=action|form|event|schedule] [form=<id>] [action=<id>] [--page n --size n] [--json]',
        example: 'site automations list shop',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site automations list <site>'));
            const query: Record<string, unknown> = { ...paging(c).query };
            for (const [key, value] of c.pairs) {
                if (key === 'kind' || key === 'form' || key === 'action') query[key === 'form' ? 'formId' : key === 'action' ? 'actionId' : key] = value;
                else throw new SiteError(`unknown setting "${key}"`, 400, key, 'usage');
            }
            const result = await api.automations(site.id, query, c.caller);
            printList(c, result, 'Nothing yet.', [col.code('Id'), col.text('Kind'), col.text('When'), col.text('Then'), col.text('On'), col.text('Last 7 days')], (r: any) => [r.id, r.kind, r.when?.label, r.then?.text, r.enabled ? 'yes' : 'no', r.stats?.last7Days]);
        },
    });
    const set = command(service, {
        command: 'set',
        description: 'Changes the values of a recipe-made flow of the site (param-<field>=...)',
        usage: 'site automations set <site> <id> param-<field>=...',
        example: 'site automations set shop flow:01H... param-message="Hello"',
        permission: SitePermissions.Edit,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site automations set <site> <id> …'));
            const id = need(c, 1, 'site automations set <site> <id> …');
            const params: Record<string, string> = {};
            for (const [key, value] of c.pairs) {
                if (!key.startsWith('param-')) throw new SiteError(`unknown setting "${key}"`, 400, key, 'usage');
                params[key.slice(6)] = value;
            }
            if (!Object.keys(params).length) throw new SiteError('site automations set <site> <id> param-<field>=...', 400, undefined, 'usage');
            await api.editAutomationRecipe(site.id, id, { params }, c.caller);
            c.out.success(`Automation "${id}" changed.`);
        },
    });
    const remove = command(service, {
        command: 'remove',
        mark: 'destructive',
        description: 'Removes a flow a recipe made (flow:<id>), or an action with its flows (action:<id>)',
        usage: 'site automations remove <site> <id> --yes',
        example: 'site automations remove shop flow:01H... --yes',
        permission: SitePermissions.Edit,
        parameters: [yesParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site automations remove <site> <id>'));
            const id = need(c, 1, 'site automations remove <site> <id>');
            if (!confirmed(c, `remove the automation "${id}"`)) return 1;
            await api.removeAutomation(site.id, id, c.caller);
            c.out.success(`Automation "${id}" removed.`);
        },
    });
    const test = command(service, {
        command: 'test',
        description: 'Runs a flow of the site that a form starts once as a test with sample values (field=value words set some)',
        usage: 'site automations test <site> <form> <flow> [<field>=<value>...]',
        example: 'site automations test shop contact site-abc email=a@b.co',
        permission: SitePermissions.Edit,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site automations test <site> <form> <flow>'));
            const form = need(c, 1, 'site automations test <site> <form> <flow>');
            const flow = need(c, 2, 'site automations test <site> <form> <flow>');
            const values: Record<string, string> = {};
            for (const [key, value] of c.pairs) values[key] = value;
            const done = (await api.testFormFlow(site.id, form, flow, { values }, c.caller)) as { runId: string };
            c.out.success(`Test run ${done.runId} started.`);
        },
    });
    return group('automations', 'What a site does: list, set, remove, test', [list, set, remove, test], { fallback: list, example: 'site automations list shop' });
}
