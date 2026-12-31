import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdPaging,
    getQdCaller,
    getPositionals,
    hasQdPermission,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { canonicalJson } from '../bundle';
import { isNotFound } from '../media-files';
import { SiteError, SitePermissions } from '../model';
import { explorerCaller, notFoundWithList, SYSTEM_CALLER, type SiteCaller, type SiteService } from '../service';

export type Json = Record<string, any>;

/** The caller of the terminal command being run: the signed-in user, or (a server without sign-in) one who may do everything. */
export function terminalCaller(): SiteCaller {
    const caller = getQdCaller();
    if (!caller) return SYSTEM_CALLER;
    return { name: caller.userName, userId: caller.userId, signedIn: true, can: (p) => hasQdPermission(caller.permissions, p), explorer: explorerCaller(caller) };
}

export const errorText = (err: unknown) => (err instanceof SiteError || err instanceof Error ? err.message : String(err));

/** An id of the plugin (a ULID): a target that looks like one is taken as an id. */
export const ID_LIKE = /^[0-9A-Z]{26}$/;

export const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON (as input of set: the JSON text to apply)', false, 'string');
export const jsonOutParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
export const jsonInParam = new CliCommandParameterDescriptor('json', 'The value as JSON text, what `show --json` prints', false, 'string');
export const fileParam = new CliCommandParameterDescriptor('file', 'The value as a JSON file of Files (needs files:read), what `show --json` prints', false, 'string');
export const yesParam = new CliCommandParameterDescriptor('yes', 'Do it; without it the command only says what it would do', false, 'boolean', ['y']);
export const revisionParam = new CliCommandParameterDescriptor('revision', 'The revision the change is based on (default: the current one, the last writer wins)', false, 'number');
export const pagingParams = [
    ...QdPaging.parameters(20),
    new CliCommandParameterDescriptor('page', 'Page number, from 1 (instead of --skip)', false, 'number'),
    new CliCommandParameterDescriptor('size', 'Rows per page, 1 to 100 (instead of --take)', false, 'number'),
];
export const qParam = (what: string) => new CliCommandParameterDescriptor('q', `Part of ${what}`, false, 'string');

/** What a command works with: the service, the output, the line as words and `key=value` pairs, the caller. */
export interface Ctx {
    service: SiteService;
    out: ICliOutput;
    command: CliProcessCommand;
    caller: SiteCaller;
    /** The words that are not `key=value` pairs: the targets and other values. */
    plain: string[];
    /** The `key=value` words, in order. */
    pairs: Array<[string, string]>;
    /** `--json` was given as a flag (an output command). */
    wantsJson: boolean;
    /** `--yes` or `-y`. */
    yes: boolean;
}

const truthy = (value: unknown) => value === true || value === 'true';

export function makeCtx(service: SiteService, out: ICliOutput, command: CliProcessCommand, structuredInput: boolean): Ctx {
    const words = getPositionals(command);
    const plain: string[] = [];
    const pairs: Array<[string, string]> = [];
    for (const word of words) {
        const eq = word.indexOf('=');
        if (eq > 0 && /^[A-Za-z][A-Za-z0-9.-]*$/.test(word.slice(0, eq))) pairs.push([word.slice(0, eq), word.slice(eq + 1)]);
        else plain.push(word);
    }
    const flagJson = command.args?.json;
    // `--json` takes the next word as its value in some parsers: for an output command that word was a target
    if (!structuredInput && typeof flagJson === 'string' && flagJson !== 'true' && plain.length === 0) plain.push(flagJson);
    return { service, out, command, caller: terminalCaller(), plain, pairs, wantsJson: !structuredInput && flagJson !== undefined && flagJson !== false && flagJson !== 'false', yes: truthy(command.args?.yes) || truthy(command.args?.y) };
}

export const arg = (c: Ctx, name: string): string | undefined => {
    const value = c.command.args?.[name];
    return value === undefined || value === true || value === false ? undefined : String(value);
};

