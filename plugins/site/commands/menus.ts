import { col, type ICliCommandProcessor } from '@qodalis/server-abstractions';
import { SiteError, SitePermissions } from '../model';
import type { SiteService } from '../service';
import { command, confirmed, group, jsonOutParam, need, paging, pagingParams, printJson, printList, readPairs, requireStructured, resolveNamed, resolveSite, structured, unchanged, yesParam, type Ctx, type Json } from './helpers';

const target = (c: Ctx, usage: string): Promise<Json> => {
    const s = c.service;
    return resolveNamed(c, need(c, 0, usage), 'menu', (id, q) => s.listMenus(id, q), (id) => s.getMenu(id));
};
const count = (items: Json[]): number => items.reduce((n, i) => n + 1 + (i.children?.length ?? 0), 0);

export function menuCommands(service: SiteService): ICliCommandProcessor[] {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the menus of a site',
        usage: 'site menus list <site> [--page n --size n] [--json]',
        example: 'site menus list shop',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site menus list <site>'));
            printList(c, await service.listMenus(site.id, paging(c).query), 'No menus.', [col.code('Id'), col.text('Name'), col.number('Items'), col.datetime('Updated')], (m: any) => [m.id, m.name, count(m.items), m.updatedAt], (m: any) => `site menus show ${m.id}`);
        },
    });
    const show = command(service, {
        command: 'show',
        mark: 'read',
        description: 'Shows a menu (id or <site>:<name>); with --json what `menus set --json` accepts',
        usage: 'site menus show <menu> [--json]',
        example: 'site menus show shop:Main --json',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const menu = await target(c, 'site menus show <menu>');
            if (c.wantsJson) return void printJson(c, menu);
            c.out.text(`${menu.name} (${menu.id}), ${count(menu.items)} item(s), ${menu.updatedAt}`);
            c.out.tree(menu.items.map((i: any) => ({ label: `${i.label} -> ${i.link.type === 'page' ? `page ${i.link.pageId}` : i.link.url}`, children: (i.children ?? []).map((k: any) => ({ label: `${k.label} -> ${k.link.type === 'page' ? `page ${k.link.pageId}` : k.link.url}` })) })));
        },
    });
    const create = command(service, {
        command: 'create',
        description: 'Creates a menu; the items come from --json/--file (a list; default: empty)',
        usage: 'site menus create <site> <name> [--json <items> | --file <path>]',
        example: 'site menus create shop Main --file /data/main-menu.json',
        permission: SitePermissions.Edit,
        input: true,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site menus create <site> <name>'));
            const name = need(c, 1, 'site menus create <site> <name>');
            const given = await structured(c);
            const items = Array.isArray(given) ? given : given && typeof given === 'object' ? (given as Json).items : undefined;
            const menu = (await service.createMenu(site.id, { name, ...(items !== undefined ? { items } : {}) }, c.caller)) as Json;
            c.out.success(`Menu "${menu.name}" created (${menu.id}).`);
        },
    });
    const set = command(service, {
        command: 'set',
        description: 'Changes a menu: name=<name>, or the whole menu with --json/--file (what show --json prints); a menu of the site design needs site:design',
        usage: 'site menus set <menu> [name=<name>] [--json <text> | --file <path>]',
        example: 'site menus set shop:Main name="Main menu"',
        permission: SitePermissions.Edit,
        input: true,
        async run(c) {
            const menu = await target(c, 'site menus set <menu> name=<name> | --json <text>');
            const given = await structured(c);
            if (given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given))) throw new SiteError('the value must be a JSON object', 400, 'json');
            const body: Json = { ...((given as Json) ?? {}), ...(await readPairs(c, { name: { field: 'name', type: 'text' } })) };
            if (!Object.keys(body).length) throw new SiteError('nothing to change: give name=<name> or --json', 400, undefined, 'usage');
            if (unchanged(body, menu, ['name', 'items'])) return void c.out.info('No change.');
            const saved = (await service.updateMenu(menu.id, body, c.caller)) as Json;
            c.out.success(`Menu "${saved.name}" saved.`);
        },
    });
    const rm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Deletes a menu (refused while the site or a block uses it)',
        usage: 'site menus rm <menu> --yes',
        example: 'site menus rm shop:Footer --yes',
        permission: SitePermissions.Edit,
        parameters: [yesParam],
        async run(c) {
            const menu = await target(c, 'site menus rm <menu> --yes');
            if (!confirmed(c, `delete the menu "${menu.name}"`)) return 1;
            await service.deleteMenu(menu.id, c.caller);
            c.out.success(`Menu "${menu.name}" deleted.`);
        },
    });
    const itemsGet = command(service, {
        command: 'get',
        mark: 'read',
        description: 'Prints the items of a menu as JSON, what `items set` accepts',
        usage: 'site menus items get <menu>',
        example: 'site menus items get shop:Main',
        permission: SitePermissions.Read,
        async run(c) {
            printJson(c, (await target(c, 'site menus items get <menu>')).items);
        },
    });
    const itemsSet = command(service, {
        command: 'set',
        description: 'Replaces the items of a menu with a JSON list: [{ "label": "Home", "link": { "type": "page", "pageId": "..." } }, { "label": "Docs", "link": { "type": "url", "url": "https://..." }, "children": [...] }]',
        usage: 'site menus items set <menu> --json <items> | --file <path>',
        example: 'site menus items set shop:Main --file /data/main-menu.json',
        permission: SitePermissions.Edit,
        input: true,
        async run(c) {
            const menu = await target(c, 'site menus items set <menu> --json <items> | --file <path>');
            const items = await requireStructured(c, 'site menus items set <menu> --json <items> | --file <path>', 'array');
            if (unchanged({ items }, menu, ['items'])) return void c.out.info('No change.');
            const saved = (await service.updateMenu(menu.id, { items }, c.caller)) as Json;
            c.out.success(`Menu "${saved.name}" has ${count(saved.items)} item(s).`);
        },
    });
    return [list, show, create, set, rm, group('items', 'The items of a menu: get, set', [itemsGet, itemsSet])];
}

export const menusGroup = (service: SiteService): ICliCommandProcessor => {
    const subs = menuCommands(service);
    return group('menus', 'Menus: list, show, create, set, rm, items', subs, { fallback: subs[0], example: 'site menus list shop' });
};
