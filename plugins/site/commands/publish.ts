import { col, CliCommandParameterDescriptor, type ICliCommandProcessor } from '@qodalis/server-abstractions';
import { SiteError, SitePermissions } from '../model';
import { SITE_PREFIX } from '../controller';
import type { SiteService } from '../service';
import {
    CLIENT_RENDER, arg, command, confirmed, group, jsonOutParam, need, paging, pagingParams, printJson, printList, resolvePage, resolveSite, yesParam, type Ctx, type Json,
} from './helpers';

const list_ = (value: string | undefined): string[] => (value ? value.split(',').map((x) => x.trim()).filter(Boolean) : []);

export function publishCommand(service: SiteService): ICliCommandProcessor {
    return command(service, {
        command: 'publish',
        mark: 'destructive',
        description: 'Publishes the site again (a new version with the current menus, theme and uploads); --pages publishes pages too, --unpublish takes pages off, --all publishes every draft and changed page',
        usage: 'site publish <site> [--pages <page>,<page>] [--unpublish <page>,<page>] [--all] [--note <text>]',
        example: 'site publish shop --all --note "Spring update"',
        permission: SitePermissions.Publish,
        parameters: [
            new CliCommandParameterDescriptor('pages', 'Pages to publish, separated by commas (id or <site>:<path>)', false, 'string'),
            new CliCommandParameterDescriptor('unpublish', 'Pages to take off, separated by commas', false, 'string'),
            new CliCommandParameterDescriptor('all', 'Publish every draft and changed page', false, 'boolean'),
            new CliCommandParameterDescriptor('note', 'A note kept with the version', false, 'string'),
            yesParam,
        ],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site publish <site>'));
            const ids = async (value: string | undefined) => {
                const out: string[] = [];
                for (const ref of list_(value)) out.push((await resolvePage(c, ref.includes(':') || /^[0-9A-Z]{26}$/.test(ref) ? ref : `${site.id}:${ref}`)).id);
                return out;
            };
            const publish = await ids(arg(c, 'pages'));
            const unpublish = await ids(arg(c, 'unpublish'));
            if (c.command.args?.all === true || c.command.args?.all === 'true') publish.push(...(await service.pagesToPublish(site.id)).filter((id) => !publish.includes(id)));
            if (unpublish.length && !confirmed(c, `take ${unpublish.length} page(s) off the live site`)) return 1;
            if (service.render !== 'server') throw new SiteError(CLIENT_RENDER);
            const note = arg(c, 'note');
            const version = (await service.publish(site.id, { publish, unpublish, ...(note ? { note } : {}) }, c.caller)) as Json;
            c.out.success(`Version ${version.number} is live (${version.fileCount} files).`);
            for (const w of version.warnings ?? []) c.out.warning(String(w));
        },
    });
}

const versionTarget = async (c: Ctx, ref: string): Promise<Json> => {
    if (/^[0-9A-Z]{26}$/.test(ref)) return c.service.getVersion(ref);
    const colon = ref.lastIndexOf(':');
    if (colon <= 0 || !/^\d+$/.test(ref.slice(colon + 1))) throw new SiteError(`version not found: ${ref} (name a version by its id or as <site>:<number>, like shop:3)`, 404);
    const site = await resolveSite(c, ref.slice(0, colon));
    const number = Number(ref.slice(colon + 1));
    for (let page = 1; page < 1000; page++) {
        const { items, total } = (await c.service.listVersions(site.id, { page, size: 100 })) as { items: Json[]; total: number };
        const hit = items.find((v) => v.number === number);
        if (hit) return hit;
        if (page * 100 >= total) break;
    }
    throw new SiteError(`version not found: ${number} of ${site.name}`, 404);
};

export function versionCommands(service: SiteService): ICliCommandProcessor[] {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the versions of a site, newest first; the live one is marked',
        usage: 'site versions list <site> [--page n --size n] [--json]',
        example: 'site versions list shop',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site versions list <site>'));
            printList(c, await service.listVersions(site.id, paging(c).query), 'No versions.', [col.code('Id'), col.number('Number'), col.text('Live'), col.number('Files'), col.datetime('Created'), col.text('Note')], (x: any) => [x.id, x.number, x.active ? 'live' : '', x.fileCount, x.createdAt, x.note], (x: any) => `site versions show ${x.id}`);
        },
    });
    const show = command(service, {
        command: 'show',
        mark: 'read',
        description: 'Shows a version (id or <site>:<number>)',
        usage: 'site versions show <version> [--json]',
        example: 'site versions show shop:3',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const v = (await service.getVersion((await versionTarget(c, need(c, 0, 'site versions show <version>'))).id)) as Json;
            if (c.wantsJson) return void printJson(c, v);
            c.out.keyValue({ Id: v.id, Number: v.number, Live: v.active, Files: v.fileCount, Created: `${v.createdAt} by ${v.createdBy ?? '-'}`, Note: v.note || '-', 'Site revision': v.siteRevision ?? '-' });
        },
    });
    const activate = command(service, {
        command: 'activate',
        mark: 'destructive',
        description: 'Makes a version the live one (a rollback)',
        usage: 'site versions activate <version> --yes',
        example: 'site versions activate shop:2 --yes',
        permission: SitePermissions.Publish,
        parameters: [yesParam],
        async run(c) {
            const v = await versionTarget(c, need(c, 0, 'site versions activate <version> --yes'));
            if (!confirmed(c, `make version ${v.number} the live one`)) return 1;
            const done = (await service.activateVersion(v.id, c.caller)) as Json;
            c.out.success(`Version ${done.number} is live.`);
        },
    });
    const rm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Deletes a version that is not the live one (needs site:admin)',
        usage: 'site versions rm <version> --yes',
        example: 'site versions rm shop:1 --yes',
        permission: SitePermissions.Admin,
        parameters: [yesParam],
        async run(c) {
            const v = await versionTarget(c, need(c, 0, 'site versions rm <version> --yes'));
            if (!confirmed(c, `delete version ${v.number}`)) return 1;
            await service.deleteVersion(v.id, c.caller);
            c.out.success(`Version ${v.number} deleted.`);
        },
    });
    const exportV = command(service, {
        command: 'export',
        mark: 'read',
        description: 'Prints the address that downloads a version as a zip (needs site:admin; a terminal does not carry the file)',
        usage: 'site versions export <version>',
        example: 'site versions export shop:3',
        permission: SitePermissions.Admin,
        async run(c) {
            const v = await versionTarget(c, need(c, 0, 'site versions export <version>'));
            service.requirePermission(c.caller, SitePermissions.Admin);
            c.out.text(`${SITE_PREFIX}/versions/${v.id}/export`);
        },
    });
    return [list, show, activate, rm, exportV];
}

