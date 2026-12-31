import { SitePermissions } from '../model';
import type { SiteService } from '../service';
import { command, group, jsonOutParam, pagingParams, paging, printJson } from './helpers';
import { col, type ICliCommandProcessor } from '@qodalis/server-abstractions';

/** `site blocks list`: the block packs that other plugins registered (`site.blocks`) and their blocks. */
export function blocksGroup(service: SiteService): ICliCommandProcessor {
    const list = command(service, {
        command: 'list',
        description: 'Lists the block packs that other plugins added to the builder and their blocks',
        usage: 'site blocks list [--page n --size n] [--json]',
        example: 'site blocks list',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const result = service.listBlockPacks(paging(c).query);
            if (c.wantsJson) return printJson(c, result);
            if (!result.items.length) return c.out.info('No block packs: no plugin has added blocks.');
            const rows = result.items.flatMap((p) => p.blocks.map((b) => [p.id, b.type, b.name, p.scripts ? 'yes' : 'no', b.needsStorage ? 'yes' : 'no']));
            c.out.table(rows, [col.code('Pack'), col.code('Block'), col.text('Name'), col.text('Script'), col.text('Storage')], { page: paging(c).page, total: result.total });
        },
    });
    return group('blocks', 'Blocks from other plugins: list', [list]);
}
