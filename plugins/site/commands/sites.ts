import { col, CliCommandParameterDescriptor } from '@qodalis/server-abstractions';
import { SiteError, SitePermissions } from '../model';
import type { SiteService } from '../service';
import { command, group, inSite, keysHelp, need, printJson, printList, readPairs, resolveSite, revisionOf, structured, confirmed, jsonOutParam, paging, pagingParams, qParam, revisionParam, yesParam, arg, type Ctx, type Json, type KeySpec } from './helpers';
import type { ICliCommandProcessor } from '@qodalis/server-abstractions';

export const SITE_KEYS: KeySpec = {
    name: { field: 'name', type: 'text' },
    title: { field: 'title', type: 'text' },
    description: { field: 'description', type: 'text' },
    language: { field: 'language', type: 'text' },
    path: { field: 'pathPrefix', type: 'text' },
    hosts: { field: 'hosts', type: 'list' },
    'isolate-host': { field: 'isolateHost', type: 'bool' },
    'base-url': { field: 'baseUrl', type: 'text' },
    indexable: { field: 'indexable', type: 'bool' },
    logo: { field: 'logoMediaId', type: 'nullable' },
    favicon: { field: 'faviconMediaId', type: 'nullable' },
    header: { field: 'header', type: 'nullable' },
    footer: { field: 'footer', type: 'nullable' },
    'header-menu': { field: 'headerMenuId', type: 'nullable' },
    'footer-menu': { field: 'footerMenuId', type: 'nullable' },
    'footer-text': { field: 'footerText', type: 'text' },
    'media-folder': { field: 'mediaFolder', type: 'text' },
    'data-collections': { field: 'dataCollections', type: 'list' },
};
const CREATE_KEYS = ['name', 'title', 'description', 'language', 'path', 'hosts', 'base-url', 'indexable'];
const CREATE_SPEC: KeySpec = Object.fromEntries(CREATE_KEYS.map((k) => [k, SITE_KEYS[k]]));

/** The `key=value` words of a site as a body: `logo=`, `favicon=`, `header=`, `footer=`, `header-menu=` and `footer-menu=` name a file, a part or a menu of the site. */
async function siteBody(c: Ctx, site: Json): Promise<Json> {
    const s = c.service;
    return readPairs(c, SITE_KEYS, {
        logo: inSite(c, site.id, 'file', (id, q) => s.listMedia(id, q), (id) => s.getMedia(id)),
        favicon: inSite(c, site.id, 'file', (id, q) => s.listMedia(id, q), (id) => s.getMedia(id)),
        header: inSite(c, site.id, 'part', (id, q) => s.listParts(id, { ...q, kind: 'header' }), (id) => s.getPart(id)),
        footer: inSite(c, site.id, 'part', (id, q) => s.listParts(id, { ...q, kind: 'footer' }), (id) => s.getPart(id)),
        'header-menu': inSite(c, site.id, 'menu', (id, q) => s.listMenus(id, q), (id) => s.getMenu(id)),
        'footer-menu': inSite(c, site.id, 'menu', (id, q) => s.listMenus(id, q), (id) => s.getMenu(id)),
    });
}

const address = (s: Json) => `${s.hosts.length ? s.hosts.join(', ') : '(any host)'}${s.pathPrefix || '/'}`;

function showSite(c: Ctx, s: Json): void {
    if (c.wantsJson) return printJson(c, s);
    c.out.keyValue({
        Id: s.id, Name: s.name, Title: s.title, Language: s.language, Address: address(s), 'Base URL': s.baseUrl || '-', Indexable: s.indexable, Pages: s.pageCount, Revision: s.revision,
        State: s.activeVersionId ? `live (version ${s.activeVersionId})${s.rebuildNeeded ? ', out of date: publish or rebuild' : ''}` : 'not published', 'Header part': s.header ?? '-', 'Footer part': s.footer ?? '-', 'Header menu': s.headerMenuId ?? '-', 'Footer menu': s.footerMenuId ?? '-',
        'Media folder': s.mediaFolder || '(default)', 'Data collections': s.dataCollections.join(', ') || '-',
    });
}