/** The target word at `index`; the usage text when it is missing. */
export function need(c: Ctx, index: number, usage: string): string {
    const value = c.plain[index];
    if (!value) throw new SiteError(`usage: ${usage}`, 400, undefined, 'usage');
    return value;
}

/** `--yes` guard: false (and a note) when the command was not told to go ahead. */
export function confirmed(c: Ctx, what: string): boolean {
    if (c.yes) return true;
    c.out.warning(`Would ${what}. Nothing was changed: run it again with --yes.`);
    return false;
}

export const printJson = (c: Ctx, value: unknown): void => c.out.text(JSON.stringify(value, null, 2));

// ------------------------------------------------------------------ paging and lists

export function paging(c: Ctx): { page: { skip: number; take: number }; query: { page: number; size: number } } {
    const size = arg(c, 'size');
    const pageNumber = arg(c, 'page');
    if (size !== undefined || pageNumber !== undefined) {
        const take = size === undefined ? 20 : Number(size);
        const n = pageNumber === undefined ? 1 : Number(pageNumber);
        if (!Number.isInteger(take) || take < 1 || take > 100) throw new SiteError('size must be a whole number from 1 to 100', 400, 'size');
        if (!Number.isInteger(n) || n < 1) throw new SiteError('page must be a whole number of at least 1', 400, 'page');
        return { page: { skip: (n - 1) * take, take }, query: { page: n, size: take } };
    }
    const page = QdPaging.from(c.command, 20);
    if (page.take > 100) throw new SiteError('take must be a whole number from 1 to 100', 400, 'take');
    const take = page.take;
    return { page: { skip: page.skip, take }, query: { page: Math.floor(page.skip / take) + 1, size: take } };
}

/** Writes a paged list as a table (or the route's JSON with `--json`, or the empty message). */
export function printList<T>(c: Ctx, result: { items: T[]; total: number }, empty: string, columns: any[], row: (item: T) => unknown[], rowCommand?: (item: T) => string): void {
    const { page } = paging(c);
    if (c.wantsJson) return printJson(c, result);
    if (!result.items.length) return c.out.info(empty);
    c.out.table(
        result.items.map(row),
        columns,
        { page, total: result.total, ...(rowCommand ? { rowCommand: result.items.map(rowCommand) } : {}) },
    );
}

/** Every item of a paged list (the lists answer at most 100 a page). */
export async function allPages<T>(read: (query: Json) => Promise<{ items: T[]; total: number }>): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page < 1000; page++) {
        const { items, total } = await read({ page, size: 100 });
        all.push(...items);
        if (all.length >= total || items.length === 0) break;
    }
    return all;
}

// ------------------------------------------------------------------ targets

const candidates = <T>(list: T[], label: (t: T) => string) => list.map(label).join('; ');

/** A site by id, name or address (path prefix, host, base URL); several matches are an error that lists them. */
export async function resolveSite(c: Ctx, ref: string): Promise<Json> {
    const sites = (await allPages((query) => c.service.listSites(query))) as Json[];
    const byId = sites.find((s) => s.id === ref);
    if (byId) return byId;
    const tiers: Json[][] = [
        sites.filter((s) => s.name === ref),
        sites.filter((s) => s.name.toLowerCase() === ref.toLowerCase()),
        sites.filter((s) => s.pathPrefix === ref || s.baseUrl === ref || s.hosts.includes(ref) || s.hosts.some((h: string) => `${h}${s.pathPrefix}` === ref)),
    ];
    for (const tier of tiers) {
        if (tier.length === 1) return tier[0];
        if (tier.length > 1) throw new SiteError(`"${ref}" names more than one site: ${candidates(tier, (s) => `${s.name} (${s.id})`)}; use the id`, 409, undefined, 'ambiguous');
    }
    throw new SiteError(notFoundWithList('site', ref, 'sites', c.caller.can(SitePermissions.Read) ? (sites as Array<{ id: string; name: string }>) : undefined), 404);
}

