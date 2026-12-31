import { col, type ICliCommandProcessor } from '@qodalis/server-abstractions';
import { SiteError, SitePermissions } from '../model';
import type { SiteService } from '../service';
import { arg, command, confirmed, group, jsonOutParam, need, paging, pagingParams, printJson, printList, qParam, readPairs, resolveNamed, resolveSite, yesParam, type Ctx, type Json } from './helpers';

const target = (c: Ctx, ref: string): Promise<Json> => {
    const s = c.service;
    return resolveNamed(c, ref, 'file', (id, q) => s.listMedia(id, q), (id) => s.getMedia(id), (m) => `${m.path} (${m.id})`);
};
const usageText = (u: Json): string => u.siteFields.map((f: string) => `site ${f}`).concat(u.pages.map((p: any) => `page ${p.path}`), u.parts.map((p: any) => `part ${p.name}`)).join('; ') || 'nothing';

export function mediaCommands(service: SiteService): ICliCommandProcessor[] {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the files of Files linked to a site',
        usage: 'site media list <site> [--q <text>] [--page n --size n] [--json]',
        example: 'site media list shop --q logo',
        permission: SitePermissions.Read,
        parameters: [qParam('the file name or the alt text'), jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site media list <site>'));
            const q = arg(c, 'q');
            printList(c, await service.listMedia(site.id, { ...paging(c).query, ...(q ? { q } : {}) }), 'No files linked.', [col.code('Id'), col.text('Path'), col.text('Type'), col.number('Bytes'), col.text('Status'), col.text('Alt')], (m: any) => [m.id, m.path, m.mime, m.size, m.status, m.alt], (m: any) => `site media show ${m.id}`);
        },
    });
    const show = command(service, {
        command: 'show',
        mark: 'read',
        description: 'Shows a linked file (id, or <site>:<path in Files> or file name)',
        usage: 'site media show <file> [--json]',
        example: 'site media show shop:/data/site-media/logo.png',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const media = await target(c, need(c, 0, 'site media show <file>'));
            if (c.wantsJson) return void printJson(c, media);
            c.out.keyValue({ Id: media.id, Path: media.path, Type: media.mime, Bytes: media.size, Size: media.width ? `${media.width}x${media.height}` : '-', Alt: media.alt || '-', Status: media.status, Address: media.url });
        },
    });
    const link = command(service, {
        command: 'link',
        description: 'Links a file of Files to a site (needs site:edit and files:read); a terminal cannot upload: put the file in Files first; an image needs alt=',
        usage: 'site media link <site> <path in Files> [alt=<text>] [width=n] [height=n]',
        example: 'site media link shop /data/site-media/logo.png alt="Shop logo"',
        permission: SitePermissions.Edit,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site media link <site> <path in Files>'));
            const path = need(c, 1, 'site media link <site> <path in Files>');
            const body = await readPairs(c, { alt: { field: 'alt', type: 'text' }, width: { field: 'width', type: 'int' }, height: { field: 'height', type: 'int' } });
            const { item, created } = await service.linkMedia(site.id, { path, ...body }, c.caller);
            c.out.success(`${created ? 'Linked' : 'Already linked'}: ${item.path} (${item.id}).`);
        },
    });
    const set = command(service, {
        command: 'set',
        description: 'Changes the alt text of a linked file (needs site:edit)',
        usage: 'site media set <file> alt=<text>',
        example: 'site media set shop:/data/site-media/logo.png alt="New alt text"',
        permission: SitePermissions.Edit,
        async run(c) {
            const media = await target(c, need(c, 0, 'site media set <file> alt=<text>'));
            const body = await readPairs(c, { alt: { field: 'alt', type: 'text' } });
            if (body.alt === undefined) throw new SiteError('nothing to change: give alt=<text> (the keys are: alt)', 400, undefined, 'usage');
            if (body.alt === media.alt) return void c.out.info('No change.');
            const saved = (await service.updateMedia(media.id, body, c.caller)) as Json;
            c.out.success(`Alt text of ${saved.path} saved.`);
        },
    });
    const usage = command(service, {
        command: 'usage',
        mark: 'read',
        description: 'Shows the pages, parts and site fields that use a linked file',
        usage: 'site media usage <file> [--json]',
        example: 'site media usage shop:/data/site-media/logo.png',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const media = await target(c, need(c, 0, 'site media usage <file>'));
            const u = await service.mediaUsage(media.id);
            if (c.wantsJson) return void printJson(c, u);
            c.out.text(`${media.path} is used by: ${usageText(u)}`);
        },
    });
    const rm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Unlinks files from a site (the files stay in Files; refused while a page or the site uses them)',
        usage: 'site media rm <file>... --yes',
        example: 'site media rm shop:/data/site-media/old.png --yes',
        permission: SitePermissions.Edit,
        parameters: [yesParam],
        async run(c) {
            if (!c.plain.length) throw new SiteError('usage: site media rm <file>... --yes', 400, undefined, 'usage');
            const files = [];
            for (const ref of c.plain) files.push(await target(c, ref));
            if (!confirmed(c, `unlink ${files.length} file(s) from their sites: ${files.map((f) => f.path).join(', ')}`)) return 1;
            for (const f of files) await service.deleteMedia(f.id, c.caller);
            c.out.success(`Unlinked ${files.length} file(s).`);
        },
    });
    return [list, show, link, set, usage, rm];
}

export const mediaGroup = (service: SiteService): ICliCommandProcessor => {
    const subs = mediaCommands(service);
    return group('media', 'Files of Files linked to a site: list, show, link, set, usage, rm', subs, { fallback: subs[0], example: 'site media list shop' });
};
