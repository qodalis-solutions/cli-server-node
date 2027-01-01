import { col, CliCommandParameterDescriptor, type ICliCommandProcessor } from '@qodalis/server-abstractions';
import { isNotFound } from '../media-files';
import { SiteError, SitePermissions } from '../model';
import type { SiteService } from '../service';
import { MAX_THEME_UPLOAD_BYTES } from '../themes';
import { arg, command, confirmed, group, jsonOutParam, need, pagingParams, paging, printJson, printList, qParam, resolveSite, yesParam, type Ctx, type Json } from './helpers';

const PREFIX = '/api/v1/qd/site';
const flag = (c: Ctx, name: string): boolean => {
    const v = c.command.args?.[name];
    return v !== undefined && v !== false && v !== 'false';
};

/** A package of Files, read with the caller's `files:read` (503 when the file service is absent). */
async function readPackage(c: Ctx, path: string): Promise<Buffer> {
    const files = c.service.options.files();
    if (!files) throw new SiteError('the filesystem plugin is not loaded: install reads the package from a file of Files', 503, undefined, 'files_unavailable');
    if (!c.caller.can('files:read')) throw new SiteError('forbidden: missing permission files:read', 403);
    try {
        const stat = await files.stat(path);
        if (stat.type !== 'file') throw new SiteError(`${path} is a folder`, 400, 'file');
        if (stat.size > MAX_THEME_UPLOAD_BYTES) throw new SiteError(`${path} is larger than ${MAX_THEME_UPLOAD_BYTES / 1024 / 1024} MB`, 400, 'file', 'too_large');
        return await files.readBytes(path, stat.size);
    } catch (err) {
        if (err instanceof SiteError) throw err;
        if (isNotFound(err)) throw new SiteError(`file not found: ${path}`, 404, 'file');
        if (err instanceof Error && err.name === 'PermissionDeniedError') throw new SiteError(`forbidden: ${path} is outside the folders of Files`, 403, 'file');
        throw err;
    }
}

const noteWarnings = (c: Ctx, warnings: unknown): void => {
    for (const w of Array.isArray(warnings) ? warnings : []) c.out.warning(typeof w === 'string' ? w : String((w as Json).message ?? w));
};

/** `--header-menu` and `--footer-menu` as menu ids: a name of one of the site's menus or an id. */
async function menuIds(c: Ctx, siteId: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [flagName, field] of [['header-menu', 'headerMenuId'], ['footer-menu', 'footerMenuId']] as const) {
        const given = arg(c, flagName);
        if (!given) continue;
        const menus = ((await c.service.listMenus(siteId, { size: 100 })) as { items: Array<{ id: string; name: string }> }).items;
        const found = menus.find((m) => m.id === given || m.name.toLowerCase() === given.toLowerCase());
        if (!found) throw new Error(`the site has no menu "${given}"`);
        out[field] = found.id;
    }
    return out;
}

const listOf = (c: Ctx, key: string): string[] => (arg(c, key) ?? '').split(',').map((x) => x.trim()).filter(Boolean);

async function addContent(c: Ctx, siteId: string, themeId: string): Promise<void> {
    const done = await c.service.addFromTheme(siteId, { themeId, pages: listOf(c, 'pages'), sections: listOf(c, 'sections') }, c.caller);
    c.out.success(`Added ${done.pages.length} page(s) and ${done.parts.length} section(s) from the theme ${themeId} as drafts; publish to put them live.`);
    noteWarnings(c, done.warnings);
}