/** A page by id, or `<site>:<path>` (the site by id, name or address). */
export async function resolvePage(c: Ctx, ref: string): Promise<Json> {
    if (ID_LIKE.test(ref)) return c.service.getPage(ref);
    const colon = ref.lastIndexOf(':');
    if (colon <= 0) throw new SiteError(`page not found: ${ref} (name a page by its id or as <site>:<path>, like shop:/about)`, 404);
    const site = await resolveSite(c, ref.slice(0, colon));
    const path = ref.slice(colon + 1);
    const found = await c.service.findPage(site.id, path.startsWith('/') ? path : `/${path}`);
    if (!found) throw new SiteError(`page not found: ${path} in ${site.name}`, 404);
    return c.service.getPage(found.id);
}

type Named = { id: string; name?: string; path?: string; kind?: string };

/** An id, or `<site>:<name>` in the list the `list` reads for the site (parts, menus, forms: by name; media: by path or file name). */
export async function resolveNamed(c: Ctx, ref: string, what: string, read: (siteId: string, query: Json) => Promise<{ items: any[]; total: number }>, get: (id: string) => Promise<Json>, label: (item: Named) => string = (i) => `${i.name} (${i.id})`): Promise<Json> {
    if (ID_LIKE.test(ref)) return get(ref);
    const colon = ref.indexOf(':');
    if (colon <= 0) throw new SiteError(`${what} not found: ${ref} (name it by its id or as <site>:<name>)`, 404);
    const site = await resolveSite(c, ref.slice(0, colon));
    const name = ref.slice(colon + 1);
    const items = (await allPages((query) => read(site.id, query))) as Named[];
    const hits = items.filter((i) => i.name === name || i.path === name);
    const lower = hits.length ? hits : items.filter((i) => (i.name ?? '').toLowerCase() === name.toLowerCase());
    if (lower.length === 1) return get(lower[0].id);
    if (lower.length > 1) throw new SiteError(`"${name}" names more than one ${what} of ${site.name}: ${candidates(lower, label)}; use the id`, 409, undefined, 'ambiguous');
    if (what === 'form' && items.length) throw new SiteError(notFoundWithList('form', name, `forms of ${site.name}`, items.map((i) => ({ id: i.id, name: i.name ?? '' }))), 404);
    throw new SiteError(`${what} not found: ${name} in ${site.name}`, 404);
}

// ------------------------------------------------------------------ values

export type KeyType = 'text' | 'bool' | 'int' | 'list' | 'nullable';
export type KeySpec = Record<string, { field: string; type: KeyType; help?: string }>;

/** The `key=value` words as a request body; an unknown key is an error naming the allowed ones. */
export function readPairs(c: Ctx, allowed: KeySpec, resolve?: Record<string, (value: string) => Promise<string | null>>): Promise<Json> {
    return (async () => {
        const body: Json = {};
        for (const [key, raw] of c.pairs) {
            const spec = allowed[key];
            if (!spec) throw new SiteError(`unknown key "${key}"; the keys are: ${Object.keys(allowed).join(', ')}`, 400, key, 'unknown_key');
            let value: unknown;
            switch (spec.type) {
                case 'bool':
                    if (!['true', 'false', 'yes', 'no', 'on', 'off'].includes(raw.toLowerCase())) throw new SiteError(`${key} must be true or false`, 400, spec.field);
                    value = ['true', 'yes', 'on'].includes(raw.toLowerCase());
                    break;
                case 'int':
                    if (!/^-?\d+$/.test(raw)) throw new SiteError(`${key} must be a whole number`, 400, spec.field);
                    value = Number(raw);
                    break;
                case 'list':
                    value = raw === '' ? [] : raw.split(',').map((x) => x.trim()).filter(Boolean);
                    break;
                case 'nullable':
                    value = raw === '' || raw === 'none' ? null : raw;
                    break;
                default:
                    value = raw;
            }
            if (resolve?.[key] && typeof value === 'string') value = await resolve[key](value);
            else if (resolve?.[key] && value === null) value = null;
            const dot = spec.field.indexOf('.');
            if (dot > 0) body[spec.field.slice(0, dot)] = { ...(body[spec.field.slice(0, dot)] ?? {}), [spec.field.slice(dot + 1)]: value };
            else body[spec.field] = value;
        }
        return body;
    })();
}

