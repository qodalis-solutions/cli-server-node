import { SitePermissions } from '../model';
import type { SiteService } from '../service';
import { command, confirmed, group, jsonOutParam, need, paging, pagingParams, printList, resolveSite, yesParam } from './helpers';
import { col, type ICliCommandProcessor } from '@qodalis/server-abstractions';

/** `site texts list|set|rm`: the named texts of a site that any text field can show with a binding. */
export function textsGroup(service: SiteService): ICliCommandProcessor {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the named texts of a site',
        usage: 'site texts list <site> [--page n --size n] [--json]',
        example: 'site texts list shop',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site texts list <site>'));
            printList(c, await service.listTexts(site.id, paging(c).query, c.caller), 'No texts.', [col.code('Name'), col.text('Value')], (t: any) => [t.name, t.value]);
        },
    });
    const set = command(service, {
        command: 'set',
        description: 'Sets a named text (a live site that shows it is built again; needs site:edit)',
        usage: 'site texts set <site> <name> <value...>',
        example: 'site texts set shop announcement "Closed on Monday"',
        permission: SitePermissions.Edit,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site texts set <site> <name> <value>'));
            const name = need(c, 1, 'site texts set <site> <name> <value>');
            const value = c.plain.slice(2).join(' ');
            const done = (await service.setText(site.id, name, { value }, c.caller)) as { changed: boolean; rebuilt: boolean };
            c.out.success(done.changed ? `Text "${name}" set${done.rebuilt ? '; the site was built again' : ''}.` : 'No change.');
        },
    });
    const rm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Removes a named text',
        usage: 'site texts rm <site> <name> [force=1] --yes',
        example: 'site texts rm shop announcement --yes',
        permission: SitePermissions.Edit,
        parameters: [yesParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site texts rm <site> <name>'));
            const name = need(c, 1, 'site texts rm <site> <name>');
            if (!confirmed(c, `delete the text "${name}"`)) return 1;
            await service.deleteText(site.id, name, c.caller, { force: c.pairs.some(([k, val]) => k === 'force' && ['1', 'true'].includes(val)) });
            c.out.success(`Text "${name}" removed.`);
        },
    });
    return group('texts', 'Named texts of a site: list, set, rm', [list, set, rm]);
}
