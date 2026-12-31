import { FlowStepError, hasQdPermission, type FlowStepContext, type FlowStepType } from '@qodalis/server-abstractions';
import { SitePermissions, SiteError, SUBMISSION_STATUSES } from './model';
import type { SiteCaller, SiteService } from './service';

/** The part of the service the steps use. */
export type SiteFlowService = Pick<SiteService, 'findSite' | 'findPage' | 'pagesToPublish' | 'publish' | 'updateSubmission' | 'applyTheme' | 'getSubmission' | 'updateSubmissionValues' | 'deleteSubmission' | 'submissionSiteId' | 'createPage' | 'updatePage' | 'duplicatePage' | 'deletePage' | 'editBlocks' | 'setMenuItem' | 'linkMedia' | 'setMaintenance' | 'findMenu' | 'ownerSiteId' | 'getPage' | 'setText' | 'withFlow'>;

export interface SiteFlowOptions {
    /** What the flow belongs to (`{ plugin: 'site', id }`), or null: a flow scoped to a site may only touch that site. */
    /** The scope of the flow as the running version declares it (`version` 0 or absent: the draft's). */
    scopeOf?(flowId: string, version?: number): Promise<{ plugin: string; id: string } | null>;
}

/** The run's identity as the site service knows it: what the flow grants (a flow lists the permissions it holds), nothing more. */
const callerOf = (ctx: FlowStepContext): SiteCaller => ({ name: ctx.caller.userName, userId: ctx.caller.userId, signedIn: true, can: (permission) => hasQdPermission(ctx.caller.permissions, permission) });

/** A 4xx the config caused is a `config_error` (the flow is wrong, retrying does not help); a 403 and the rest are `step_error`, as in the messaging steps. */
function failure(err: unknown): FlowStepError {
    if (err instanceof FlowStepError) return err;
    if (err instanceof SiteError) return new FlowStepError(err.status >= 400 && err.status < 500 && err.status !== 403 && err.status !== 409 ? 'config_error' : 'step_error', err.message);
    return new FlowStepError('step_error', err instanceof Error ? err.message : String(err));
}

const submissionProperty = { type: 'string', title: 'Submission', description: 'The id of the submission (the event site:form-submitted has it as submissionId)' } as const;
const submissionOf = (ctx: FlowStepContext): string => {
    const id = String(ctx.config.submission ?? '').trim();
    if (!id) throw new FlowStepError('config_error', 'the submission is required');
    return id;
};

const siteProperty = { type: 'string', title: 'Site', description: 'The site (its id or exact name)' } as const;

/**
 * The flow steps of the site plugin, shared with the flows plugin as the service `flows.steps:site` (nothing reads it without the flows plugin): `site.publish`,
 * `site.page.unpublish`, `site.rebuild`, `site.theme.apply` and `site.submission.mark`. Each runs as the flow: the flow must grant the permission the step lists, and the service checks
 * it again for the run's identity.
 */