export const keysHelp = (allowed: KeySpec) => `keys: ${Object.keys(allowed).join(', ')}`;

/** A JSON file of Files, read with the caller's `files:read` (503 when the file service is absent). */
export async function readJsonFile(c: Ctx, path: string): Promise<unknown> {
    const files = c.service.options.files();
    if (!files) throw new SiteError('the filesystem plugin is not loaded: --file reads a file of Files; use --json with the text instead', 503, undefined, 'files_unavailable');
    if (!c.caller.can('files:read')) throw new SiteError('forbidden: missing permission files:read', 403);
    let bytes: Buffer;
    try {
        const stat = await files.stat(path);
        if (stat.type !== 'file') throw new SiteError(`${path} is a folder`, 400, 'file');
        if (stat.size > 4 * 1024 * 1024) throw new SiteError(`${path} is larger than 4 MB`, 400, 'file', 'too_large');
        bytes = await files.readBytes(path, stat.size);
    } catch (err) {
        if (err instanceof SiteError) throw err;
        if (isNotFound(err)) throw new SiteError(`file not found: ${path}`, 404, 'file');
        if (err instanceof Error && err.name === 'PermissionDeniedError') throw new SiteError(`forbidden: ${path} is outside the folders of Files`, 403, 'file');
        throw err;
    }
    try {
        return JSON.parse(bytes.toString('utf8'));
    } catch {
        throw new SiteError(`${path} is not valid JSON`, 400, 'file', 'invalid_json');
    }
}

