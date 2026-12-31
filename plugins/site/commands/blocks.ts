import { SitePermissions } from '../model';
import type { SiteService } from '../service';
import { command, group, jsonOutParam, need, pagingParams, paging, printJson } from './helpers';
import { col, type ICliCommandProcessor } from '@qodalis/server-abstractions';

/** `site blocks list`: the block packs that other plugins registered (`site.blocks`) and their blocks. */
export function blocksGroup(service: SiteService): ICliCommandProcessor {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the block packs that other plugins added to the builder and their blocks',
        usage: 'site blocks list [--page n --size n] [--json]',
        example: 'site blocks list',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const result = service.listBlockPacks(paging(c).query);
            if (c.wantsJson) return printJson(c, result);
            if (!result.items.length) return c.out.info('No block packs: no plugin has added blocks.');
            const rows = result.items.flatMap((p) => p.blocks.map((b) => [p.id, p.plugin, b.type, b.name, p.scripts ? 'yes' : 'no', p.disabled ? 'off' : 'on']));
            c.out.table(rows, [col.code('Pack'), col.code('Plugin'), col.code('Block'), col.text('Name'), col.text('Script'), col.text('State')], { page: paging(c).page, total: result.total });
        },
    });
    const toggle = (name: 'disable' | 'enable') =>
        command(service, {
            command: name,
            description: name === 'disable' ? 'Switches a block pack off: its blocks become placeholders and its scripts stop running (needs site:admin)' : 'Switches a block pack on again (needs site:admin)',
            usage: `site blocks ${name} <pack>`,
            example: `site blocks ${name} weather`,
            permission: SitePermissions.Admin,
            async run(c) {
                const id = need(c, 0, `site blocks ${name} <pack>`);
                await service.setBlockPackDisabled(id, name === 'disable', c.caller);
                c.out.success(`Block pack "${id}" switched ${name === 'disable' ? 'off' : 'on'}.`);
            },
        });
    return group('blocks', 'Blocks from other plugins: list, disable, enable', [list, toggle('disable'), toggle('enable')]);
}