export const versionsGroup = (service: SiteService): ICliCommandProcessor => {
    const subs = versionCommands(service);
    return group('versions', 'Site versions: list, show, activate, rm, export', subs, { fallback: subs[0], example: 'site versions list shop' });
};

export function redirectCommands(service: SiteService): ICliCommandProcessor[] {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the redirects of a site',
        usage: 'site redirects list <site> [--page n --size n] [--json]',
        example: 'site redirects list shop',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site redirects list <site>'));
            printList(c, await service.listRedirects(site.id, paging(c).query), 'No redirects.', [col.code('Id'), col.code('From'), col.code('To'), col.text('Kind')], (r: any) => [r.id, r.fromPath, r.toPath, r.auto ? 'automatic' : 'manual']);
        },
    });
    const add = command(service, {
        command: 'add',
        description: 'Adds a redirect (needs site:publish); the new version has it after the next publish',
        usage: 'site redirects add <site> <from> <to>',
        example: 'site redirects add shop /old /about',
        permission: SitePermissions.Publish,
        async run(c) {
            const usage = 'site redirects add <site> <from> <to>';
            const site = await resolveSite(c, need(c, 0, usage));
            const r = (await service.createRedirect(site.id, { fromPath: need(c, 1, usage), toPath: need(c, 2, usage) }, c.caller)) as Json;
            c.out.success(`Redirect ${r.fromPath} -> ${r.toPath} added (${r.id}).`);
        },
    });
    const rm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Deletes a redirect',
        usage: 'site redirects rm <id> --yes',
        example: 'site redirects rm 01H... --yes',
        permission: SitePermissions.Publish,
        parameters: [yesParam],
        async run(c) {
            const id = need(c, 0, 'site redirects rm <id> --yes');
            if (!confirmed(c, `delete the redirect ${id}`)) return 1;
            await service.deleteRedirect(id, c.caller);
            c.out.success('Redirect deleted.');
        },
    });
    return [list, add, rm];
}

export const redirectsGroup = (service: SiteService): ICliCommandProcessor => {
    const subs = redirectCommands(service);
    return group('redirects', 'Redirects: list, add, rm', subs, { fallback: subs[0], example: 'site redirects list shop' });
};

export function exportCommand(service: SiteService): ICliCommandProcessor {
    return command(service, {
        command: 'export',
        mark: 'read',
        description: 'Prints the address that downloads the live version of a site as a zip',
        usage: 'site export <site>',
        example: 'site export shop',
        permission: SitePermissions.Admin,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site export <site>'));
            if (!site.activeVersionId) throw new SiteError('the site has no live version yet');
            c.out.text(`${SITE_PREFIX}/versions/${site.activeVersionId}/export`);
        },
    });
}

export function flowsGroup(service: SiteService): ICliCommandProcessor {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the flows of the flows plugin that belong to a site (needs flows:read; only with the flows plugin)',
        usage: 'site flows list <site> [--page n --size n] [--json]',
        example: 'site flows list shop',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const flows = service.options.flows?.() as unknown as { list?: (caller: unknown, query: Json) => Promise<{ items: Json[]; total: number }> } | undefined;
            if (!flows?.list) throw new SiteError('the flows plugin is not loaded on this server', 503, undefined, 'flows_unavailable');
            const site = await resolveSite(c, need(c, 0, 'site flows list <site>'));
            const result = await flows.list({ userId: c.caller.userId, userName: c.caller.name, can: (p: string) => c.caller.can(p) }, { ...paging(c).query, scope: `site:${site.id}` });
            printList(c, result, 'No flows for this site.', [col.code('Name'), col.text('Title'), col.text('Enabled'), col.text('Published')], (f: any) => [f.name, f.title, f.enabled ? 'yes' : 'no', f.publishedVersion ?? '-']);
        },
    });
    return group('flows', 'Flows of a site (flows plugin): list', [list], { fallback: list, example: 'site flows list shop', readOnly: true });
}
