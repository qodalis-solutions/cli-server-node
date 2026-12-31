import { CliCommandParameterDescriptor, col, type CliOutputTone, type ICliCommandProcessor } from '@qodalis/server-abstractions';
import { SiteError, SitePermissions } from '../model';
import type { SiteService } from '../service';
import {
    CLIENT_RENDER, arg, command, confirmed, group, inSite, jsonOutParam, keysHelp, need, paging, pagingParams, printJson, printList, qParam, readPairs, requireStructured, resolvePage, resolveSite, revisionOf, revisionParam, structured,
    unchanged, yesParam, type Ctx, type Json, type KeySpec,
} from './helpers';

export const STATUS_TONES: Record<string, CliOutputTone> = { published: 'success', changed: 'info', draft: 'warning', new: 'warning', read: 'muted', spam: 'error', approved: 'success' };
const PAGE_BODY_KEYS = ['title', 'slug', 'layout', 'document', 'seo', 'inSitemap', 'header', 'footer', 'kind', 'itemCollection'] as const;
const PAGE_KEYS: KeySpec = {
    title: { field: 'title', type: 'text' },
    slug: { field: 'slug', type: 'text' },
    layout: { field: 'layout', type: 'text' },
    kind: { field: 'kind', type: 'text' },
    collection: { field: 'itemCollection', type: 'nullable' },
    'in-sitemap': { field: 'inSitemap', type: 'bool' },
    header: { field: 'header', type: 'text' },
    footer: { field: 'footer', type: 'text' },
    'seo-title': { field: 'seo.title', type: 'text' },
    'seo-description': { field: 'seo.description', type: 'text' },
    'seo-canonical': { field: 'seo.canonicalUrl', type: 'text' },
    'seo-noindex': { field: 'seo.noindex', type: 'bool' },
    'seo-image': { field: 'seo.ogImageMediaId', type: 'nullable' },
};
const CREATE_KEYS: KeySpec = { ...PAGE_KEYS, parent: { field: 'parentId', type: 'nullable' }, template: { field: 'template', type: 'text' } };

function pageResolvers(c: Ctx, siteId: string) {
    const s = c.service;
    return { 'seo-image': inSite(c, siteId, 'file', (id, q) => s.listMedia(id, q), (id) => s.getMedia(id)), parent: async (value: string) => (value === '' || value === 'none' ? null : (await resolvePage(c, value.includes(':') ? value : `${siteId}:${value}`)).id) };
}

const target = async (c: Ctx, usage: string) => resolvePage(c, need(c, 0, usage));

function showPage(c: Ctx, p: Json): void {
    if (c.wantsJson) return printJson(c, p);
    c.out.keyValue({
        Id: p.id, Title: p.title, Path: p.path, State: p.state, Layout: p.layout, Kind: p.kind, Revision: p.revision, 'Published revision': p.publishedRevision ?? '-', 'In sitemap': p.inSitemap, Header: p.header, Footer: p.footer,
        'SEO title': p.seo.title || '-', 'SEO description': p.seo.description || '-', Updated: `${p.updatedAt} by ${p.updatedBy}`, Blocks: p.document.blocks?.length ?? 0,
    });
}