export function themesCommands(service: SiteService): ICliCommandProcessor[] {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the installed themes (the looks a site can have): id, name, version, source, and the sites that use each',
        usage: 'site themes list [--q text] [--page n --size n] [--json]',
        example: 'site themes list',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, qParam('the id, name, author or description'), ...pagingParams],
        async run(c) {
            const q = arg(c, 'q');
            const result = await service.themes.list({ ...paging(c).query, ...(q ? { q } : {}) });
            printList(c, result as { items: Json[]; total: number }, 'No themes installed.', [col.code('Id'), col.text('Name'), col.text('Version'), col.text('Source'), col.text('Scripts'), col.text('Used by')], (t: Json) => [t.id, t.name, t.version, t.source, t.hasScripts ? (t.scriptsActive ? 'yes' : 'off') : '-', t.usedBy], (t: Json) => `site themes show ${t.id}`);
        },
    });
    const show = command(service, {
        command: 'show',
        mark: 'read',
        description: 'Shows a theme: its version, author, what it brings (pages, sections, parts, blocks, colour schemes) and the sites that use it',
        usage: 'site themes show <theme> [--json]',
        example: 'site themes show harbor',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const t = (await service.themes.get(need(c, 0, 'site themes show <theme>'))) as Json;
            if (c.wantsJson) return void printJson(c, t);
            c.out.keyValue({ Id: t.id, Name: t.name, Version: t.version, Author: t.author, Description: t.description, Source: t.source, License: t.license ?? '-', Scripts: t.hasScripts ? (t.scriptsActive ? 'yes' : 'yes, not run on this server') : 'no', Size: `${t.size} bytes`, 'Used by': (t.sites as Json[]).map((s) => s.name).join(', ') || '-' });
            const k = t.contents as Json;
            c.out.text(`Brings ${k.pages} page(s), ${k.sections} section(s), ${k.parts} part(s), ${k.blocks} block(s) and ${(k.schemes as Json[]).length} colour scheme(s)${(k.schemes as Json[]).length ? `: ${(k.schemes as Json[]).map((s) => s.id).join(', ')}` : ''}.`);
        },
    });
    const install = command(service, {
        command: 'install',
        description: 'Installs a theme package (a zip of Files, needs files:read; needs site:themes). A bad package is refused with the reasons',
        usage: 'site themes install <file> [--replace] [--downgrade]  |  site themes install <name>[@version] --store [--replace] [--downgrade]',
        example: 'site themes install /data/themes/harbor-3.6.1.zip',
        permission: SitePermissions.Themes,
        parameters: [new CliCommandParameterDescriptor('store', 'Install the theme with this package name from the Plugin store (the argument is the name, `name@version` for one version)', false, 'boolean'), new CliCommandParameterDescriptor('replace', 'Replace the theme when its id is installed', false, 'boolean'), new CliCommandParameterDescriptor('downgrade', 'With --replace: allow an older version', false, 'boolean')],
        async run(c) {
            if (flag(c, 'store')) {
                const given = need(c, 0, 'site themes install <name>[@version] --store');
                const at = given.lastIndexOf('@');
                const name = at > 0 ? given.slice(0, at) : given;
                const version = at > 0 ? given.slice(at + 1) : undefined;
                const { theme, created } = await service.themeStore.install({ name, ...(version ? { version } : {}), ...(flag(c, 'replace') ? { replace: true } : {}), ...(flag(c, 'downgrade') ? { downgrade: true } : {}) }, c.caller);
                c.out.success(`Theme "${String(theme.name)}" ${String(theme.version)} ${created ? 'installed' : `updated from ${String(theme.previousVersion)}`} from the Plugin store${theme.trusted ? '' : theme.hasScripts ? '; its scripts run in the sandbox (site themes trust to change that)' : ''}.`);
                noteWarnings(c, theme.warnings);
                return;
            }
            const path = need(c, 0, 'site themes install <file>');
            const buffer = await readPackage(c, path);
            const { theme, created } = await service.themes.upload({ buffer }, c.caller, { ...(flag(c, 'replace') ? { replace: true } : {}), ...(flag(c, 'downgrade') ? { downgrade: true } : {}) });
            c.out.success(`Theme "${theme.name}" ${theme.version} ${created ? 'installed' : `updated from ${String(theme.previousVersion)}`}.`);
            noteWarnings(c, theme.warnings);
            for (const n of (theme.notes as string[] | undefined) ?? []) c.out.info(n);
        },
    });
    const store = command(service, {
        command: 'store',
        mark: 'read',
        description: 'Lists the themes of the Plugin store (needs site:themes), with the installed version and whether an update is there',
        usage: 'site themes store [q] [--page <n>] [--size <n>]',
        example: 'site themes store harbor',
        permission: SitePermissions.Themes,
        parameters: [jsonOutParam, qParam('the name, title or description'), ...pagingParams],
        async run(c) {
            const q = arg(c, 'q') ?? c.command.value;
            const result = await service.themeStore.list({ ...paging(c).query, ...(q ? { q } : {}) }, c.caller);
            printList(c, result as { items: Json[]; total: number }, 'The Plugin store has no themes.', [col.code('Name'), col.text('Title'), col.text('Latest'), col.text('Publisher'), col.text('Installed'), col.text('Update')], (t: Json) => [t.name, t.title, t.version, (t.publisher as Json | undefined)?.name ?? '-', (t.installed as Json | null)?.version ?? '-', t.update ? 'yes' : '-'], (t: Json) => `site themes install ${String(t.name)} --store`);
        },
    });
    const update = command(service, {
        command: 'update',
        description: 'Updates an installed Plugin store theme to the newest version (needs site:themes)',
        usage: 'site themes update <theme>',
        example: 'site themes update harbor',
        permission: SitePermissions.Themes,
        async run(c) {
            const id = need(c, 0, 'site themes update <theme>');
            const done = await service.themeStore.update(id, c.caller);
            if (done.updated) c.out.success(`Theme "${id}" updated from ${String(done.previousVersion)} to ${String(done.version)}.`);
            else c.out.info(`Theme "${id}" is up to date (${String(done.version)}).`);
        },
    });
    const trust = command(service, {
        command: 'trust',
        mark: 'destructive',
        description: 'Lets the scripts of an installed theme run without the sandbox (on) or puts them back in it (off); needs site:admin. New builds of a site follow it',
        usage: 'site themes trust <theme> on|off',
        example: 'site themes trust harbor on',
        permission: SitePermissions.Admin,
        async run(c) {
            const id = need(c, 0, 'site themes trust <theme> on|off');
            const mode = need(c, 1, 'site themes trust <theme> on|off');
            if (mode !== 'on' && mode !== 'off') throw new Error('site themes trust <theme> on|off');
            const seen = await service.themes.get(id);
            await service.themes.setTrust(id, { trusted: mode === 'on', version: String(seen.version), integrity: String(seen.integrity) }, c.caller);
            c.out.success(`Scripts of the theme "${id}" ${mode === 'on' ? 'are trusted: new builds run them without the sandbox' : 'are no longer trusted'}.`);
        },
    });
    const download = command(service, {
        command: 'download',
        mark: 'read',
        description: 'Prints the address that downloads the package of a theme as a zip (needs site:themes)',
        usage: 'site themes download <theme>',
        example: 'site themes download harbor',
        permission: SitePermissions.Themes,
        async run(c) {
            const id = need(c, 0, 'site themes download <theme>');
            await service.themes.download(id, c.caller);
            c.out.text(`${PREFIX}/themes/${id}/download`);
        },
    });
    const rm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Removes an installed theme (needs site:themes; refused for a bundled theme and while a site uses it)',
        usage: 'site themes rm <theme> --yes',
        example: 'site themes rm my-look --yes',
        permission: SitePermissions.Themes,
        parameters: [yesParam],
        async run(c) {
            const id = need(c, 0, 'site themes rm <theme> --yes');
            if (!confirmed(c, `remove the theme ${id}`)) return 1;
            await service.themes.remove(id, c.caller);
            c.out.success(`Theme ${id} removed.`);
        },
    });
    const apply = command(service, {
        command: 'apply',
        description: 'Puts an installed theme on a site (needs site:design): its colours and fonts and its header and footer; nothing is published. `base` is the built-in look',
        usage: 'site themes apply <site> <theme> [--scheme id] [--keep-tokens] [--keep-chrome] [--header-menu name] [--footer-menu name] [--pages a,b] [--sections a,b]',
        example: 'site themes apply shop harbor --scheme pine',
        permission: SitePermissions.Read,
        parameters: [
            new CliCommandParameterDescriptor('scheme', 'A colour scheme of the theme', false, 'string'),
            new CliCommandParameterDescriptor('keep-tokens', "Keep the site's own colours and fonts", false, 'boolean'),
            new CliCommandParameterDescriptor('keep-chrome', "Keep the site's own header and footer", false, 'boolean'),
            new CliCommandParameterDescriptor('header-menu', "The menu (name or id) the theme's header menu block shows (default: the one the site's header uses, else its first menu)", false, 'string'),
            new CliCommandParameterDescriptor('footer-menu', "The menu the theme's footer menu block shows (default: the one the site's footer uses, else the header's)", false, 'string'),
            new CliCommandParameterDescriptor('pages', 'Also add these ready pages of the theme (ids, separated by commas; needs site:edit)', false, 'string'),
            new CliCommandParameterDescriptor('sections', 'Also add these ready sections of the theme as shared parts (ids, separated by commas)', false, 'string'),
        ],
        async run(c) {
            const usage = 'site themes apply <site> <theme>';
            const site = await resolveSite(c, need(c, 0, usage));
            const themeId = need(c, 1, usage);
            const scheme = arg(c, 'scheme');
            const done = (await service.applyTheme(site.id, { themeId, ...(scheme ? { scheme } : {}), tokens: flag(c, 'keep-tokens') ? 'keep' : 'theme', chrome: flag(c, 'keep-chrome') ? 'keep' : 'theme', ...(await menuIds(c, site.id)) }, c.caller)) as Json;
            c.out.success(`Theme ${done.site.themeId} is on "${done.site.name}" (revision ${done.site.revision}); publish to put it live.`);
            noteWarnings(c, done.warnings);
            if (arg(c, 'pages') || arg(c, 'sections')) await addContent(c, site.id, themeId);
        },
    });
    const add = command(service, {
        command: 'add',
        description: 'Adds ready pages and sections of an installed theme to a site (drafts and shared parts; needs site:edit); nothing is published',
        usage: 'site themes add <site> <theme> [--pages a,b] [--sections a,b]',
        example: 'site themes add shop harbor --pages pricing,contact --sections cta-band',
        permission: SitePermissions.Read,
        parameters: [
            new CliCommandParameterDescriptor('pages', 'Ids of ready pages of the theme, separated by commas', false, 'string'),
            new CliCommandParameterDescriptor('sections', 'Ids of ready sections of the theme, separated by commas', false, 'string'),
        ],
        async run(c) {
            const usage = 'site themes add <site> <theme> [--pages a,b] [--sections a,b]';
            const site = await resolveSite(c, need(c, 0, usage));
            await addContent(c, site.id, need(c, 1, usage));
        },
    });
    const preview = command(service, {
        command: 'preview',
        mark: 'read',
        description: 'Renders a page as it would look with a theme, without changing the site; prints the HTML (or the size with no --json)',
        usage: 'site themes preview <site> <page> [<theme>] [--scheme id] [--json] (a page is its id or a path such as /about)',
        example: 'site themes preview shop /about harbor',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, new CliCommandParameterDescriptor('scheme', 'A colour scheme of the theme', false, 'string')],
        async run(c) {
            const usage = 'site themes preview <site> <page> [<theme>]';
            const site = await resolveSite(c, need(c, 0, usage));
            const ref = need(c, 1, usage);
            const page = await service.findPage(site.id, ref);
            if (!page) throw new SiteError(`page not found: ${ref}`, 404);
            const themeId = c.plain[2];
            const scheme = arg(c, 'scheme');
            const result = (await service.previewPage(site.id, { pageId: page.id, ...(themeId ? { themeId } : {}), ...(scheme ? { scheme } : {}) }, c.caller)) as Json;
            if (c.wantsJson) return void printJson(c, result);
            c.out.text(String(result.html));
        },
    });
    const exportCmd = command(service, {
        command: 'export',
        description: 'Saves a site as a theme package: its colours and fonts, header and footer, and the pages and shared sections you choose (needs site:design and site:themes)',
        usage: 'site themes export <site> <id> --name <text> [--version 1.0.0] [--author <text>] [--description <text>] [--pages /,/about] [--sections a,b] [--replace]',
        example: 'site themes export shop my-look --name "My look" --pages /,/about',
        permission: SitePermissions.Read,
        parameters: [
            new CliCommandParameterDescriptor('name', 'The name of the theme', false, 'string'),
            new CliCommandParameterDescriptor('version', 'Its version (default 1.0.0)', false, 'string'),
            new CliCommandParameterDescriptor('author', 'The author (default: you)', false, 'string'),
            new CliCommandParameterDescriptor('description', 'A short description', false, 'string'),
            new CliCommandParameterDescriptor('pages', 'Pages to include (ids or paths such as /about), separated by commas', false, 'string'),
            new CliCommandParameterDescriptor('sections', 'Shared parts to include as sections (ids or names), separated by commas', false, 'string'),
            new CliCommandParameterDescriptor('replace', 'Replace an installed theme with this id', false, 'boolean'),
        ],
        async run(c) {
            const usage = 'site themes export <site> <id> --name <text>';
            const site = await resolveSite(c, need(c, 0, usage));
            const id = need(c, 1, usage);
            const name = arg(c, 'name');
            if (!name) throw new SiteError(`usage: ${usage}`, 400, undefined, 'usage');
            const list = (key: string) => (arg(c, key) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
            const pages: string[] = [];
            for (const ref of list('pages')) {
                const page = await service.findPage(site.id, ref);
                if (!page) throw new SiteError(`page not found: ${ref}`, 404);
                pages.push(page.id);
            }
            const sections: string[] = [];
            for (const ref of list('sections')) {
                const part = (await service.listParts(site.id, { kind: 'shared', size: 100 } as never)).items.find((p: Json) => p.id === ref || p.name === ref);
                if (!part) throw new SiteError(`shared part not found: ${ref}`, 404);
                sections.push(part.id);
            }
            const { theme, created } = await service.exportTheme(site.id, { id, name, version: arg(c, 'version') ?? '1.0.0', author: arg(c, 'author') ?? c.caller.name ?? 'Unknown', ...(arg(c, 'description') ? { description: arg(c, 'description') } : {}), pages, sections, ...(flag(c, 'replace') ? { replace: true } : {}) }, c.caller);
            c.out.success(`Site "${site.name}" saved as the theme "${theme.name}" ${theme.version} (${created ? 'installed' : 'replaced'}); download it from ${PREFIX}/themes/${id}/download.`);
            noteWarnings(c, theme.warnings);
        },
    });
    return [list, show, install, store, update, trust, download, rm, apply, add, preview, exportCmd];
}

export const themesGroup = (service: SiteService): ICliCommandProcessor => {
    const subs = themesCommands(service);
    return group('themes', 'Installed themes (the looks of sites): list, show, install, store, update, trust, download, rm, apply, add, preview, export', subs, { fallback: subs[0], example: 'site themes list' });
};