/** `site address <site> [--isolate-host on|off]`: the way to turn the site-only host on or off from a terminal (no request, so nothing to lock out of). */
export function addressCommand(service: SiteService): ICliCommandProcessor {
    return command(service, {
        command: 'address',
        description: 'Shows the address of a site and whether its hosts answer only the site; --isolate-host on|off keeps the Console off the hosts (needs site:admin)',
        usage: 'site address <site> [--isolate-host on|off] [--json]',
        example: 'site address shop --isolate-host on',
        permission: SitePermissions.Read,
        parameters: [new CliCommandParameterDescriptor('isolate-host', 'on: the hosts of the site answer only the site (no Console, no private API, no sockets); off: they serve the Console too', false, 'string'), jsonOutParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site address <site> [--isolate-host on|off]'));
            const wanted = arg(c, 'isolate-host');
            let now = site;
            if (wanted !== undefined) {
                if (!['on', 'off', 'true', 'false'].includes(wanted)) throw new SiteError('--isolate-host is on or off', 400, 'isolate-host', 'usage');
                now = (await service.updateSite(site.id, { isolateHost: wanted === 'on' || wanted === 'true' }, c.caller)) as Json;
            }
            if (c.wantsJson) return void printJson(c, { id: now.id, hosts: now.hosts, pathPrefix: now.pathPrefix, isolateHost: now.isolateHost, sharesConsoleAddress: now.sharesConsoleAddress, scriptsShareConsole: now.scriptsShareConsole });
            c.out.keyValue({ Site: now.name, Address: address(now), 'Console kept off the hosts': now.isolateHost ? 'yes' : 'no', 'Shares the Console address': now.sharesConsoleAddress ? 'yes' : 'no', 'Scripts run on the Console address': now.scriptsShareConsole ? 'yes' : 'no' });
        },
    });
}