export function createSiteFlowSteps(service: SiteFlowService, options: SiteFlowOptions = {}): FlowStepType[] {
    // A flow scoped to a site (`scope: { plugin: 'site', id }`) works on that site only: a step naming something of another site fails (`out_of_scope`). The scope is the one the running
    // version declares; it is a guard against mistakes, not a permission (site permissions are global).
    const inScope = async (ctx: FlowStepContext, siteId: string): Promise<void> => {
        const scope = await options.scopeOf?.(ctx.flow.id, ctx.flow.version);
        if (scope && scope.plugin === 'site' && scope.id !== siteId) throw new FlowStepError('out_of_scope', 'this flow belongs to another site');
    };
    const siteOf = async (ctx: FlowStepContext) => {
        const ref = String(ctx.config.site ?? '').trim();
        if (!ref) throw new FlowStepError('config_error', 'the site is required');
        const site = await service.findSite(ref);
        if (!site) throw new FlowStepError('config_error', `unknown site: ${ref}`);
        return site;
    };
    const run = async <T>(work: () => Promise<T>): Promise<T> => {
        try {
            return await work();
        } catch (err) {
            throw failure(err);
        }
    };
    const steps: FlowStepType[] = [
        {
            type: 'site.publish',
            title: 'Publish a site',
            group: 'Site',
            icon: '🌐',
            description: 'Publishes a site: every draft and changed page, or the pages you choose. A new version goes live.',
            ports: ['out'],
            configSchema: {
                type: 'object',
                properties: {
                    site: siteProperty,
                    pages: { type: 'array', title: 'Pages', description: 'The pages to publish (ids or paths such as /about). Empty: every draft and changed page', items: { type: 'string' } },
                    note: { type: 'string', title: 'Note', description: 'Kept with the version (at most 500 characters)' },
                },
                required: ['site'],
            },
            outputSchema: { type: 'object', properties: { versionId: { type: 'string' }, number: { type: 'integer' }, pages: { type: 'integer' } } },
            requiredPermissions: [SitePermissions.Publish],
            async execute(ctx) {
                const site = await siteOf(ctx);
                await inScope(ctx, site.id);
                return run(async () => {
                    const wanted = Array.isArray(ctx.config.pages) ? (ctx.config.pages as unknown[]).map((p) => String(p)).filter(Boolean) : [];
                    const ids: string[] = [];
                    for (const ref of wanted) {
                        const page = await service.findPage(site.id, ref);
                        if (!page) throw new FlowStepError('config_error', `unknown page: ${ref}`);
                        ids.push(page.id);
                    }
                    const publish = wanted.length ? ids : await service.pagesToPublish(site.id);
                    const note = typeof ctx.config.note === 'string' ? ctx.config.note.slice(0, 500) : undefined;
                    const version = await service.publish(site.id, { publish, ...(note ? { note } : {}) }, callerOf(ctx));
                    return { port: 'out', output: { versionId: version.id, number: version.number, pages: publish.length } };
                });
            },
        },
        {
            type: 'site.page.unpublish',
            title: 'Unpublish a page',
            group: 'Site',
            icon: '🌐',
            description: 'Takes a page of a site offline (it stays as a draft). A new version goes live without it.',
            ports: ['out'],
            configSchema: {
                type: 'object',
                properties: { site: siteProperty, page: { type: 'string', title: 'Page', description: 'The page (its id or path such as /about)' } },
                required: ['site', 'page'],
            },
            outputSchema: { type: 'object', properties: { versionId: { type: 'string' }, number: { type: 'integer' }, pageId: { type: 'string' } } },
            requiredPermissions: [SitePermissions.Publish],
            async execute(ctx) {
                const site = await siteOf(ctx);
                await inScope(ctx, site.id);
                return run(async () => {
                    const ref = String(ctx.config.page ?? '').trim();
                    const page = ref ? await service.findPage(site.id, ref) : undefined;
                    if (!page) throw new FlowStepError('config_error', `unknown page: ${ref}`);
                    const version = await service.publish(site.id, { publish: [], unpublish: [page.id], note: `Unpublished ${page.path}` }, callerOf(ctx));
                    return { port: 'out', output: { versionId: version.id, number: version.number, pageId: page.id } };
                });
            },
        },
        {
            type: 'site.theme.apply',
            title: 'Apply a theme to a site',
            group: 'Site',
            icon: '🎨',
            description: 'Puts an installed theme on a site (its colours and fonts, and its header and footer unless you keep them). Nothing is published: add a Publish step to make it live.',
            ports: ['out'],
            configSchema: {
                type: 'object',
                properties: {
                    site: siteProperty,
                    theme: { type: 'string', title: 'Theme', description: 'The id of an installed theme (base is the built-in look)' },
                    scheme: { type: 'string', title: 'Colour scheme', description: 'A colour scheme of the theme; empty: the theme\'s own colours' },
                    tokens: { type: 'string', title: 'Colours and fonts', description: 'theme (default) takes the theme\'s, keep leaves the site\'s own', enum: ['theme', 'keep'] },
                    chrome: { type: 'string', title: 'Header and footer', description: 'theme (default) adds the theme\'s, keep leaves the site\'s own', enum: ['theme', 'keep'] },
                },
                required: ['site', 'theme'],
            },
            outputSchema: { type: 'object', properties: { themeId: { type: 'string' }, themeVersion: { type: 'string' }, tokens: { type: 'boolean' }, chrome: { type: 'boolean' } } },
            requiredPermissions: [SitePermissions.Design],
            async execute(ctx) {
                const site = await siteOf(ctx);
                await inScope(ctx, site.id);
                const theme = String(ctx.config.theme ?? '').trim();
                if (!theme) throw new FlowStepError('config_error', 'the theme is required');
                return run(async () => {
                    const body: Record<string, unknown> = { themeId: theme };
                    for (const key of ['scheme', 'tokens', 'chrome'] as const) if (typeof ctx.config[key] === 'string' && ctx.config[key]) body[key] = ctx.config[key];
                    const done = await service.applyTheme(site.id, body, callerOf(ctx));
                    return { port: 'out', output: { themeId: String(done.site.themeId), themeVersion: String(done.site.themeVersion ?? ''), tokens: done.changes.tokens, chrome: done.changes.chrome } };
                });
            },
        },
        {
            type: 'site.rebuild',
            title: 'Rebuild a site',
            group: 'Site',
            icon: '🌐',
            description: 'Builds the live site again from the pages as they were published (to pick up a new look, menu or data) and makes the new version live. No draft goes live.',
            ports: ['out'],
            configSchema: { type: 'object', properties: { site: siteProperty, note: { type: 'string', title: 'Note', description: 'Kept with the version (at most 500 characters)' } }, required: ['site'] },
            outputSchema: { type: 'object', properties: { versionId: { type: 'string' }, number: { type: 'integer' } } },
            requiredPermissions: [SitePermissions.Publish],
            async execute(ctx) {
                const site = await siteOf(ctx);
                await inScope(ctx, site.id);
                return run(async () => {
                    const note = typeof ctx.config.note === 'string' && ctx.config.note ? ctx.config.note.slice(0, 500) : 'Rebuilt';
                    const version = await service.publish(site.id, { publish: [], unpublish: [], note }, callerOf(ctx));
                    return { port: 'out', output: { versionId: version.id, number: version.number } };
                });
            },
        },
        {
            type: 'site.submission.mark',
            title: 'Mark a form submission',
            group: 'Site',
            icon: '🌐',
            description: 'Marks a submission of a form of a site as read or as spam.',
            ports: ['out'],
            configSchema: {
                type: 'object',
                properties: {
                    submission: { type: 'string', title: 'Submission', description: 'The id of the submission (the event site:form-submitted has it as submissionId)' },
                    status: { type: 'string', title: 'Mark as', enum: ['read', 'spam', 'approved'], default: 'read' },
                },
                required: ['submission', 'status'],
            },
            outputSchema: { type: 'object', properties: { submissionId: { type: 'string' }, status: { type: 'string' } } },
            requiredPermissions: [SitePermissions.Forms],
            async execute(ctx) {
                const id = String(ctx.config.submission ?? '').trim();
                const status = String(ctx.config.status ?? '');
                if (!id) throw new FlowStepError('config_error', 'the submission is required');
                if (!(['read', 'spam', 'approved'] as readonly string[]).includes(status) || !(SUBMISSION_STATUSES as readonly string[]).includes(status)) throw new FlowStepError('config_error', 'status must be read, spam or approved');
                return run(async () => {
                    await inScope(ctx, await service.submissionSiteId(id));
                    await service.updateSubmission(id, { status }, callerOf(ctx));
                    return { port: 'out', output: { submissionId: id, status } };
                });
            },
        },
        {
            type: 'site.submission.get',
            title: 'Read a form submission',
            group: 'Site',
            icon: '🌐',
            description: 'Reads one submission of a form: its values, status and page.',
            ports: ['out'],
            configSchema: { type: 'object', properties: { submission: submissionProperty }, required: ['submission'] },
            outputSchema: { type: 'object', properties: { id: { type: 'string' }, formId: { type: 'string' }, status: { type: 'string' }, data: { type: 'object' }, pagePath: { type: 'string' }, createdAt: { type: 'string' } } },
            requiredPermissions: [SitePermissions.Forms],
            async execute(ctx) {
                const id = submissionOf(ctx);
                return run(async () => {
                    await inScope(ctx, await service.submissionSiteId(id));
                    return { port: 'out', output: await service.getSubmission(id, callerOf(ctx)) };
                });
            },
        },
        {
            type: 'site.submission.set_status',
            title: 'Set the status of a form submission',
            group: 'Site',
            icon: '🌐',
            description: 'new, read, approved, rejected, spam or done. Only approved ones show in a public list of a form with moderation on; the event site:submission-status-changed follows.',
            ports: ['out'],
            configSchema: {
                type: 'object',
                properties: { submission: submissionProperty, status: { type: 'string', title: 'Status', enum: [...SUBMISSION_STATUSES], default: 'approved' } },
                required: ['submission', 'status'],
            },
            outputSchema: { type: 'object', properties: { submissionId: { type: 'string' }, status: { type: 'string' } } },
            requiredPermissions: [SitePermissions.Forms],
            async execute(ctx) {
                const id = submissionOf(ctx);
                const status = String(ctx.config.status ?? '');
                if (!(SUBMISSION_STATUSES as readonly string[]).includes(status)) throw new FlowStepError('config_error', `status must be one of: ${SUBMISSION_STATUSES.join(', ')}`);
                return run(async () => {
                    await inScope(ctx, await service.submissionSiteId(id));
                    await service.updateSubmission(id, { status }, callerOf(ctx));
                    return { port: 'out', output: { submissionId: id, status } };
                });
            },
        },
        {
            type: 'site.submission.update',
            title: 'Set values of a form submission',
            group: 'Site',
            icon: '🌐',
            description: 'Writes values into fields the form declares "set by a flow" (an estimate, a reply). Other fields cannot be written.',
            ports: ['out'],
            configSchema: {
                type: 'object',
                properties: { submission: submissionProperty, values: { type: 'object', title: 'Values', description: 'Field name to value (text, number or boolean)' } },
                required: ['submission', 'values'],
            },
            outputSchema: { type: 'object', properties: { id: { type: 'string' }, data: { type: 'object' } } },
            requiredPermissions: [SitePermissions.Forms],
            async execute(ctx) {
                const id = submissionOf(ctx);
                return run(async () => {
                    await inScope(ctx, await service.submissionSiteId(id));
                    return { port: 'out', output: await service.updateSubmissionValues(id, { values: ctx.config.values }, callerOf(ctx)) };
                });
            },
        },
        {
            type: 'site.submission.delete',
            title: 'Delete a form submission',
            group: 'Site',
            icon: '🌐',
            description: 'Removes one submission for good.',
            ports: ['out'],
            configSchema: { type: 'object', properties: { submission: submissionProperty }, required: ['submission'] },
            outputSchema: { type: 'object', properties: { submissionId: { type: 'string' } } },
            requiredPermissions: [SitePermissions.Forms],
            async execute(ctx) {
                const id = submissionOf(ctx);
                return run(async () => {
                    await inScope(ctx, await service.submissionSiteId(id));
                    await service.deleteSubmission(id, callerOf(ctx));
                    return { port: 'out', output: { submissionId: id } };
                });
            },
        },
        ...pageSteps(),
        ...contentSteps(),
    ];
    // what a step raises goes one hop deeper than its run, with the run's correlation id (the flows plugin's loop guard)
    // The permission is checked before anything is looked up: a run that lacks it cannot learn from the answer whether a site, page or submission exists (the same refusal for an
    // id that is there and one that is not)
    return steps.map((step) => ({
        ...step,
        execute: (ctx: FlowStepContext) =>
            service.withFlow(ctx.caller.flow, async () => {
                const caller = callerOf(ctx);
                for (const permission of step.requiredPermissions ?? []) {
                    if (!caller.can(permission)) throw new FlowStepError('step_error', `forbidden: missing permission ${permission}`);
                }
                return step.execute!(ctx);
            }),
    }));

    function pageSteps(): FlowStepType[] {
        const pageProperty = { type: 'string', title: 'Page', description: 'The id of the page, or its path such as /about (then the site is needed)' } as const;
        /** The id of the page a step names, and the site it is in (a flow scoped to a site stays inside it). */
        const pageIdOf = async (ctx: FlowStepContext): Promise<string> => {
            const ref = String(ctx.config.page ?? '').trim();
            if (!ref) throw new FlowStepError('config_error', 'the page is required');
            let id = ref;
            if (ref.startsWith('/')) {
                const found = await service.findPage((await siteOf(ctx)).id, ref);
                if (!found) throw new FlowStepError('config_error', `the site has no page ${ref}`);
                id = found.id;
            }
            await inScope(ctx, await service.ownerSiteId('page', id).catch((err) => { throw failure(err); }));
            return id;
        };
        const blocksOf = (value: unknown): Record<string, Record<string, unknown>> | undefined => {
            if (value === undefined || value === null || value === '') return undefined;
            if (typeof value !== 'object' || Array.isArray(value) || Object.values(value as object).some((x) => !x || typeof x !== 'object' || Array.isArray(x))) throw new FlowStepError('config_error', 'blocks must be { <block id>: { <field>: <value> } }');
            return value as Record<string, Record<string, unknown>>;
        };
        const edit = SitePermissions.Edit;
        return [
            {
                type: 'site.page.create',
                title: 'Create a page',
                group: 'Site',
                icon: '🌐',
                description: 'Creates a page of a site as a draft (publish it with Publish a site). Without a document it is empty.',
                ports: ['out'],
                configSchema: {
                    type: 'object',
                    properties: {
                        site: siteProperty,
                        title: { type: 'string', title: 'Title' },
                        slug: { type: 'string', title: 'Address', description: 'The last part of the address; made from the title when empty' },
                        parent: { type: 'string', title: 'Under the page', description: 'The id of the parent page; empty: at the top' },
                        document: { type: 'object', title: 'Content', description: 'A page document: { version: 1, blocks: [...] }' },
                    },
                    required: ['site', 'title'],
                },
                outputSchema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, slug: { type: 'string' }, path: { type: 'string' } } },
                requiredPermissions: [edit],
                async execute(ctx) {
                    const site = await siteOf(ctx);
                    await inScope(ctx, site.id);
                    const c = ctx.config;
                    return run(async () => {
                        const page = (await service.createPage(site.id, { title: c.title, ...(c.slug ? { slug: c.slug } : {}), ...(c.parent ? { parentId: c.parent } : {}), ...(c.document ? { document: c.document } : {}) }, callerOf(ctx))) as Record<string, unknown>;
                        return { port: 'out', output: { id: page.id, title: page.title, slug: page.slug, path: (await service.findPage(site.id, String(page.id)))?.path ?? null } };
                    });
                },
            },
            {
                type: 'site.page.update',
                title: 'Change a page',
                group: 'Site',
                icon: '🌐',
                description: 'Changes the title, address or search text of a page, and fields of its blocks by block id (a draft until published).',
                ports: ['out'],
                configSchema: {
                    type: 'object',
                    properties: {
                        site: { ...siteProperty, description: 'Needed when the page is given by its path' },
                        page: pageProperty,
                        title: { type: 'string', title: 'Title' },
                        slug: { type: 'string', title: 'Address' },
                        seoTitle: { type: 'string', title: 'Search title' },
                        seoDescription: { type: 'string', title: 'Search description' },
                        blocks: { type: 'object', title: 'Blocks', description: '{ "<block id>": { "<field>": "<value>" } }: the fields of those blocks are set' },
                    },
                    required: ['page'],
                },
                outputSchema: { type: 'object', properties: { id: { type: 'string' }, revision: { type: 'integer' } } },
                requiredPermissions: [edit],
                async execute(ctx) {
                    const id = await pageIdOf(ctx);
                    const c = ctx.config;
                    const blocks = blocksOf(c.blocks);
                    return run(async () => {
                        const seo: Record<string, unknown> = {};
                        if (c.seoTitle !== undefined && c.seoTitle !== '') seo.title = c.seoTitle;
                        if (c.seoDescription !== undefined && c.seoDescription !== '') seo.description = c.seoDescription;
                        let page = (await service.updatePage(id, { revision: await currentRevision(id), ...(c.title ? { title: c.title } : {}), ...(c.slug !== undefined && c.slug !== '' ? { slug: c.slug } : {}), ...(Object.keys(seo).length ? { seo } : {}) }, callerOf(ctx))) as Record<string, unknown>;
                        if (blocks) page = (await service.editBlocks({ pageId: id }, blocks, callerOf(ctx))) as Record<string, unknown>;
                        return { port: 'out', output: { id, revision: page.revision } };
                    });
                },
            },
            {
                type: 'site.page.duplicate',
                title: 'Duplicate a page',
                group: 'Site',
                icon: '🌐',
                description: 'Makes a copy of a page (a draft next to it).',
                ports: ['out'],
                configSchema: { type: 'object', properties: { site: { ...siteProperty, description: 'Needed when the page is given by its path' }, page: pageProperty }, required: ['page'] },
                outputSchema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
                requiredPermissions: [edit],
                async execute(ctx) {
                    const id = await pageIdOf(ctx);
                    return run(async () => {
                        const copy = (await service.duplicatePage(id, callerOf(ctx))) as Record<string, unknown>;
                        return { port: 'out', output: { id: copy.id, title: copy.title } };
                    });
                },
            },
            {
                type: 'site.page.delete',
                title: 'Delete a page',
                group: 'Site',
                icon: '🌐',
                description: 'Deletes a draft page (a published page must be taken offline first; the home page cannot be deleted).',
                ports: ['out'],
                configSchema: { type: 'object', properties: { site: { ...siteProperty, description: 'Needed when the page is given by its path' }, page: pageProperty }, required: ['page'] },
                outputSchema: { type: 'object', properties: { id: { type: 'string' } } },
                requiredPermissions: [edit],
                async execute(ctx) {
                    const id = await pageIdOf(ctx);
                    return run(async () => {
                        await service.deletePage(id, callerOf(ctx));
                        return { port: 'out', output: { id } };
                    });
                },
            },
            {
                type: 'site.block.set',
                title: 'Set fields of a block',
                group: 'Site',
                icon: '🌐',
                description: 'Sets fields of one block of a page or of a shared part (an announcement bar text, a banner link). The page is a draft until published.',
                ports: ['out'],
                configSchema: {
                    type: 'object',
                    properties: {
                        site: { ...siteProperty, description: 'Needed when the page is given by its path' },
                        page: { ...pageProperty, description: 'The page that has the block; or leave it and name a part' },
                        part: { type: 'string', title: 'Part', description: 'The id of a shared, header or footer part that has the block' },
                        block: { type: 'string', title: 'Block id' },
                        fields: { type: 'object', title: 'Fields', description: '{ "text": "Closed on Monday" }' },
                    },
                    required: ['block', 'fields'],
                },
                outputSchema: { type: 'object', properties: { block: { type: 'string' } } },
                requiredPermissions: [edit],
                async execute(ctx) {
                    const block = String(ctx.config.block ?? '').trim();
                    if (!block) throw new FlowStepError('config_error', 'the block is required');
                    const fields = ctx.config.fields;
                    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new FlowStepError('config_error', 'fields must be an object');
                    const part = String(ctx.config.part ?? '').trim();
                    if (!part && !String(ctx.config.page ?? '').trim()) throw new FlowStepError('config_error', 'name the page or the part that has the block');
                    const target = part ? { partId: part } : { pageId: await pageIdOf(ctx) };
                    if (part) await inScope(ctx, await service.ownerSiteId('part', part).catch((err) => { throw failure(err); }));
                    return run(async () => {
                        await service.editBlocks(target, { [block]: fields as Record<string, unknown> }, callerOf(ctx));
                        return { port: 'out', output: { block } };
                    });
                },
            },
        ];
    }

    function contentSteps(): FlowStepType[] {
        const edit = SitePermissions.Edit;
        return [
            {
                type: 'site.menu.set_item',
                title: 'Change a menu item',
                group: 'Site',
                icon: '🌐',
                description: 'Adds, changes or removes an item of a menu (found by its label, at the top level). The site shows it after the next publish.',
                ports: ['out'],
                configSchema: {
                    type: 'object',
                    properties: {
                        site: siteProperty,
                        menu: { type: 'string', title: 'Menu', description: 'The name or id of a menu of the site' },
                        op: { type: 'string', title: 'Do', enum: ['add', 'set', 'remove'], default: 'add' },
                        label: { type: 'string', title: 'Item label' },
                        newLabel: { type: 'string', title: 'New label', description: 'For set' },
                        url: { type: 'string', title: 'Address', description: 'An address or a path of a page such as /about' },
                        position: { type: 'integer', title: 'Position', description: 'For add: 0 is first; default last' },
                    },
                    required: ['site', 'menu', 'label'],
                },
                outputSchema: { type: 'object', properties: { menuId: { type: 'string' } } },
                requiredPermissions: [edit],
                async execute(ctx) {
                    const site = await siteOf(ctx);
                    await inScope(ctx, site.id);
                    const c = ctx.config;
                    const op = String(c.op ?? 'add');
                    if (!['add', 'set', 'remove'].includes(op)) throw new FlowStepError('config_error', 'op must be add, set or remove');
                    const menu = await service.findMenu(site.id, String(c.menu ?? ''));
                    if (!menu) throw new FlowStepError('config_error', `the site has no menu "${String(c.menu)}"`);
                    const address = String(c.url ?? '').trim();
                    const link = address ? (address.startsWith('/') ? { type: 'page', pageId: address } : { type: 'url', url: address }) : undefined;
                    if (op === 'add' && !link) throw new FlowStepError('config_error', 'an item to add needs an address');
                    return run(async () => {
                        await service.setMenuItem(menu.id, { op: op as 'add' | 'set' | 'remove', label: String(c.label), ...(c.newLabel ? { newLabel: String(c.newLabel) } : {}), ...(link ? { link } : {}), ...(c.position !== undefined && c.position !== '' ? { position: Number(c.position) } : {}) }, callerOf(ctx));
                        return { port: 'out', output: { menuId: menu.id } };
                    });
                },
            },
            {
                type: 'site.media.add',
                title: 'Add a file to the media of a site',
                group: 'Site',
                icon: '🌐',
                description: 'Links a file of Files to the site\'s media (a picture a flow got from somewhere). A picture needs a description, or "decorative".',
                ports: ['out'],
                configSchema: {
                    type: 'object',
                    properties: {
                        site: siteProperty,
                        path: { type: 'string', title: 'File', description: 'An absolute path in Files, like /data/photos/team.jpg' },
                        alt: { type: 'string', title: 'Description (alt text)' },
                        decorative: { type: 'boolean', title: 'Decorative picture' },
                    },
                    required: ['site', 'path'],
                },
                outputSchema: { type: 'object', properties: { id: { type: 'string' }, path: { type: 'string' }, url: { type: 'string' }, created: { type: 'boolean' } } },
                requiredPermissions: [edit, 'files:read'],
                async execute(ctx) {
                    const site = await siteOf(ctx);
                    await inScope(ctx, site.id);
                    const c = ctx.config;
                    return run(async () => {
                        const result = await service.linkMedia(site.id, { path: c.path, ...(c.alt ? { alt: c.alt } : {}), ...(c.decorative === true ? { decorative: true } : {}) }, callerOf(ctx));
                        return { port: 'out', output: { ...result.item, created: result.created } };
                    });
                },
            },
            {
                type: 'site.setting.set',
                title: 'Set a site text',
                group: 'Site',
                icon: '🌐',
                description: 'Sets a named text of the site (an announcement, the opening hours) that blocks show through a binding. A live site shows the new value at once: the pages that use the text go live again.',
                ports: ['out'],
                configSchema: {
                    type: 'object',
                    properties: {
                        site: siteProperty,
                        name: { type: 'string', title: 'Text name', description: 'a-z, 0-9 and _, starting with a letter (at most 40)' },
                        value: { type: 'string', title: 'Value', description: 'At most 2000 characters' },
                    },
                    required: ['site', 'name', 'value'],
                },
                outputSchema: { type: 'object', properties: { name: { type: 'string' }, value: { type: 'string' }, changed: { type: 'boolean' }, rebuilt: { type: 'boolean' } } },
                requiredPermissions: [edit],
                async execute(ctx) {
                    const site = await siteOf(ctx);
                    await inScope(ctx, site.id);
                    const name = String(ctx.config.name ?? '').trim();
                    if (!name) throw new FlowStepError('config_error', 'the text name is required');
                    return run(async () => ({ port: 'out', output: await service.setText(site.id, name, { value: String(ctx.config.value ?? '') }, callerOf(ctx)) }));
                },
            },
            {
                type: 'site.maintenance.set',
                title: 'Put a site in maintenance',
                group: 'Site',
                icon: '🌐',
                description: 'Turns the maintenance page of one site on or off: while on, every address of the site answers 503 with the message.',
                ports: ['out'],
                configSchema: {
                    type: 'object',
                    properties: { site: siteProperty, on: { type: 'boolean', title: 'On', default: true }, message: { type: 'string', title: 'Message', description: 'Shown to visitors (at most 300 characters)' } },
                    required: ['site', 'on'],
                },
                outputSchema: { type: 'object', properties: { maintenance: { type: 'boolean' } } },
                requiredPermissions: [SitePermissions.Admin],
                async execute(ctx) {
                    const site = await siteOf(ctx);
                    await inScope(ctx, site.id);
                    const on = ctx.config.on === true || ctx.config.on === 'true';
                    return run(async () => ({ port: 'out', output: await service.setMaintenance(site.id, { on, message: ctx.config.message, ...(ctx.config.retryAfter ? { retryAfter: Number(ctx.config.retryAfter) } : {}) }, callerOf(ctx)) }));
                },
            },
        ];
    }

    async function currentRevision(pageId: string): Promise<number> {
        return ((await service.getPage(pageId)) as { revision: number }).revision;
    }
}
