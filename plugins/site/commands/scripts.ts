import type { SiteScript } from '@qodalis/site-engine';
import { SitePermissions, SiteError } from '../model';
import type { SiteService } from '../service';
import { command, confirmed, group, jsonOutParam, need, printJson, printList, resolveSite, yesParam, type Ctx } from './helpers';
import { col, type ICliCommandProcessor } from '@qodalis/server-abstractions';

const KEYS = ['name', 'kind', 'preset', 'src', 'code', 'placement', 'consent', 'enabled'] as const;

/** Builds the changes of a script from `key=value` words: the known keys, `value.<name>=` for a preset's values, `attr.<name>=` for attributes, `pages=all|only:id,id|except:id,id`. */
function changes(c: Ctx, from: Partial<SiteScript>): Partial<SiteScript> {
    const out: Record<string, unknown> = { ...from };
    for (const [key, value] of c.pairs) {
        if ((KEYS as readonly string[]).includes(key)) out[key] = key === 'enabled' ? value === 'true' : value;
        else if (key.startsWith('value.')) out.values = { ...(out.values as object | undefined), [key.slice(6)]: value };
        else if (key.startsWith('attr.')) out.attributes = { ...(out.attributes as object | undefined), [key.slice(5)]: value === 'true' ? true : value };
        else if (key === 'pages') {
            if (value === 'all') out.pages = 'all';
            else {
                const m = /^(only|except):(.*)$/.exec(value);
                if (!m) throw new SiteError('pages must be all, only:<id,id> or except:<id,id>', 400, 'pages', 'usage');
                out.pages = { [m[1]]: m[2].split(',').filter(Boolean) };
            }
        } else throw new SiteError(`unknown setting "${key}"`, 400, key, 'usage');
    }
    return out as Partial<SiteScript>;
}

/** `site scripts list|presets|add|set|enable|disable|remove`: the owner's own scripts of a site (needs `site:scripts` to change them). */
export function scriptsGroup(service: SiteService): ICliCommandProcessor {
    const save = async (c: Ctx, siteId: string, scripts: SiteScript[]) => (await service.updateSite(siteId, { scripts }, c.caller)) as { scripts: SiteScript[] };
    const current = async (c: Ctx, siteId: string) => (await service.listScripts(siteId, c.caller)).scripts;
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the scripts of a site and whether the theme\'s own script runs',
        usage: 'site scripts list <site> [--json]',
        example: 'site scripts list shop',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site scripts list <site>'));
            const result = await service.listScripts(site.id, c.caller);
            if (c.wantsJson) return void printJson(c, result);
            printList(c, { items: result.scripts, total: result.scripts.length }, 'No scripts.', [col.code('Id'), col.text('Name'), col.text('Kind'), col.text('Placement'), col.text('Consent'), col.text('On')], (s) => [s.id, s.name, s.kind, s.placement, s.consent, s.enabled ? 'yes' : 'no']);
            if (result.themeScripts.reason === 'site_scripts') c.out.warning('The theme\'s own script is off because the site uses its own scripts; trust the theme to run both.');
        },
    });
    const presets = command(service, {
        command: 'presets',
        mark: 'read',
        description: 'Lists the ready-made scripts (analytics and the like) and the values each asks for',
        usage: 'site scripts presets [--json]',
        example: 'site scripts presets',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const { items } = service.scriptPresets() as { items: Array<{ id: string; label: string; values: Array<{ name: string }> }> };
            if (c.wantsJson) return void printJson(c, items);
            printList(c, { items, total: items.length }, 'No presets.', [col.code('Id'), col.text('Name'), col.text('Values')], (p) => [p.id, p.label, p.values.map((v) => v.name).join(', ')]);
        },
    });
    const add = command(service, {
        command: 'add',
        mark: 'destructive',
        description: 'Adds a script: kind=preset preset=<id> value.<name>=…, kind=external src=https://…, or kind=code code=…',
        usage: 'site scripts add <site> <id> name=<text> kind=preset|external|code [preset=… value.x=… src=… code=…] [placement=head|bodyEnd] [consent=none|analytics|marketing|preferences] [pages=all|only:ids|except:ids]',
        example: 'site scripts add shop stats name="Analytics" kind=preset preset=ga4 value.measurementId=G-ABC123DEF4 consent=analytics',
        permission: SitePermissions.Scripts,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site scripts add <site> <id> …'));
            const id = need(c, 1, 'site scripts add <site> <id> …');
            const scripts = await current(c, site.id);
            if (scripts.some((s) => s.id === id)) throw new SiteError(`a script "${id}" exists: use set`, 409, 'id', 'duplicate');
            const made = changes(c, { id, name: id, enabled: true, placement: 'bodyEnd', pages: 'all', consent: 'none' } as Partial<SiteScript>) as SiteScript;
            await save(c, site.id, [...scripts, made]);
            c.out.success(`Script "${id}" added (publish the site to send it).`);
        },
    });
    const set = command(service, {
        command: 'set',
        mark: 'destructive',
        description: 'Changes a script (same key=value words as add)',
        usage: 'site scripts set <site> <id> key=value…',
        example: 'site scripts set shop stats consent=marketing',
        permission: SitePermissions.Scripts,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site scripts set <site> <id> …'));
            const id = need(c, 1, 'site scripts set <site> <id> …');
            const scripts = await current(c, site.id);
            const found = scripts.find((s) => s.id === id);
            if (!found) throw new SiteError(`no script "${id}"`, 404, undefined, 'not_found');
            await save(c, site.id, scripts.map((s) => (s === found ? (changes(c, s) as SiteScript) : s)));
            c.out.success(`Script "${id}" changed (publish the site to send it).`);
        },
    });
    const toggle = (name: 'enable' | 'disable') =>
        command(service, {
            command: name,
            ...(name === 'enable' ? { mark: 'destructive' as const } : {}),
            description: `${name === 'enable' ? 'Turns a script on' : 'Turns a script off (the entry stays)'}`,
            usage: `site scripts ${name} <site> <id>`,
            example: `site scripts ${name} shop stats`,
            permission: SitePermissions.Scripts,
            async run(c) {
                const site = await resolveSite(c, need(c, 0, `site scripts ${name} <site> <id>`));
                const id = need(c, 1, `site scripts ${name} <site> <id>`);
                const scripts = await current(c, site.id);
                if (!scripts.some((s) => s.id === id)) throw new SiteError(`no script "${id}"`, 404, undefined, 'not_found');
                await save(c, site.id, scripts.map((s) => (s.id === id ? { ...s, enabled: name === 'enable' } : s)));
                c.out.success(`Script "${id}" is ${name === 'enable' ? 'on' : 'off'} (publish the site to send it).`);
            },
        });
    const remove = command(service, {
        command: 'remove',
        mark: 'destructive',
        description: 'Removes a script',
        usage: 'site scripts remove <site> <id> --yes',
        example: 'site scripts remove shop stats --yes',
        permission: SitePermissions.Scripts,
        parameters: [yesParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site scripts remove <site> <id>'));
            const id = need(c, 1, 'site scripts remove <site> <id>');
            if (!confirmed(c, `remove the script "${id}"`)) return 1;
            const scripts = await current(c, site.id);
            if (!scripts.some((s) => s.id === id)) throw new SiteError(`no script "${id}"`, 404, undefined, 'not_found');
            await save(c, site.id, scripts.filter((s) => s.id !== id));
            c.out.success(`Script "${id}" removed.`);
        },
    });
    return group('scripts', 'Scripts of a site: list, presets, add, set, enable, disable, remove', [list, presets, add, set, toggle('enable'), toggle('disable'), remove]);
}