export function siteCommands(service: SiteService): ICliCommandProcessor[] {
    const list = command(service, {
        command: 'list',
        description: 'Lists the sites: address, pages and whether a version is live',
        usage: 'site sites list [--q <text>] [--page n --size n] [--json]',
        example: 'site sites list --q shop',
        permission: SitePermissions.Read,
        parameters: [qParam('the name or address'), jsonOutParam, ...pagingParams],
        async run(c) {
            const { query } = paging(c);
            const q = arg(c, 'q');
            const result = await service.listSites({ ...query, ...(q ? { q } : {}) });
            printList(c, result, 'No sites.', [col.code('Id'), col.text('Name'), col.text('Address'), col.text('Hosts'), col.number('Pages'), col.text('State')], (s: any) => [s.id, s.name, s.url, s.hosts.join(', '), s.pageCount, s.activeVersionId ? 'live' : 'not published'], (s: any) => `site sites show ${s.id}`);
        },
    });
    const show = command(service, {
        command: 'show',
        description: 'Shows a site (by id, name or address); with --json what `site sites set --json` accepts',
        usage: 'site sites show <site> [--json]',
        example: 'site sites show shop --json',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            showSite(c, await resolveSite(c, need(c, 0, 'site sites show <site>')));
        },
    });
    const create = command(service, {
        command: 'create',
        description: `Creates a site with its home page (needs site:admin); ${keysHelp(CREATE_SPEC)}; or --json/--file`,
        usage: 'site sites create <name> [key=value...] [--json <text> | --file <path>]',
        example: 'site sites create Shop path=/shop language=en',
        permission: SitePermissions.Admin,
        input: true,
        async run(c) {
            const given = await structured(c);
            const body: Json = { ...(given && typeof given === 'object' ? (given as Json) : {}), ...(await readPairs(c, CREATE_SPEC)) };
            if (c.plain[0] && body.name === undefined) body.name = c.plain[0];
            const site = (await service.createSite(body, c.caller)) as Json;
            c.out.success(`Site "${site.name}" created (${site.id}) at ${address(site)}; its home page is ${site.homePageId}.`);
        },
    });
    const set = command(service, {
        command: 'set',
        description: `Changes a site; ${keysHelp(SITE_KEYS)}; or --json/--file (what show --json prints; theme too); the permission depends on the field (site:design or site:admin)`,
        usage: 'site sites set <site> [key=value...] [--json <text> | --file <path>] [--revision n] [--yes]',
        example: 'site sites set shop name="Shop" language=de indexable=false',
        permission: SitePermissions.Read,
        input: true,
        parameters: [revisionParam, yesParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site sites set <site> key=value...'));
            const given = await structured(c);
            if (given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given))) throw new SiteError('the value must be a JSON object', 400, 'json');
            const body: Json = { ...((given as Json) ?? {}), ...(await siteBody(c, site)) };
            if (!Object.keys(body).length) throw new SiteError(`nothing to change: give key=value words (${Object.keys(SITE_KEYS).join(', ')}) or --json`, 400, undefined, 'usage');
            const revision = revisionOf(c, body);
            if (revision !== undefined) body.revision = revision;
            else delete body.revision;
            const moves = ['pathPrefix', 'hosts', 'baseUrl'].filter((k) => body[k] !== undefined && JSON.stringify(body[k]) !== JSON.stringify(site[k]));
            if (site.activeVersionId && moves.length && !confirmed(c, `move the live site "${site.name}" to a new address (${moves.join(', ')}); a live site is built again with it`)) return 1;
            const result = (await service.updateSite(site.id, body, c.caller)) as Json;
            if (result.revision === site.revision) return void c.out.info('No change.');
            c.out.success(`Site "${result.name}" changed (revision ${result.revision}).`);
            if (result.rebuilt) c.out.info(`The live site was built again at the new address: version ${result.version?.number} is live.`);
            else if (result.rebuildNeeded) c.out.warning('The live site is built by the Console or `site-engine publish`: build and upload it again for the new address.');
        },
    });
    const rm = command(service, {
        command: 'rm',
        description: 'Deletes a site with its pages, versions and links (the files stay in Files; needs site:admin)',
        usage: 'site sites rm <site> --yes',
        example: 'site sites rm shop --yes',
        permission: SitePermissions.Admin,
        parameters: [yesParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site sites rm <site> --yes'));
            if (!confirmed(c, `delete the site "${site.name}" with its ${site.pageCount} page(s), versions and links`)) return 1;
            const disabled = await service.deleteSite(site.id, c.caller);
            c.out.success(`Site "${site.name}" deleted${disabled ? `; ${disabled} flow(s) of it were disabled` : ''}.`);
        },
    });
    const check = command(service, {
        command: 'check-address',
        description: 'Checks an address without saving it: whether it is free and served',
        usage: 'site sites check-address path=<prefix> [hosts=a,b] [site=<site>] [--json]',
        example: 'site sites check-address path=/shop hosts=shop.example.com',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const spec: KeySpec = { path: SITE_KEYS.path, hosts: SITE_KEYS.hosts, site: { field: 'site', type: 'text' } };
            const body = await readPairs(c, spec);
            if (body.site !== undefined) {
                body.siteId = (await resolveSite(c, body.site)).id;
                delete body.site;
            }
            const result = (await service.checkSiteAddress(body, 'http://localhost')) as Json;
            if (c.wantsJson) return void printJson(c, result);
            for (const a of result.addresses) c.out.text(`${a.url}: ${a.state}${a.takenBy ? ` (taken by ${a.takenBy.name})` : ''}`);
            for (const e of result.errors) c.out.error(`${e.field}: ${e.message}`);
            for (const n of result.notes) c.out.info(n === 'console_root_redirect' ? 'The root address goes to the Console on this server.' : n);
            return result.ok ? 0 : 1;
        },
    });
    return [list, show, create, set, rm, check];
}