export function pageCommands(service: SiteService): ICliCommandProcessor[] {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the pages of a site in tree order: path, state and layout',
        usage: 'site pages list <site> [--state draft|published|changed] [--q <text>] [--page n --size n] [--json]',
        example: 'site pages list shop --state changed',
        permission: SitePermissions.Read,
        parameters: [new CliCommandParameterDescriptor('state', 'draft, published or changed', false, 'string'), qParam('the title or path'), jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site pages list <site>'));
            const state = arg(c, 'state');
            const q = arg(c, 'q');
            const result = await service.listPages(site.id, { ...paging(c).query, ...(state ? { state } : {}), ...(q ? { q } : {}) });
            printList(c, result, 'No pages.', [col.code('Id'), col.code('Path'), col.text('Title'), col.text('Layout'), col.status('State', STATUS_TONES), col.datetime('Updated')], (p: any) => [p.id, p.path, p.title, p.layout, p.state, p.updatedAt], (p: any) => `site pages show ${p.id}`);
        },
    });
    const show = command(service, {
        command: 'show',
        mark: 'read',
        description: 'Shows a page (id or <site>:<path>); with --json what `site pages set --json` accepts',
        usage: 'site pages show <page> [--json]',
        example: 'site pages show shop:/about --json',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            showPage(c, await target(c, 'site pages show <page>'));
        },
    });
    const create = command(service, {
        command: 'create',
        description: `Creates a page (needs site:edit); ${keysHelp(CREATE_KEYS)}; or --json/--file`,
        usage: 'site pages create <site> <title> [key=value...] [--json <text> | --file <path>]',
        example: 'site pages create shop "About us" slug=about template=blank',
        permission: SitePermissions.Edit,
        input: true,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site pages create <site> <title>'));
            const given = await structured(c);
            const body: Json = { ...((given as Json) ?? {}), ...(await readPairs(c, CREATE_KEYS, pageResolvers(c, site.id))) };
            if (c.plain[1] && body.title === undefined) body.title = c.plain[1];
            const page = (await service.createPage(site.id, body, c.caller)) as Json;
            c.out.success(`Page "${page.title}" created: ${page.path} (${page.id}), a draft.`);
        },
    });
    const set = command(service, {
        command: 'set',
        description: `Changes a page (needs site:edit); ${keysHelp(PAGE_KEYS)}; or --json/--file (what show --json prints); a change saves a new revision`,
        usage: 'site pages set <page> [key=value...] [--json <text> | --file <path>] [--revision n]',
        example: 'site pages set shop:/about title="About us" seo-title="About"',
        permission: SitePermissions.Edit,
        input: true,
        parameters: [revisionParam],
        async run(c) {
            const page = await target(c, 'site pages set <page> key=value...');
            const given = await structured(c);
            const body: Json = { ...((given as Json) ?? {}), ...(await readPairs(c, PAGE_KEYS, pageResolvers(c, page.siteId))) };
            if (!Object.keys(body).length) throw new SiteError(`nothing to change: give key=value words (${Object.keys(PAGE_KEYS).join(', ')}) or --json`, 400, undefined, 'usage');
            body.revision = revisionOf(c, body, page);
            if (unchanged(body, page, PAGE_BODY_KEYS) && body.revision === page.revision) return void c.out.info('No change.');
            const saved = (await service.updatePage(page.id, body, c.caller)) as Json;
            c.out.success(`Page "${saved.title}" saved (revision ${saved.revision}).`);
        },
    });
    const mv = command(service, {
        command: 'mv',
        description: 'Moves a page under another page (or the top, parent=none) and to a position (needs site:edit)',
        usage: 'site pages mv <page> [parent=<page>|none] [position=n]',
        example: 'site pages mv shop:/about parent=shop:/company position=0',
        permission: SitePermissions.Edit,
        async run(c) {
            const page = await target(c, 'site pages mv <page> parent=<page>|none position=n');
            const body = await readPairs(c, { parent: CREATE_KEYS.parent, position: { field: 'position', type: 'int' } }, pageResolvers(c, page.siteId));
            if (body.parentId === undefined) body.parentId = page.parentId;
            const moved = (await service.movePage(page.id, body, c.caller)) as Json;
            c.out.success(`Page "${moved.title}" is now at ${moved.path}.`);
        },
    });
    const cp = command(service, {
        command: 'cp',
        description: 'Duplicates a page as a draft next to it (needs site:edit)',
        usage: 'site pages cp <page>',
        example: 'site pages cp shop:/about',
        permission: SitePermissions.Edit,
        async run(c) {
            const copy = (await service.duplicatePage((await target(c, 'site pages cp <page>')).id, c.caller)) as Json;
            c.out.success(`Page copied: "${copy.title}" at ${copy.path} (${copy.id}), a draft.`);
        },
    });
    const rm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Deletes pages (a published page must be unpublished first; needs site:edit)',
        usage: 'site pages rm <page>... --yes',
        example: 'site pages rm shop:/old --yes',
        permission: SitePermissions.Edit,
        parameters: [yesParam],
        async run(c) {
            if (!c.plain.length) throw new SiteError('usage: site pages rm <page>... --yes', 400, undefined, 'usage');
            const pages = [];
            for (const ref of c.plain) pages.push(await resolvePage(c, ref));
            if (!confirmed(c, `delete ${pages.length} page(s): ${pages.map((p) => p.path).join(', ')}`)) return 1;
            for (const p of pages) await service.deletePage(p.id, c.caller);
            c.out.success(`Deleted ${pages.length} page(s).`);
        },
    });
    const publishing = (name: 'publish' | 'unpublish', description: string) =>
        command(service, {
            command: name,
            mark: 'destructive',
            description,
            usage: `site pages ${name} <page>... [--note <text>]${name === 'unpublish' ? ' --yes' : ''}`,
            example: `site pages ${name} shop:/about${name === 'unpublish' ? ' --yes' : ''}`,
            permission: SitePermissions.Publish,
            parameters: [new CliCommandParameterDescriptor('note', 'A note kept with the new version', false, 'string'), ...(name === 'unpublish' ? [yesParam] : [])],
            async run(c) {
                if (!c.plain.length) throw new SiteError(`usage: site pages ${name} <page>...`, 400, undefined, 'usage');
                const bySite = new Map<string, string[]>();
                const paths: string[] = [];
                for (const ref of c.plain) {
                    const page = await resolvePage(c, ref);
                    bySite.set(page.siteId, [...(bySite.get(page.siteId) ?? []), page.id]);
                    paths.push(page.path);
                }
                if (name === 'unpublish' && !confirmed(c, `take ${paths.join(', ')} off the live site`)) return 1;
                if (service.render !== 'server') throw new SiteError(CLIENT_RENDER);
                const note = arg(c, 'note');
                for (const [siteId, ids] of bySite) {
                    const version = (await service.publish(siteId, { ...(name === 'publish' ? { publish: ids } : { unpublish: ids }), ...(note ? { note } : {}) }, c.caller)) as Json;
                    c.out.success(`${name === 'publish' ? 'Published' : 'Unpublished'} ${ids.length} page(s): version ${version.number} is live.`);
                }
            },
        });
    const revisions = command(service, {
        command: 'revisions',
        mark: 'read',
        description: 'Lists the saved revisions of a page, or with a number shows that revision',
        usage: 'site pages revisions <page> [<revision>] [--page n --size n] [--json]',
        example: 'site pages revisions shop:/about',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const page = await target(c, 'site pages revisions <page> [<revision>]');
            if (c.plain[1] !== undefined) {
                if (!/^\d+$/.test(c.plain[1])) throw new SiteError('revision must be a whole number', 400, 'revision');
                return void printJson(c, await service.getRevision(page.id, Number(c.plain[1])));
            }
            const result = (await service.listRevisions(page.id, paging(c).query)) as { items: any[]; total: number };
            printList(c, result, 'No revisions.', [col.number('Revision'), col.datetime('Saved'), col.text('By')], (r: any) => [r.revision, r.createdAt, r.createdBy]);
        },
    });
    const restore = command(service, {
        command: 'restore',
        description: 'Restores a page to a saved revision; this saves a new revision (needs site:edit)',
        usage: 'site pages restore <page> <revision>',
        example: 'site pages restore shop:/about 3',
        permission: SitePermissions.Edit,
        async run(c) {
            const page = await target(c, 'site pages restore <page> <revision>');
            const n = need(c, 1, 'site pages restore <page> <revision>');
            if (!/^\d+$/.test(n)) throw new SiteError('revision must be a whole number', 400, 'revision');
            const restored = (await service.restoreRevision(page.id, Number(n), c.caller)) as Json;
            c.out.success(`Page "${restored.title}" restored to revision ${n} (saved as revision ${restored.revision}).`);
        },
    });
    const docGet = command(service, {
        command: 'get',
        mark: 'read',
        description: 'Prints the document (blocks) of a page as JSON, what `doc set` accepts',
        usage: 'site pages doc get <page>',
        example: 'site pages doc get shop:/about',
        permission: SitePermissions.Read,
        async run(c) {
            printJson(c, (await target(c, 'site pages doc get <page>')).document);
        },
    });
    const docSet = command(service, {
        command: 'set',
        description: 'Replaces the document of a page with a JSON document (needs site:edit); saves a new revision',
        usage: 'site pages doc set <page> --json <text> | --file <path> [--revision n]',
        example: 'site pages doc set shop:/about --file /data/about.json',
        permission: SitePermissions.Edit,
        input: true,
        parameters: [revisionParam],
        async run(c) {
            const page = await target(c, 'site pages doc set <page> --json <text> | --file <path>');
            const document = await requireStructured(c, 'site pages doc set <page> --json <text> | --file <path>');
            const revision = revisionOf(c, {}, page);
            if (unchanged({ document }, page, ['document']) && revision === page.revision) return void c.out.info('No change.');
            const saved = (await service.updatePage(page.id, { document, revision }, c.caller)) as Json;
            c.out.success(`Document of "${saved.title}" saved (revision ${saved.revision}).`);
        },
    });
    return [list, show, create, set, mv, cp, rm, publishing('publish', 'Publishes pages at their current revision (the whole site is built again)'), publishing('unpublish', 'Takes pages off the site (they become drafts)'), revisions, restore, group('doc', 'The document of a page: get, set', [docGet, docSet])];
}

export const pagesGroup = (service: SiteService): ICliCommandProcessor => {
    const subs = pageCommands(service);
    return group('pages', 'Pages: list, show, create, set, mv, cp, rm, publish, unpublish, revisions, restore, doc', subs, { fallback: subs[0], example: 'site pages list shop' });
};
