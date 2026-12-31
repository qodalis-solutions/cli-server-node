import { CliCommandParameterDescriptor, col, type ICliCommandProcessor } from '@qodalis/server-abstractions';
import { SiteError, SitePermissions } from '../model';
import type { SiteService } from '../service';
import { arg, command, confirmed, group, jsonOutParam, keysHelp, need, paging, pagingParams, printJson, printList, qParam, readPairs, requireStructured, resolveNamed, resolveSite, revisionOf, revisionParam, structured, unchanged, yesParam, type Ctx, type Json, type KeySpec } from './helpers';

const PART_KEYS: KeySpec = { name: { field: 'name', type: 'text' }, kind: { field: 'kind', type: 'text' } };
const KINDS = 'header, footer, shared, snippet or template';

const target = (c: Ctx, usage: string): Promise<Json> => {
    const s = c.service;
    return resolveNamed(c, need(c, 0, usage), 'part', (id, q) => s.listParts(id, q), (id) => s.getPart(id), (p) => `${p.name} (${p.kind}, ${p.id})`);
};

export function partCommands(service: SiteService): ICliCommandProcessor[] {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the parts of a site: headers, footers, shared sections, snippets and templates',
        usage: 'site parts list <site> [--kind <kind>] [--q <text>] [--page n --size n] [--json]',
        example: 'site parts list shop --kind shared',
        permission: SitePermissions.Read,
        parameters: [new CliCommandParameterDescriptor('kind', KINDS, false, 'string'), qParam('the name'), jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site parts list <site>'));
            const kind = arg(c, 'kind');
            const q = arg(c, 'q');
            const result = await service.listParts(site.id, { ...paging(c).query, ...(kind ? { kind } : {}), ...(q ? { q } : {}) });
            printList(c, result, 'No parts.', [col.code('Id'), col.text('Kind'), col.text('Name'), col.number('Revision'), col.datetime('Updated')], (p: any) => [p.id, p.kind, p.name, p.revision, p.updatedAt], (p: any) => `site parts show ${p.id}`);
        },
    });
    const show = command(service, {
        command: 'show',
        mark: 'read',
        description: 'Shows a part (id or <site>:<name>) with its document and where it is used; with --json what `parts set --json` accepts, and the usage',
        usage: 'site parts show <part> [--json]',
        example: 'site parts show shop:"Top bar"',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const part = await target(c, 'site parts show <part>');
            const usage = await service.partUsage(part.id);
            if (c.wantsJson) return void printJson(c, { ...part, usage });
            c.out.text(`${part.name} (${part.kind}), revision ${part.revision}, ${part.updatedAt}`);
            c.out.text(`Used by: ${usage.siteFields.map((f: string) => `site ${f}`).concat(usage.pages.map((p: any) => `page ${p.path} (${p.uses.join(', ')})`), usage.parts.map((p: any) => `part ${p.name}`)).join('; ') || 'nothing'}`);
            c.out.text(JSON.stringify(part.document, null, 2));
        },
    });
    const create = command(service, {
        command: 'create',
        description: `Creates a part of a kind (${KINDS}); a header or footer needs site:design, the others site:edit; the document comes from --json/--file (default: empty)`,
        usage: 'site parts create <site> <kind> <name> [--json <document> | --file <path>]',
        example: 'site parts create shop shared "Signup box" --file /data/signup.json',
        permission: SitePermissions.Edit,
        input: true,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site parts create <site> <kind> <name>'));
            const kind = need(c, 1, 'site parts create <site> <kind> <name>');
            const name = need(c, 2, 'site parts create <site> <kind> <name>');
            const document = await structured(c);
            const part = (await service.createPart(site.id, { kind, name, ...(document !== undefined ? { document } : {}) }, c.caller)) as Json;
            c.out.success(`Part "${part.name}" (${part.kind}) created (${part.id}).`);
        },
    });
    const set = command(service, {
        command: 'set',
        description: `Changes a part: name=<new name>, or the whole part with --json/--file (what show --json prints); ${keysHelp({ name: PART_KEYS.name })}`,
        usage: 'site parts set <part> [name=<name>] [--json <text> | --file <path>] [--revision n]',
        example: 'site parts set shop:"Top bar" name="Main bar"',
        permission: SitePermissions.Edit,
        input: true,
        parameters: [revisionParam],
        async run(c) {
            const part = await target(c, 'site parts set <part> name=<name> | --json <text>');
            const given = await structured(c);
            if (given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given))) throw new SiteError('the value must be a JSON object', 400, 'json');
            const body: Json = { ...((given as Json) ?? {}), ...(await readPairs(c, { name: PART_KEYS.name })) };
            if (!Object.keys(body).length) throw new SiteError('nothing to change: give name=<name> or --json', 400, undefined, 'usage');
            body.revision = revisionOf(c, body, part);
            if (unchanged(body, part, ['name', 'document']) && body.revision === part.revision) return void c.out.info('No change.');
            const saved = (await service.updatePart(part.id, body, c.caller)) as Json;
            c.out.success(`Part "${saved.name}" saved (revision ${saved.revision}).`);
        },
    });
    const cp = command(service, {
        command: 'cp',
        description: 'Duplicates a part as "<name> (copy)"',
        usage: 'site parts cp <part>',
        example: 'site parts cp shop:"Top bar"',
        permission: SitePermissions.Edit,
        async run(c) {
            const copy = (await service.duplicatePart((await target(c, 'site parts cp <part>')).id, c.caller)) as Json;
            c.out.success(`Part copied: "${copy.name}" (${copy.id}).`);
        },
    });
    const rm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Deletes parts (a part that is used cannot be deleted)',
        usage: 'site parts rm <part>... --yes',
        example: 'site parts rm shop:"Signup box" --yes',
        permission: SitePermissions.Edit,
        parameters: [yesParam],
        async run(c) {
            if (!c.plain.length) throw new SiteError('usage: site parts rm <part>... --yes', 400, undefined, 'usage');
            const parts = [];
            for (const ref of c.plain) parts.push(await resolveNamed(c, ref, 'part', (id, q) => service.listParts(id, q), (id) => service.getPart(id), (p) => `${p.name} (${p.kind}, ${p.id})`));
            if (!confirmed(c, `delete ${parts.length} part(s): ${parts.map((p) => p.name).join(', ')}`)) return 1;
            for (const p of parts) await service.deletePart(p.id, c.caller);
            c.out.success(`Deleted ${parts.length} part(s).`);
        },
    });
    const usage = command(service, {
        command: 'usage',
        mark: 'read',
        description: 'Shows the pages, parts and site fields that use a part',
        usage: 'site parts usage <part> [--json]',
        example: 'site parts usage shop:"Top bar"',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const part = await target(c, 'site parts usage <part>');
            const u = await service.partUsage(part.id);
            if (c.wantsJson) return void printJson(c, u);
            c.out.text(`${part.name} is used by: ${u.siteFields.map((f: string) => `site ${f}`).concat(u.pages.map((p: any) => `page ${p.path}`), u.parts.map((p: any) => `part ${p.name}`)).join('; ') || 'nothing'}`);
        },
    });
    const docGet = command(service, {
        command: 'get',
        mark: 'read',
        description: 'Prints the document of a part as JSON, what `doc set` accepts',
        usage: 'site parts doc get <part>',
        example: 'site parts doc get shop:"Top bar"',
        permission: SitePermissions.Read,
        async run(c) {
            printJson(c, (await target(c, 'site parts doc get <part>')).document);
        },
    });
    const docSet = command(service, {
        command: 'set',
        description: 'Replaces the document of a part (a header or footer needs site:design)',
        usage: 'site parts doc set <part> --json <text> | --file <path> [--revision n]',
        example: 'site parts doc set shop:"Top bar" --file /data/top.json',
        permission: SitePermissions.Edit,
        input: true,
        parameters: [revisionParam],
        async run(c) {
            const part = await target(c, 'site parts doc set <part> --json <text> | --file <path>');
            const document = await requireStructured(c, 'site parts doc set <part> --json <text> | --file <path>');
            const revision = revisionOf(c, {}, part);
            if (unchanged({ document }, part, ['document']) && revision === part.revision) return void c.out.info('No change.');
            const saved = (await service.updatePart(part.id, { document, revision }, c.caller)) as Json;
            c.out.success(`Document of "${saved.name}" saved (revision ${saved.revision}).`);
        },
    });
    return [list, show, create, set, cp, rm, usage, group('doc', 'The document of a part: get, set', [docGet, docSet])];
}

export const partsGroup = (service: SiteService): ICliCommandProcessor => {
    const subs = partCommands(service);
    return group('parts', 'Parts (headers, footers, shared sections, snippets, templates): list, show, create, set, cp, rm, usage, doc', subs, { fallback: subs[0], example: 'site parts list shop' });
};