export const sitesGroup = (service: SiteService): ICliCommandProcessor => {
    const subs = siteCommands(service);
    return group('sites', 'Sites: list, show, create, set, rm, check-address', subs, { fallback: subs[0], example: 'site sites list' });
};

export function infoCommands(service: SiteService): ICliCommandProcessor[] {
    return [
        command(service, {
            command: 'maintenance',
            description: 'Shows, or turns on or off, the maintenance page of one site: while on, every address of the site answers 503 with the message and Retry-After (turning it needs site:admin)',
            usage: 'site maintenance <site> [on|off] [--message <text>] [--retry-after <seconds>] [--json]',
            example: 'site maintenance shop on --message "Back at noon" --retry-after 3600',
            permission: SitePermissions.Read,
            parameters: [
                new CliCommandParameterDescriptor('message', 'The text of the maintenance page (up to 300 characters; with on)', false, 'string'),
                new CliCommandParameterDescriptor('retry-after', 'Seconds the 503 asks clients to wait, 1 to 86400 (default 300; with on)', false, 'string'),
                jsonOutParam,
            ],
            async run(c) {
                const site = await resolveSite(c, need(c, 0, 'site maintenance <site> [on|off]'));
                const mode = c.plain[1];
                if (mode === undefined) {
                    const m = site.maintenance as { message: string; retryAfter?: number } | null | undefined;
                    const state = { siteId: site.id, maintenance: !!m, message: m?.message ?? '', retryAfter: m ? m.retryAfter ?? 300 : null };
                    if (c.wantsJson) return void printJson(c, state);
                    c.out.text(m ? `Site "${site.name}" is in maintenance (503, Retry-After ${state.retryAfter}): ${m.message || 'no message'}` : `Site "${site.name}" is not in maintenance.`);
                    return;
                }
                if (mode !== 'on' && mode !== 'off') throw new Error('site maintenance <site> [on|off] [--message <text>] [--retry-after <seconds>]');
                const retry = arg(c, 'retry-after');
                if (retry !== undefined && !/^\d{1,6}$/.test(retry)) throw new SiteError('--retry-after is a whole number of seconds from 1 to 86400', 400, 'retryAfter');
                const message = arg(c, 'message');
                const done = (await service.setMaintenance(site.id as string, { on: mode === 'on', ...(message !== undefined ? { message } : {}), ...(retry !== undefined ? { retryAfter: Number(retry) } : {}) }, c.caller)) as Json;
                if (c.wantsJson) return void printJson(c, done);
                c.out.success(mode === 'on' ? `Site "${site.name}" is in maintenance (503, Retry-After ${String(done.retryAfter)}).` : `Site "${site.name}" is out of maintenance.`);
            },
        }),
        command(service, {
            command: 'info',
            description: 'The engine, the render mode and the file types uploads accept',
            usage: 'site info [--json]',
            example: 'site info',
            permission: SitePermissions.Read,
            parameters: [jsonOutParam],
            async run(c) {
                const info = service.info();
                if (c.wantsJson) return void printJson(c, info);
                c.out.keyValue({ Engine: `${info.engine} ${info.engineVersion}`, Render: info.render, 'Largest upload (bytes)': info.maxUploadBytes, 'File types': info.mediaTypes.join(', ') });
            },
        }),
        command(service, {
            command: 'stats',
            description: 'How many sites and pages there are and how many submissions are new',
            usage: 'site stats [--json]',
            example: 'site stats',
            permission: SitePermissions.Read,
            parameters: [jsonOutParam],
            async run(c) {
                const stats = await service.stats();
                if (c.wantsJson) return void printJson(c, stats);
                c.out.keyValue({ Sites: stats.sites, Pages: stats.pages, 'New submissions': stats.newSubmissions });
            },
        }),
    ];
}
