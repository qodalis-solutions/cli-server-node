import { FlowStepError, hasQdPermission, type FlowStepContext, type FlowStepType } from '@qodalis/server-abstractions';
import { SitePermissions, SiteError, SUBMISSION_STATUSES } from './model';
import type { SiteCaller, SiteService } from './service';

/** The part of the service the steps use. */
export type SiteFlowService = Pick<SiteService, 'findSite' | 'findPage' | 'pagesToPublish' | 'publish' | 'updateSubmission' | 'applyTheme'>;

/** The run's identity as the site service knows it: what the flow grants (a flow lists the permissions it holds), nothing more. */
const callerOf = (ctx: FlowStepContext): SiteCaller => ({ name: ctx.caller.userName, userId: ctx.caller.userId, signedIn: true, can: (permission) => hasQdPermission(ctx.caller.permissions, permission) });

/** A 4xx the config caused is a `config_error` (the flow is wrong, retrying does not help); a 403 and the rest are `step_error`, as in the messaging steps. */
function failure(err: unknown): FlowStepError {
    if (err instanceof FlowStepError) return err;
    if (err instanceof SiteError) return new FlowStepError(err.status >= 400 && err.status < 500 && err.status !== 403 && err.status !== 409 ? 'config_error' : 'step_error', err.message);
    return new FlowStepError('step_error', err instanceof Error ? err.message : String(err));
}

const siteProperty = { type: 'string', title: 'Site', description: 'The site (its id or exact name)' } as const;

/**
 * The flow steps of the site plugin, shared with the flows plugin as the service `flows.steps:site` (nothing reads it without the flows plugin): `site.publish`,
 * `site.page.unpublish`, `site.rebuild`, `site.theme.apply` and `site.submission.mark`. Each runs as the flow: the flow must grant the permission the step lists, and the service checks
 * it again for the run's identity.
 */
export function createSiteFlowSteps(service: SiteFlowService): FlowStepType[] {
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
    return [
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
                    await service.updateSubmission(id, { status }, callerOf(ctx));
                    return { port: 'out', output: { submissionId: id, status } };
                });
            },
        },
    ];
}
