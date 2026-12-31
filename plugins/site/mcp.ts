import { hasQdPermission } from '@qodalis/server-abstractions';
import { SiteError, SitePermissions } from './model';
import { explorerCaller, SYSTEM_CALLER, type SiteCaller, type SiteService } from './service';

// The server's MCP tool shapes, repeated here so the plugin does not depend on @qodalis/server-node
// (mountPlugin registers `mcpProviders` with the server's MCP endpoint).
type PropertySchema = { type: 'string' | 'integer' | 'boolean' | 'array' | 'object'; description?: string; default?: unknown; items?: { type: 'string' }; enum?: string[] };
type ToolResult = { text: string; structured?: Record<string, unknown>; isError: boolean };
type ToolContext = { auth?: { userId?: string; userName?: string; permissions?: string[] } };

/** An MCP tool of the site plugin (structurally the server's `McpTool`). */
export interface SiteMcpTool {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, PropertySchema>; required: string[]; additionalProperties: false };
    requiredPermissions: string[];
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    call(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

const schema = (properties: Record<string, PropertySchema>, required: string[] = []): SiteMcpTool['inputSchema'] => ({ type: 'object', properties, required, additionalProperties: false });
const json = (value: Record<string, unknown>, text?: string): ToolResult => ({ text: text ?? JSON.stringify(value, null, 2), structured: value, isError: false });

function callerOf(context: ToolContext): SiteCaller {
    const auth = context.auth;
    if (!auth) return SYSTEM_CALLER;
    return { name: auth.userName, userId: auth.userId, signedIn: true, can: (p) => hasQdPermission(auth.permissions, p), explorer: explorerCaller(auth) };
}

const PAGING = { page: { type: 'integer', description: 'Page, from 1', default: 1 }, size: { type: 'integer', description: 'Items per page (1-100)', default: 20 } } as const;
const paging = (args: Record<string, unknown>) => ({ ...(args.page !== undefined ? { page: args.page } : {}), ...(args.size !== undefined ? { size: args.size } : {}) });

/**
 * Site tools: `site_sites_list`, `site_pages_list`, `site_page_get`, `site_blocks_catalog` (`site:read`) and `site_form_submissions_list` (`site:forms`) are
 * read-only; `site_page_create` and `site_page_update` (`site:edit`) and `site_publish` (`site:publish`, an error where the server cannot render) change
 * data and are left out of a read-only server.
 */
export class SiteMcpToolProvider {
    readonly name = 'site';

    constructor(private readonly service: SiteService) {}

    getTools(): SiteMcpTool[] {
        const s = this.service;
        const guarded =
            (fn: (args: Record<string, unknown>, caller: SiteCaller) => Promise<ToolResult>) =>
            async (args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> => {
                try {
                    return await fn(args, callerOf(context));
                } catch (err) {
                    // an unknown site names the sites the caller may read, so a model that guessed an id can pick one
                    if (err instanceof SiteError && err.status === 404 && err.message === 'site not found' && typeof args.siteId === 'string') {
                        return { text: await s.siteNotFoundMessage(args.siteId, callerOf(context)), isError: true };
                    }
                    return { text: err instanceof SiteError || err instanceof Error ? err.message : String(err), isError: true };
                }
            };
        const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((i): i is string => typeof i === 'string') : []);
        return [
            {
                name: 'site_sites_list',
                description: 'Lists the sites: id, name, address, hosts, page count and whether a version is live',
                inputSchema: schema({ ...PAGING }),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => {
                    const result = await s.listSites(paging(args));
                    return json({ ...result }, result.items.map((x) => `${x.id} ${x.name} ${x.url}`).join('\n') || 'No sites');
                }),
            },
            {
                name: 'site_pages_list',
                description: 'Lists the pages of a site in tree order: id, path, title, state (draft, published, changed) and layout. Filter by state or a text in the title or path',
                inputSchema: schema({ siteId: { type: 'string', description: 'The site id' }, state: { type: 'string', description: 'draft, published or changed' }, q: { type: 'string', description: 'Text to search' }, ...PAGING }, ['siteId']),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => {
                    const query = { ...paging(args), ...(typeof args.state === 'string' && args.state ? { state: args.state } : {}), ...(typeof args.q === 'string' && args.q ? { q: args.q } : {}) };
                    const result = await s.listPages(String(args.siteId ?? ''), query);
                    return json({ ...result }, result.items.map((p) => `${p.id} ${p.state.padEnd(9)} ${p.path}: ${p.title}`).join('\n') || 'No pages');
                }),
            },
            {
                name: 'site_page_get',
                description: 'One page with its block document, SEO fields, state and revision (send the revision back to update it)',
                inputSchema: schema({ id: { type: 'string', description: 'The page id' } }, ['id']),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => json({ ...(await s.getPage(String(args.id ?? ''))) })),
            },
            {
                name: 'site_parts_list',
                description: 'The parts of a site: headers, footers, shared sections (shown through the shared block), snippets (saved blocks) and templates (saved pages). Filter by kind or part of the name',
                inputSchema: schema({ siteId: { type: 'string', description: 'The site id' }, kind: { type: 'string', description: 'header, footer, shared, snippet or template' }, q: { type: 'string', description: 'Part of the name' }, ...PAGING }, ['siteId']),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => {
                    const query = { ...paging(args), ...(typeof args.kind === 'string' && args.kind ? { kind: args.kind } : {}), ...(typeof args.q === 'string' && args.q ? { q: args.q } : {}) };
                    const result = await s.listParts(String(args.siteId ?? ''), query);
                    return json({ ...result }, result.items.map((p) => `${p.id} ${p.kind.padEnd(8)} ${p.name} (revision ${p.revision})`).join('\n') || 'No parts');
                }),
            },
            {
                name: 'site_part_get',
                description: 'One part with its block document and revision, and where it is used (the site header or footer, pages, other parts)',
                inputSchema: schema({ id: { type: 'string', description: 'The part id' } }, ['id']),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => {
                    const id = String(args.id ?? '');
                    return json({ ...(await s.getPart(id)), usage: await s.partUsage(id) });
                }),
            },
            {
                name: 'site_themes_list',
                description: 'Lists the installed themes (the looks a site can have): id, name, version, source, whether it brings scripts, and how many sites use it. `base` is the built-in look',
                inputSchema: schema({ q: { type: 'string', description: 'Text to search in the id, name, author and description' }, ...PAGING }),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => {
                    const result = await s.themes.list({ ...paging(args), ...(typeof args.q === 'string' ? { q: args.q } : {}) });
                    return json({ ...result }, result.items.map((x) => `${x.id} ${x.name} ${x.version} (${x.source}, used by ${x.usedBy})`).join('\n') || 'No themes');
                }),
            },
            {
                name: 'site_themes_store_list',
                description: 'Lists the themes of the Plugin store: package name, title, latest version, publisher (and whether it is verified), whether it brings scripts, the installed version and whether an update is there. Needs the store to be configured (otherwise `store_unavailable`)',
                inputSchema: schema({ q: { type: 'string', description: 'Text to search' }, ...PAGING }),
                requiredPermissions: [SitePermissions.Themes],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const result = await s.themeStore.list({ ...paging(args), ...(typeof args.q === 'string' ? { q: args.q } : {}) }, caller);
                    return json({ ...result }, result.items.map((x) => `${String(x.name)} ${String(x.version ?? '')}${x.installed ? ` (installed ${String((x.installed as { version: string }).version)}${x.update ? ', update' : ''})` : ''}`).join('\n') || 'No themes in the store');
                }),
            },
            {
                name: 'site_maintenance_set',
                description: 'Puts one site in maintenance or takes it out (needs site:admin): while on, every address of the site answers 503 with the message and a Retry-After; forms and buttons of the site refuse posts too. Nothing is deleted or unpublished',
                inputSchema: schema(
                    {
                        siteId: { type: 'string', description: 'The site id' },
                        on: { type: 'boolean', description: 'true: in maintenance, false: out of it' },
                        message: { type: 'string', description: 'The text of the maintenance page (up to 300 characters)' },
                        retryAfter: { type: 'integer', description: 'Seconds the 503 asks clients to wait, 1 to 86400 (default 300)' },
                    },
                    ['siteId', 'on'],
                ),
                requiredPermissions: [SitePermissions.Admin],
                call: guarded(async (args, caller) => {
                    const result = (await s.setMaintenance(String(args.siteId ?? ''), { on: args.on, message: args.message, retryAfter: args.retryAfter }, caller)) as { maintenance: boolean };
                    return json({ ...result }, result.maintenance ? 'The site is in maintenance' : 'The site is out of maintenance');
                }),
            },
            {
                name: 'site_theme_apply',
                description: 'Puts an installed theme on a site: its colours and fonts and its header and footer (each can be kept as it is). Nothing is published: publish the site afterwards. The answer has `undo`, which restores the earlier look when sent as `restore`',
                inputSchema: schema(
                    {
                        siteId: { type: 'string', description: 'The site id' },
                        themeId: { type: 'string', description: 'The id of an installed theme (base: the built-in look)' },
                        scheme: { type: 'string', description: 'A colour scheme of the theme' },
                        tokens: { type: 'string', description: 'theme (default) or keep', enum: ['theme', 'keep'] },
                        chrome: { type: 'string', description: 'theme (default) or keep', enum: ['theme', 'keep'] },
                        restore: { type: 'object', description: 'The `undo` of an earlier answer: puts that look back instead of applying a theme' },
                    },
                    ['siteId'],
                ),
                requiredPermissions: [SitePermissions.Design],
                call: guarded(async (args, caller) => {
                    const { siteId, ...body } = args;
                    const done = await s.applyTheme(String(siteId ?? ''), body, caller);
                    return json({ ...done }, `Theme ${String(done.site.themeId)} is on the site (not published)`);
                }),
            },
            {
                name: 'site_actions_list',
                description: 'The actions of a site (what its buttons start): the flow each runs, whether it is on, how often it was pressed and the last refusal',
                inputSchema: schema({ siteId: { type: 'string', description: 'The site id' }, ...PAGING }, ['siteId']),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const result = await s.actions.list(String(args.siteId ?? ''), paging(args), caller);
                    return json({ ...result }, result.items.map((a: any) => `${a.id} ${a.name} (${a.enabled ? 'on' : 'off'}, flow ${a.flow.name ?? a.flow.state}, ${a.stats.total} presses)`).join('\n') || 'No actions');
                }),
            },
            {
                name: 'site_automations_list',
                description: 'What a site does by itself: its buttons, forms, events and schedules, each with the flow it starts, whether it is on and how often it ran in the last 7 days. What a flow was given (addresses, project keys) is shown only to someone who may read flows. Filter by kind (action, form, event, schedule)',
                inputSchema: schema({ siteId: { type: 'string', description: 'The site id' }, kind: { type: 'string', description: 'action, form, event or schedule' }, formId: { type: 'string', description: 'Only what a form starts' }, actionId: { type: 'string', description: 'Only what an action starts' }, ...PAGING }, ['siteId']),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const query = { ...paging(args), ...(typeof args.kind === 'string' && args.kind ? { kind: args.kind } : {}), ...(typeof args.formId === 'string' && args.formId ? { formId: args.formId } : {}), ...(typeof args.actionId === 'string' && args.actionId ? { actionId: args.actionId } : {}) };
                    const result = await s.actions.automations(String(args.siteId ?? ''), query, caller);
                    return json({ ...result }, (result.items as Array<{ id: string; kind: string; enabled: boolean; when: { label: string }; then: { text: string } }>).map((r) => `${r.id} ${r.kind} (${r.enabled ? 'on' : 'off'}): ${r.when.label} -> ${r.then.text}`).join('\n') || 'Nothing yet');
                }),
            },
            {
                name: 'site_scripts_list',
                description: 'The owner\'s own scripts of a site (analytics presets, external scripts, own code), the consent banner texts and whether the theme\'s script runs. Nothing runs until the site is published',
                inputSchema: schema({ siteId: { type: 'string', description: 'The site id' } }, ['siteId']),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const result = await s.listScripts(String(args.siteId ?? ''), caller);
                    return json({ ...result }, result.scripts.map((x) => `${x.id} ${x.name} (${x.kind}, ${x.enabled ? 'on' : 'off'})`).join('\n') || 'No scripts');
                }),
            },
            {
                name: 'site_script_presets_list',
                description: 'The ready-made scripts a site can add (analytics and the like): id, label, what each one needs (its values with a pattern, an example and a default), the hosts it talks to and the consent category it usually goes under. Add one with site_script_set (kind preset)',
                inputSchema: schema({}),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async () => {
                    const result = s.scriptPresets();
                    return json({ ...result }, result.items.map((p: { id: string; label: string }) => `${p.id}: ${p.label}`).join('\n') || 'No presets');
                }),
            },
            {
                name: 'site_script_set',
                description: 'Adds a script to a site, or replaces the one with the same id (other scripts are kept). kind preset (id of a preset with its values), external (an https src) or code (JavaScript). Needs site:scripts; publish the site afterwards',
                inputSchema: schema(
                    {
                        siteId: { type: 'string', description: 'The site id' },
                        revision: { type: 'integer', description: 'The revision of the site you read (from site_sites_list); the call answers 409 conflict when the site changed since. Without it the revision read by this call is used, so two changes at once cannot overwrite each other' },
                        script: { type: 'object', description: 'The script: { id, name, enabled, kind, preset?, values?, src?, attributes?, code?, placement: head|bodyEnd, pages: all|{only:[ids]}|{except:[ids]}, consent: none|analytics|marketing|preferences }' },
                    },
                    ['siteId', 'script'],
                ),
                requiredPermissions: [SitePermissions.Scripts],
                // the script runs in every visitor's browser once the site is published: always asked, never granted for a conversation
                annotations: { destructiveHint: true },
                call: guarded(async (args, caller) => {
                    const siteId = String(args.siteId ?? '');
                    const script = args.script as { id?: unknown } | undefined;
                    // the revision is read before the scripts: a change in between makes the save a 409 instead of a lost update
                    const read = (await s.getSite(siteId)) as { revision: number };
                    const { scripts } = await s.listScripts(siteId, caller);
                    const next = [...scripts.filter((x) => x.id !== script?.id), script as never];
                    const revision = typeof args.revision === 'number' ? args.revision : read.revision;
                    const site = await s.updateSite(siteId, { scripts: next, revision }, caller);
                    return json({ scripts: site.scripts }, `Saved script ${String(script?.id)}; ${site.scripts.length} in all (not published)`);
                }),
            },
            {
                name: 'site_blocks_catalog',
                description: 'The block catalogue: every block type with its category, whether it holds other blocks, and its settings (name, type, required, limits, options). A page document is `{ version: 1, blocks: [{ id, type, settings, children? }] }`',
                inputSchema: schema({ site: { type: 'string', description: 'A site id: its catalogue also has the block styles of its theme and the blocks of the plugins (block packs); without it the engine\'s own catalogue' } }),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => json({ ...(typeof args.site === 'string' && args.site ? await s.catalogOfSite(args.site) : s.catalog()) })),
            },
            {
                name: 'site_block_packs_list',
                description: 'The block packs other plugins added to the builder (for example `weather`): each pack with its blocks (`<plugin>:<name>`), whether it has a script and the public routes the script may call. Use a pack block in a page like any block',
                inputSchema: schema({ ...PAGING }),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args) => {
                    const result = s.listBlockPacks(paging(args));
                    return json({ ...result }, result.items.map((p) => `${p.id}: ${p.blocks.map((b) => b.type).join(', ')}`).join('\n') || 'No block packs');
                }),
            },
            {
                name: 'site_page_create',
                description: 'Creates a draft page: a title, optionally a parent page id, a slug, a layout (default, narrow, landing), a template (blank, landing, about, pricing, contact, faq) or a document',
                inputSchema: schema(
                    {
                        siteId: { type: 'string', description: 'The site id' },
                        title: { type: 'string' },
                        parentId: { type: 'string', description: 'The parent page id; empty for the root' },
                        slug: { type: 'string' },
                        layout: { type: 'string', enum: ['default', 'narrow', 'landing'] },
                        template: { type: 'string', description: 'blank, landing, about, pricing, contact or faq' },
                        document: { type: 'object', description: 'A page document (see site_blocks_catalog); overrides the template' },
                    },
                    ['siteId', 'title'],
                ),
                requiredPermissions: [SitePermissions.Edit],
                call: guarded(async (args, caller) => {
                    const { siteId, ...body } = args;
                    const page = await s.createPage(String(siteId ?? ''), body, caller);
                    return json({ ...page }, `Created page ${page.id} (${page.path})`);
                }),
            },
            {
                name: 'site_page_update',
                description: 'Saves a page: the revision you read is required (a newer one is a conflict); send the fields to change: title, slug, layout, document, seo, inSitemap',
                inputSchema: schema(
                    {
                        id: { type: 'string', description: 'The page id' },
                        revision: { type: 'integer', description: 'The revision you read' },
                        title: { type: 'string' },
                        slug: { type: 'string' },
                        layout: { type: 'string', enum: ['default', 'narrow', 'landing'] },
                        document: { type: 'object', description: 'The whole page document' },
                        seo: { type: 'object', description: '{ title, description, ogImageMediaId, canonicalUrl, noindex }' },
                        inSitemap: { type: 'boolean' },
                    },
                    ['id', 'revision'],
                ),
                requiredPermissions: [SitePermissions.Edit],
                call: guarded(async (args, caller) => {
                    const { id, ...body } = args;
                    const page = await s.updatePage(String(id ?? ''), body, caller);
                    return json({ ...page }, `Saved page ${page.id}: revision ${page.revision}`);
                }),
            },
            {
                name: 'site_publish',
                description: 'Publishes a site: builds the whole site and makes it the live version. Name the pages to publish and to unpublish (both may be empty to publish the site again). Not available where the server cannot render',
                inputSchema: schema(
                    {
                        siteId: { type: 'string', description: 'The site id' },
                        publish: { type: 'array', items: { type: 'string' }, description: 'Page ids to publish at their current revision' },
                        unpublish: { type: 'array', items: { type: 'string' }, description: 'Page ids to take off the site' },
                        note: { type: 'string', description: 'A note kept with the version' },
                    },
                    ['siteId'],
                ),
                requiredPermissions: [SitePermissions.Publish],
                // makes the pages and the whole build public and replaces the live version: always asked, never granted for a conversation
                annotations: { destructiveHint: true },
                call: guarded(async (args, caller) => {
                    const version = await s.publish(String(args.siteId ?? ''), { publish: ids(args.publish), unpublish: ids(args.unpublish), ...(typeof args.note === 'string' ? { note: args.note } : {}) }, caller);
                    return json({ ...version }, `Version ${version.number} is live (${version.fileCount} files)`);
                }),
            },
            {
                name: 'site_data_collections',
                description: 'The collections of data the server offers a site (articles of the content plugin, data sets, forms with public fields, other plugins): id <source>/<collection>, key field, fields with types, and whether the site may use it (allowed). Only allowed collections work in data-list blocks and item pages',
                inputSchema: schema({ siteId: { type: 'string', description: 'The site id' }, ...PAGING }, ['siteId']),
                requiredPermissions: [SitePermissions.Read],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const result = await s.listCollections(String(args.siteId ?? ''), paging(args), caller);
                    return json({ ...result }, result.items.map((c) => `${c.id} ${c.allowed ? 'allowed' : 'not allowed'} key=${c.keyField ?? '-'} fields=${c.fields.map((f) => `${f.name}:${f.type}`).join(',')}`).join('\n') || 'No collections');
                }),
            },
            {
                name: 'site_datasets_list',
                description: 'The data sets: collections made of a query of the data explorer (id, name, source, key field, fields). A site uses one as datasets/<id> once its data collections allow it',
                inputSchema: schema({ ...PAGING }),
                requiredPermissions: [SitePermissions.Admin],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const result = await s.listDatasets(paging(args), caller);
                    return json({ ...result }, result.items.map((d) => `${d.id} ${d.name} source=${d.source} fields=${d.fields.map((f) => f.name).join(',')}`).join('\n') || 'No data sets');
                }),
            },
            {
                name: 'site_form_submissions_list',
                description: 'The submissions of a form, newest first: time, status (new, read, approved, rejected, spam, done), page and the data. Filter by status',
                inputSchema: schema({ formId: { type: 'string', description: 'The form id' }, status: { type: 'string', description: 'new, read, approved, rejected, spam or done' }, ...PAGING }, ['formId']),
                requiredPermissions: [SitePermissions.Forms],
                annotations: { readOnlyHint: true },
                call: guarded(async (args, caller) => {
                    const query = { ...paging(args), ...(typeof args.status === 'string' && args.status ? { status: args.status } : {}) };
                    const result = await s.listSubmissions(String(args.formId ?? ''), query, caller);
                    return json({ ...result }, result.items.map((x) => `${x.id} ${x.status} ${x.createdAt} ${JSON.stringify(x.data)}`).join('\n') || 'No submissions');
                }),
            },
        ];
    }
}