/** The structured value of `--json '<text>'` or `--file <path in Files>`; undefined when neither is given. */
export async function structured(c: Ctx): Promise<unknown | undefined> {
    const text = c.command.args?.json;
    const file = arg(c, 'file');
    const hasText = typeof text === 'string' && text !== 'true';
    if (hasText && file) throw new SiteError('give --json or --file, not both', 400, undefined, 'usage');
    if (file) return readJsonFile(c, file);
    if (hasText) {
        try {
            return JSON.parse(text as string);
        } catch (err) {
            throw new SiteError(`--json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, 400, 'json', 'invalid_json');
        }
    }
    return undefined;
}

/** The structured value, an error when it is missing or not an object (`array` for a list). */
export async function requireStructured(c: Ctx, usage: string, shape: 'object' | 'array' = 'object'): Promise<any> {
    const value = await structured(c);
    if (value === undefined) throw new SiteError(`usage: ${usage}`, 400, undefined, 'usage');
    const ok = shape === 'array' ? Array.isArray(value) : typeof value === 'object' && value !== null && !Array.isArray(value);
    if (!ok) throw new SiteError(shape === 'array' ? 'the value must be a JSON list' : 'the value must be a JSON object', 400, 'json', 'invalid_json');
    return value;
}

/** True when every key of `body` that `current` has already holds the same value (so a set would change nothing). */
export function unchanged(body: Json, current: Json, keys: readonly string[]): boolean {
    return keys.every((key) => {
        if (body[key] === undefined) return true;
        if (key === 'seo' && body.seo && typeof body.seo === 'object') return canonicalJson({ ...current.seo, ...body.seo }) === canonicalJson(current.seo);
        return canonicalJson(body[key]) === canonicalJson(current[key]);
    });
}

/** The revision to send: `--revision`, else the one in the value, else the current one. */
export function revisionOf(c: Ctx, body: Json, current?: Json): number | undefined {
    const flag = arg(c, 'revision');
    if (flag !== undefined) {
        if (!/^\d+$/.test(flag)) throw new SiteError('revision must be a whole number', 400, 'revision');
        return Number(flag);
    }
    return typeof body.revision === 'number' ? body.revision : current?.revision;
}

// ------------------------------------------------------------------ processors

export interface CmdDef {
    command: string;
    description: string;
    usage: string;
    example: string;
    exampleNote?: string;
    permission?: string;
    parameters?: CliCommandParameterDescriptor[];
    /** `read`: the command only reads (a query mark of the assistant); `destructive`: it deletes, or makes something public or runs code for visitors, so it is never granted for a whole conversation. Unmarked: it changes something. */
    mark?: 'read' | 'destructive';
    /** Reads a structured value from `--json '<text>'` / `--file`: `--json` is then input, not the output flag. */
    input?: boolean;
    run(c: Ctx): Promise<number | void>;
}

class Cmd extends CliCommandProcessor {
    command: string;
    description: string;
    acceptsValue = true;
    requiredPermissions?: string[];
    parameters: CliCommandParameterDescriptor[];
    constructor(private readonly service: SiteService, private readonly def: CmdDef) {
        super();
        this.command = def.command;
        this.description = `${def.description} (${def.usage})`;
        this.requiredPermissions = def.permission ? [def.permission] : undefined;
        if (def.mark === 'read') this.readOnly = true;
        if (def.mark === 'destructive') this.destructive = true;
        this.parameters = [...(def.parameters ?? []), ...(def.input ? [jsonInParam, fileParam] : [])];
        this.examples = [{ command: def.example, description: def.exampleNote ?? def.description }];
    }
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            return ((await this.def.run(makeCtx(this.service, out, command, !!this.def.input))) as number | undefined) ?? 0;
        } catch (err) {
            out.error(`Error: ${errorText(err)}`);
            return 1;
        }
    }
}

/** A command made from its definition. */
export const command = (service: SiteService, def: CmdDef): ICliCommandProcessor => new Cmd(service, def);

class Group extends CliCommandProcessor {
    acceptsValue = true;
    processors: ICliCommandProcessor[];
    constructor(readonly command: string, readonly description: string, subs: ICliCommandProcessor[], private readonly fallback?: ICliCommandProcessor, example?: string, readOnly?: boolean) {
        super();
        if (readOnly) this.readOnly = true;
        this.processors = subs;
        if (example) this.examples = [{ command: example }];
    }
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        if (this.fallback?.handleOutputAsync) return (await this.fallback.handleOutputAsync(command, out)) ?? 0;
        out.text(this.description);
        out.list(this.processors.map((p) => `${p.command}: ${p.description}`));
        return 0;
    }
}

/** A group of sub-commands; a bare group runs `fallback` (the list) or lists its sub-commands. */
export const group = (name: string, description: string, subs: ICliCommandProcessor[], options: { fallback?: ICliCommandProcessor; example?: string; readOnly?: boolean } = {}): ICliCommandProcessor =>
    new Group(name, description, subs, options.fallback, options.example, options.readOnly);

/** A resolver of a reference inside one site (for `key=value` words that name a part, menu or file): an id as it is, `none` or empty as null. */
export const inSite =
    (c: Ctx, siteId: string, what: string, read: (siteId: string, query: Json) => Promise<{ items: any[]; total: number }>, get: (id: string) => Promise<Json>) =>
    async (value: string): Promise<string | null> => {
        if (value === '' || value === 'none') return null;
        if (ID_LIKE.test(value)) return value;
        return (await resolveNamed(c, `${siteId}:${value}`, what, read, get)).id;
    };

export const CLIENT_RENDER = 'this server does not render sites: publish from the Console or with `site-engine publish`';
