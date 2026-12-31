import { CliCommandParameterDescriptor, col, type ICliCommandProcessor } from '@qodalis/server-abstractions';
import { SiteError, SitePermissions } from '../model';
import type { SiteService } from '../service';
import { arg, command, confirmed, group, jsonOutParam, keysHelp, need, paging, pagingParams, printJson, printList, readPairs, resolveSite, structured, unchanged, yesParam, type Ctx, type Json, type KeySpec } from './helpers';

const SET_KEYS: KeySpec = {
    name: { field: 'name', type: 'text' },
    source: { field: 'source', type: 'text' },
    query: { field: 'query', type: 'text' },
    key: { field: 'keyField', type: 'nullable' },
};

/** `--json`/`--file` of a data set: the data set, or a bare list of fields. */
async function setInput(c: Ctx): Promise<Json> {
    const given = await structured(c);
    if (given === undefined) return {};
    if (Array.isArray(given)) return { fields: given };
    if (typeof given !== 'object' || given === null) throw new SiteError('the value must be a JSON object or a list of fields', 400, 'json');
    return given as Json;
}

export function dataCommands(service: SiteService): ICliCommandProcessor[] {
    const collections = command(service, {
        command: 'collections',
        mark: 'read',
        description: 'Lists the collections the server offers a site, and whether the site may use them',
        usage: 'site data collections <site> [--page n --size n] [--json]',
        example: 'site data collections shop',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site data collections <site>'));
            printList(c, await service.listCollections(site.id, paging(c).query, c.caller), 'No collections.', [col.code('Collection'), col.text('Label'), col.text('Key'), col.text('Fields'), col.text('Allowed')], (x: any) => [x.id, x.label, x.keyField ?? '', x.fields.map((f: any) => f.name).join(', '), x.allowed ? 'yes' : 'no']);
        },
    });
    const rows = command(service, {
        command: 'rows',
        mark: 'read',
        description: 'Shows sample rows of a collection the site may use',
        usage: 'site data rows <site> <collection> [--limit n] [--json]',
        example: 'site data rows shop content/articles --limit 5',
        permission: SitePermissions.Read,
        parameters: [new CliCommandParameterDescriptor('limit', 'How many rows (default 20)', false, 'number'), jsonOutParam],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site data rows <site> <collection>'));
            const collection = need(c, 1, 'site data rows <site> <collection>');
            const limit = arg(c, 'limit');
            const result = (await service.sampleRows(site.id, { collection, ...(limit ? { limit: Number(limit) } : {}) }, c.caller)) as Json;
            if (c.wantsJson) return void printJson(c, result);
            if (!result.rows.length) return void c.out.info('No rows.');
            const names = result.fields.map((f: any) => f.name);
            c.out.table(result.rows.map((r: Json) => names.map((n: string) => String(r[n] ?? ''))), names.map((n: string) => col.text(n)));
        },
    });
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the data sets (collections made of a query of the data explorer; needs site:admin)',
        usage: 'site data sets list [--page n --size n] [--json]',
        example: 'site data sets list',
        permission: SitePermissions.Admin,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            printList(c, await service.listDatasets(paging(c).query, c.caller), 'No data sets.', [col.code('Id'), col.text('Name'), col.text('Source'), col.text('Key'), col.text('Fields')], (d: any) => [d.id, d.name, d.source, d.keyField ?? '', String(d.fields.length)], (d: any) => `site data sets show ${d.id}`);
        },
    });
    const show = command(service, {
        command: 'show',
        mark: 'read',
        description: 'Shows a data set; with --json what `sets set --json` accepts',
        usage: 'site data sets show <id> [--json]',
        example: 'site data sets show orders --json',
        permission: SitePermissions.Admin,
        parameters: [jsonOutParam],
        async run(c) {
            const d = (await service.getDataset(need(c, 0, 'site data sets show <id>'), c.caller)) as Json;
            if (c.wantsJson) return void printJson(c, d);
            c.out.keyValue({ Id: d.id, Name: d.name, Source: d.source, Key: d.keyField ?? '-', Collection: d.collection, Query: d.query });
            c.out.table(d.fields.map((f: any) => [f.name, f.label, f.type]), [col.code('Field'), col.text('Label'), col.text('Type')]);
        },
    });
    const create = command(service, {
        command: 'create',
        description: `Creates a data set (needs site:admin and the right to query the source); ${keysHelp(SET_KEYS)}; the fields come from --json/--file (a list of { name, label, type })`,
        usage: 'site data sets create <id> name=<name> source=<source> query=<select> --json <fields> | --file <path>',
        example: 'site data sets create orders name=Orders source=main query="select id, total from orders" --file /data/fields.json',
        permission: SitePermissions.Admin,
        input: true,
        async run(c) {
            const body: Json = { ...(await setInput(c)), ...(await readPairs(c, SET_KEYS)), id: need(c, 0, 'site data sets create <id> name=... source=... query=... --json <fields>') };
            const d = (await service.createDataset(body, c.caller)) as Json;
            c.out.success(`Data set "${d.name}" created: collection ${d.collection}.`);
        },
    });
    const set = command(service, {
        command: 'set',
        description: `Changes a data set (needs site:admin); ${keysHelp(SET_KEYS)}; or --json/--file (what show --json prints)`,
        usage: 'site data sets set <id> [key=value...] [--json <text> | --file <path>]',
        example: 'site data sets set orders query="select id from orders"',
        permission: SitePermissions.Admin,
        input: true,
        async run(c) {
            const id = need(c, 0, 'site data sets set <id> key=value...');
            const current = (await service.getDataset(id, c.caller)) as Json;
            const body: Json = { ...(await setInput(c)), ...(await readPairs(c, SET_KEYS)) };
            if (!Object.keys(body).length) throw new SiteError(`nothing to change: give key=value words (${Object.keys(SET_KEYS).join(', ')}) or --json`, 400, undefined, 'usage');
            if (unchanged(body, current, ['name', 'source', 'query', 'keyField', 'fields'])) return void c.out.info('No change.');
            const d = (await service.updateDataset(id, body, c.caller)) as Json;
            c.out.success(`Data set "${d.name}" saved.`);
        },
    });
    const rm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Deletes a data set (needs site:admin)',
        usage: 'site data sets rm <id> --yes',
        example: 'site data sets rm orders --yes',
        permission: SitePermissions.Admin,
        parameters: [yesParam],
        async run(c) {
            const id = need(c, 0, 'site data sets rm <id> --yes');
            const d = (await service.getDataset(id, c.caller)) as Json;
            if (!confirmed(c, `delete the data set "${d.name}"; sites that show ${d.collection} lose it`)) return 1;
            await service.deleteDataset(id, c.caller);
            c.out.success(`Data set "${d.name}" deleted.`);
        },
    });
    const test = command(service, {
        command: 'test',
        description: 'Runs a query on a source and shows the columns and the first rows, to choose the fields of a data set (needs site:admin)',
        usage: 'site data sets test source=<source> query=<select> [--json]',
        example: 'site data sets test source=main query="select id, total from orders"',
        permission: SitePermissions.Admin,
        parameters: [jsonOutParam],
        async run(c) {
            const body = await readPairs(c, { source: SET_KEYS.source, query: SET_KEYS.query });
            const result = (await service.testDataset(body, c.caller)) as Json;
            if (c.wantsJson) return void printJson(c, result);
            const columns: string[] = (result.columns ?? result.fields ?? []).map((x: any) => (typeof x === 'string' ? x : x.name));
            c.out.table((result.rows ?? []).map((r: Json) => columns.map((n) => String(r[n] ?? ''))), columns.map((n) => col.text(n)));
        },
    });
    const sets = group('sets', 'Data sets: list, show, create, set, rm, test', [list, show, create, set, rm, test], { fallback: list, example: 'site data sets list' });
    return [collections, sets, rows];
}

export const dataGroup = (service: SiteService): ICliCommandProcessor => {
    const subs = dataCommands(service);
    return group('data', 'Dynamic data: collections of a site, data sets, sample rows', subs, { fallback: subs[0], example: 'site data collections shop' });
};
