import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    QdPaging,
    col,
    getQdCaller,
    getPositionals,
    hasQdPermission,
    type CliOutputTone,
    type CliProcessCommand,
    type ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { SiteError, SitePermissions } from './model';
import { explorerCaller, SYSTEM_CALLER, type SiteCaller, type SiteService } from './service';
import { SITE_PREFIX } from './controller';

/** The caller of the terminal command being run: the signed-in user, or (a server without sign-in) one who may do everything. */
export function terminalCaller(): SiteCaller {
    const caller = getQdCaller();
    if (!caller) return SYSTEM_CALLER;
    return { name: caller.userName, userId: caller.userId, signedIn: true, can: (p) => hasQdPermission(caller.permissions, p), explorer: explorerCaller(caller) };
}

const errorText = (err: unknown) => (err instanceof SiteError || err instanceof Error ? err.message : String(err));

function fail(out: ICliOutput, err: unknown): number {
    out.error(`Error: ${errorText(err)}`);
    return 1;
}

const STATUS_TONES: Record<string, CliOutputTone> = { published: 'success', changed: 'info', draft: 'warning', new: 'warning', read: 'muted', spam: 'error' };
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the result as JSON', false, 'boolean');
const argsOf = (command: CliProcessCommand): string[] => getPositionals(command);
const CLIENT_RENDER = 'this server does not render sites: publish from the Console or with `site-engine publish`';

abstract class SiteProcessor extends CliCommandProcessor {
    constructor(protected readonly service: SiteService) {
        super();
    }

    /** Runs `body`, answering errors as `Error: ...` and exit code 1. */
    protected async run(out: ICliOutput, body: () => Promise<number | void>): Promise<number> {
        try {
            return (await body()) ?? 0;
        } catch (err) {
            return fail(out, err);
        }
    }

    protected one(command: CliProcessCommand, usage: string): string {
        const ref = argsOf(command)[0];
        if (!ref) throw new SiteError(usage);
        return ref;
    }

    protected paging(command: CliProcessCommand) {
        const page = QdPaging.from(command);
        return { page, query: { page: Math.floor(page.skip / page.take) + 1, size: page.take } };
    }
}

class SitesListProcessor extends SiteProcessor {
    command = 'list';
    description = 'Lists the sites: address, pages and whether a version is live';
    requiredPermissions = [SitePermissions.Read];
    parameters = [jsonParam, ...QdPaging.parameters()];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const { page, query } = this.paging(command);
            const { items, total } = await this.service.listSites(query);
            if (command.args?.json) return void out.text(JSON.stringify({ items, total }, null, 2));
            if (!items.length) return void out.info('No sites.');
            out.table(
                items.map((s) => [s.id, s.name, s.url, s.hosts.join(', '), s.pageCount, s.activeVersionId ? 'live' : 'not published']),
                [col.code('Id'), col.text('Name'), col.text('Address'), col.text('Hosts'), col.number('Pages'), col.text('State')],
                { page, total, rowCommand: items.map((s) => `site pages list ${s.id}`) },
            );
        });
    }
}

class SitesProcessor extends CliCommandProcessor {
    command = 'sites';
    description = 'Sites: list';
    processors: ICliCommandProcessor[];
    private readonly list: SitesListProcessor;
    constructor(service: SiteService) {
        super();
        this.list = new SitesListProcessor(service);
        this.processors = [this.list];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class PagesListProcessor extends SiteProcessor {
    command = 'list';
    description = 'Lists the pages of a site in tree order: path, state and layout';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Read];
    parameters = [new CliCommandParameterDescriptor('state', 'draft, published or changed', false, 'string'), jsonParam, ...QdPaging.parameters()];
    examples = [{ command: 'site pages list 01H... --state changed', description: 'Pages with unpublished changes' }];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const siteId = this.one(command, 'name the site: site pages list <site>');
            const { page, query } = this.paging(command);
            const { items, total } = await this.service.listPages(siteId, { ...query, ...(command.args?.state ? { state: String(command.args.state) } : {}) });
            if (command.args?.json) return void out.text(JSON.stringify({ items, total }, null, 2));
            if (!items.length) return void out.info('No pages.');
            out.table(
                items.map((p) => [p.id, p.path, p.title, p.layout, p.state, p.updatedAt]),
                [col.code('Id'), col.code('Path'), col.text('Title'), col.text('Layout'), col.status('State', STATUS_TONES), col.datetime('Updated')],
                { page, total },
            );
        });
    }
}

/** `site pages publish|unpublish <page>...`: one publish per site (the pages' sites). */
class PagesPublishProcessor extends SiteProcessor {
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Publish];
    constructor(service: SiteService, readonly command: 'publish' | 'unpublish', readonly description: string) {
        super(service);
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const ids = argsOf(command);
            if (!ids.length) throw new SiteError(`name the pages: site pages ${this.command} <page>...`);
            if (this.service.render !== 'server') throw new SiteError(CLIENT_RENDER);
            const bySite = new Map<string, string[]>();
            for (const id of ids) {
                const page = await this.service.getPage(id);
                bySite.set(page.siteId, [...(bySite.get(page.siteId) ?? []), id]);
            }
            for (const [siteId, pageIds] of bySite) {
                const version = await this.service.publish(siteId, this.command === 'publish' ? { publish: pageIds } : { unpublish: pageIds }, terminalCaller());
                out.success(`${this.command === 'publish' ? 'Published' : 'Unpublished'} ${pageIds.length} page(s): version ${version.number} is live.`);
            }
        });
    }
}

class PagesRmProcessor extends SiteProcessor {
    command = 'rm';
    description = 'Deletes pages (a published page must be unpublished first)';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Edit];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const ids = argsOf(command);
            if (!ids.length) throw new SiteError('name the pages: site pages rm <page>...');
            for (const id of ids) await this.service.deletePage(id, terminalCaller());
            out.success(`Deleted ${ids.length} page(s).`);
        });
    }
}

class PagesProcessor extends CliCommandProcessor {
    command = 'pages';
    description = 'Pages: list, publish, unpublish, rm';
    processors: ICliCommandProcessor[];
    private readonly list: PagesListProcessor;
    constructor(service: SiteService) {
        super();
        this.list = new PagesListProcessor(service);
        this.processors = [
            this.list,
            new PagesPublishProcessor(service, 'publish', 'Publishes pages at their current revision (the whole site is built again)'),
            new PagesPublishProcessor(service, 'unpublish', 'Takes pages off the site (they become drafts)'),
            new PagesRmProcessor(service),
        ];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class PartsListProcessor extends SiteProcessor {
    command = 'list';
    description = 'Lists the parts of a site: headers, footers, shared sections, snippets and templates';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Read];
    parameters = [new CliCommandParameterDescriptor('kind', 'header, footer, shared, snippet or template', false, 'string'), new CliCommandParameterDescriptor('q', 'Part of the name', false, 'string'), jsonParam, ...QdPaging.parameters()];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const siteId = this.one(command, 'name the site: site parts list <site>');
            const { page, query } = this.paging(command);
            const { items, total } = await this.service.listParts(siteId, { ...query, ...(command.args?.kind ? { kind: String(command.args.kind) } : {}), ...(command.args?.q ? { q: String(command.args.q) } : {}) });
            if (command.args?.json) return void out.text(JSON.stringify({ items, total }, null, 2));
            if (!items.length) return void out.info('No parts.');
            out.table(
                items.map((p) => [p.id, p.kind, p.name, p.revision, p.updatedAt]),
                [col.code('Id'), col.text('Kind'), col.text('Name'), col.number('Revision'), col.datetime('Updated')],
                { page, total, rowCommand: items.map((p) => `site parts show ${p.id}`) },
            );
        });
    }
}

class PartsShowProcessor extends SiteProcessor {
    command = 'show';
    description = 'Shows a part with its document and where it is used';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Read];
    parameters = [jsonParam];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const id = this.one(command, 'name the part: site parts show <part>');
            const part = await this.service.getPart(id);
            const usage = await this.service.partUsage(id);
            if (command.args?.json) return void out.text(JSON.stringify({ ...part, usage }, null, 2));
            out.text(`${part.name} (${part.kind}), revision ${part.revision}, ${part.updatedAt}`);
            out.text(`Used by: ${usage.siteFields.map((f) => `site ${f}`).concat(usage.pages.map((p) => `page ${p.path} (${p.uses.join(', ')})`), usage.parts.map((p) => `part ${p.name}`)).join('; ') || 'nothing'}`);
            out.text(JSON.stringify(part.document, null, 2));
        });
    }
}

class PartsRmProcessor extends SiteProcessor {
    command = 'rm';
    description = 'Deletes parts (a part that is used cannot be deleted)';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Edit];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const ids = argsOf(command);
            if (!ids.length) throw new SiteError('name the parts: site parts rm <part>...');
            for (const id of ids) await this.service.deletePart(id, terminalCaller());
            out.success(`Deleted ${ids.length} part(s).`);
        });
    }
}

class PartsProcessor extends CliCommandProcessor {
    command = 'parts';
    description = 'Parts (headers, footers, shared sections, snippets, templates): list, show, rm';
    processors: ICliCommandProcessor[];
    private readonly list: PartsListProcessor;
    constructor(service: SiteService) {
        super();
        this.list = new PartsListProcessor(service);
        this.processors = [this.list, new PartsShowProcessor(service), new PartsRmProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class PublishProcessor extends SiteProcessor {
    command = 'publish';
    description = 'Publishes the site again (a new version with the current menus, theme and uploads)';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Publish];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const siteId = this.one(command, 'name the site: site publish <site>');
            if (this.service.render !== 'server') throw new SiteError(CLIENT_RENDER);
            const version = await this.service.publish(siteId, {}, terminalCaller());
            out.success(`Version ${version.number} is live (${version.fileCount} files).`);
        });
    }
}

class VersionsListProcessor extends SiteProcessor {
    command = 'list';
    description = 'Lists the versions of a site, newest first; the live one is marked';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Read];
    parameters = [jsonParam, ...QdPaging.parameters()];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const siteId = this.one(command, 'name the site: site versions list <site>');
            const { page, query } = this.paging(command);
            const { items, total } = await this.service.listVersions(siteId, query);
            if (command.args?.json) return void out.text(JSON.stringify({ items, total }, null, 2));
            if (!items.length) return void out.info('No versions.');
            out.table(
                items.map((x) => [x.id, x.number, x.active ? 'live' : '', x.fileCount, x.createdAt, x.note]),
                [col.code('Id'), col.number('Number'), col.text('Live'), col.number('Files'), col.datetime('Created'), col.text('Note')],
                { page, total },
            );
        });
    }
}

class VersionsActivateProcessor extends SiteProcessor {
    command = 'activate';
    description = 'Makes a version the live one (a rollback)';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Publish];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const version = await this.service.activateVersion(this.one(command, 'name the version: site versions activate <version>'), terminalCaller());
            out.success(`Version ${version.number} is live.`);
        });
    }
}

class VersionsProcessor extends CliCommandProcessor {
    command = 'versions';
    description = 'Site versions: list, activate';
    processors: ICliCommandProcessor[];
    private readonly list: VersionsListProcessor;
    constructor(service: SiteService) {
        super();
        this.list = new VersionsListProcessor(service);
        this.processors = [this.list, new VersionsActivateProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class RedirectsListProcessor extends SiteProcessor {
    command = 'list';
    description = 'Lists the redirects of a site';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Read];
    parameters = [jsonParam, ...QdPaging.parameters()];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const siteId = this.one(command, 'name the site: site redirects list <site>');
            const { page, query } = this.paging(command);
            const { items, total } = await this.service.listRedirects(siteId, query);
            if (command.args?.json) return void out.text(JSON.stringify({ items, total }, null, 2));
            if (!items.length) return void out.info('No redirects.');
            out.table(
                items.map((r) => [r.id, r.fromPath, r.toPath, r.auto ? 'automatic' : 'manual']),
                [col.code('Id'), col.code('From'), col.code('To'), col.text('Kind')],
                { page, total },
            );
        });
    }
}

class RedirectsAddProcessor extends SiteProcessor {
    command = 'add';
    description = 'Adds a redirect: site redirects add <site> <from> <to>';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Publish];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const [siteId, fromPath, toPath] = argsOf(command);
            if (!siteId || !fromPath || !toPath) throw new SiteError('usage: site redirects add <site> <from> <to>');
            const r = await this.service.createRedirect(siteId, { fromPath, toPath }, terminalCaller());
            out.success(`Redirect ${r.fromPath} -> ${r.toPath} added (${r.id}).`);
        });
    }
}

class RedirectsRmProcessor extends SiteProcessor {
    command = 'rm';
    description = 'Deletes a redirect';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Publish];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            await this.service.deleteRedirect(this.one(command, 'name the redirect: site redirects rm <id>'), terminalCaller());
            out.success('Redirect deleted.');
        });
    }
}

class RedirectsProcessor extends CliCommandProcessor {
    command = 'redirects';
    description = 'Redirects: list, add, rm';
    processors: ICliCommandProcessor[];
    private readonly list: RedirectsListProcessor;
    constructor(service: SiteService) {
        super();
        this.list = new RedirectsListProcessor(service);
        this.processors = [this.list, new RedirectsAddProcessor(service), new RedirectsRmProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class FormsListProcessor extends SiteProcessor {
    command = 'list';
    description = 'Lists the forms of a site with their submission counts';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Read];
    parameters = [jsonParam, ...QdPaging.parameters()];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const siteId = this.one(command, 'name the site: site forms list <site>');
            const { page, query } = this.paging(command);
            const { items, total } = await this.service.listForms(siteId, query);
            if (command.args?.json) return void out.text(JSON.stringify({ items, total }, null, 2));
            if (!items.length) return void out.info('No forms.');
            out.table(
                items.map((f) => [f.id, f.name, f.fields.length, f.submissionCount, f.newCount]),
                [col.code('Id'), col.text('Name'), col.number('Fields'), col.number('Submissions'), col.number('New')],
                { page, total, rowCommand: items.map((f) => `site forms submissions ${f.id}`) },
            );
        });
    }
}

class FormsSubmissionsProcessor extends SiteProcessor {
    command = 'submissions';
    description = 'Lists the submissions of a form, newest first';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Forms];
    parameters = [new CliCommandParameterDescriptor('status', 'new, read or spam', false, 'string'), jsonParam, ...QdPaging.parameters()];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const formId = this.one(command, 'name the form: site forms submissions <form>');
            const { page, query } = this.paging(command);
            const { items, total } = await this.service.listSubmissions(formId, { ...query, ...(command.args?.status ? { status: String(command.args.status) } : {}) }, terminalCaller());
            if (command.args?.json) return void out.text(JSON.stringify({ items, total }, null, 2));
            if (!items.length) return void out.info('No submissions.');
            out.table(
                items.map((s) => [s.id, s.createdAt, s.status, s.pagePath, Object.entries(s.data).map(([k, x]) => `${k}=${String(x)}`).join('; ').slice(0, 120)]),
                [col.code('Id'), col.datetime('Received'), col.status('Status', STATUS_TONES), col.code('Page'), col.text('Data')],
                { page, total },
            );
        });
    }
}

class FormsProcessor extends CliCommandProcessor {
    command = 'forms';
    description = 'Forms: list, submissions';
    processors: ICliCommandProcessor[];
    private readonly list: FormsListProcessor;
    constructor(service: SiteService) {
        super();
        this.list = new FormsListProcessor(service);
        this.processors = [this.list, new FormsSubmissionsProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class MediaListProcessor extends SiteProcessor {
    command = 'list';
    description = 'Lists the files of Files linked to a site';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Read];
    parameters = [new CliCommandParameterDescriptor('q', 'Text in the file name or the alt text', false, 'string'), jsonParam, ...QdPaging.parameters()];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const siteId = this.one(command, 'name the site: site media list <site>');
            const { page, query } = this.paging(command);
            const { items, total } = await this.service.listMedia(siteId, { ...query, ...(command.args?.q ? { q: String(command.args.q) } : {}) });
            if (command.args?.json) return void out.text(JSON.stringify({ items, total }, null, 2));
            if (!items.length) return void out.info('No files linked.');
            out.table(
                items.map((m) => [m.id, m.path, m.mime, m.size, m.status, m.alt]),
                [col.code('Id'), col.text('Path'), col.text('Type'), col.number('Bytes'), col.text('Status'), col.text('Alt')],
                { page, total },
            );
        });
    }
}

class MediaRmProcessor extends SiteProcessor {
    command = 'rm';
    description = 'Unlinks files from a site (the files stay in Files; refused while a page or the site uses them)';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Edit];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const ids = argsOf(command);
            if (!ids.length) throw new SiteError('name the links: site media rm <id>...');
            for (const id of ids) await this.service.deleteMedia(id, terminalCaller());
            out.success(`Unlinked ${ids.length} file(s).`);
        });
    }
}

class MediaProcessor extends CliCommandProcessor {
    command = 'media';
    description = 'Files linked to a site: list, rm';
    processors: ICliCommandProcessor[];
    private readonly list: MediaListProcessor;
    constructor(service: SiteService) {
        super();
        this.list = new MediaListProcessor(service);
        this.processors = [this.list, new MediaRmProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.list.handleOutputAsync(command, out);
    }
}

class DataCollectionsProcessor extends SiteProcessor {
    command = 'collections';
    description = 'Lists the collections the server offers a site, and whether the site may use them: site data collections <site>';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Read];
    parameters = [jsonParam, ...QdPaging.parameters()];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const siteId = this.one(command, 'name the site: site data collections <site>');
            const { page, query } = this.paging(command);
            const { items, total } = await this.service.listCollections(siteId, query, terminalCaller());
            if (command.args?.json) return void out.text(JSON.stringify({ items, total }, null, 2));
            if (!items.length) return void out.info('No collections.');
            out.table(
                items.map((c) => [c.id, c.label, c.keyField ?? '', c.fields.map((f) => f.name).join(', '), c.allowed ? 'yes' : 'no']),
                [col.code('Collection'), col.text('Label'), col.text('Key'), col.text('Fields'), col.text('Allowed')],
                { page, total },
            );
        });
    }
}

class DataSetsProcessor extends SiteProcessor {
    command = 'sets';
    description = 'Lists the data sets (collections made of a query of the data explorer): site data sets';
    requiredPermissions = [SitePermissions.Admin];
    parameters = [jsonParam, ...QdPaging.parameters()];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const { page, query } = this.paging(command);
            const { items, total } = await this.service.listDatasets(query, terminalCaller());
            if (command.args?.json) return void out.text(JSON.stringify({ items, total }, null, 2));
            if (!items.length) return void out.info('No data sets.');
            out.table(
                items.map((d) => [d.id, d.name, d.source, d.keyField ?? '', String(d.fields.length)]),
                [col.code('Id'), col.text('Name'), col.text('Source'), col.text('Key'), col.text('Fields')],
                { page, total },
            );
        });
    }
}

class DataProcessor extends CliCommandProcessor {
    command = 'data';
    description = 'Dynamic data: collections of a site, data sets';
    processors: ICliCommandProcessor[];
    private readonly collections: DataCollectionsProcessor;
    constructor(service: SiteService) {
        super();
        this.collections = new DataCollectionsProcessor(service);
        this.processors = [this.collections, new DataSetsProcessor(service)];
    }
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.collections.handleOutputAsync(command, out);
    }
}

class ExportProcessor extends SiteProcessor {
    command = 'export';
    description = 'Prints the address that downloads the live version of a site as a zip';
    acceptsValue = true;
    requiredPermissions = [SitePermissions.Admin];
    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.run(out, async () => {
            const site = await this.service.getSite(this.one(command, 'name the site: site export <site>'));
            if (!site.activeVersionId) throw new SiteError('the site has no live version yet');
            out.text(`${SITE_PREFIX}/versions/${site.activeVersionId}/export`);
        });
    }
}

/** `site`: `sites list`, `pages list|publish|unpublish|rm`, `publish`, `versions list|activate`, `redirects list|add|rm`, `forms list|submissions`, `media list|rm`, `data collections|sets`, `export`. */
export class CliSiteCommandProcessor extends CliCommandProcessor {
    command = 'site';
    description = 'Site builder: sites, pages, publishing, versions, redirects, forms and uploads';
    module = 'site';
    icon = '🌐';
    processors: ICliCommandProcessor[];
    private readonly sites: SitesProcessor;

    constructor(service: SiteService) {
        super();
        this.sites = new SitesProcessor(service);
        this.processors = [
            this.sites,
            new PagesProcessor(service),
            new PartsProcessor(service),
            new PublishProcessor(service),
            new VersionsProcessor(service),
            new RedirectsProcessor(service),
            new FormsProcessor(service),
            new MediaProcessor(service),
            new DataProcessor(service),
            new ExportProcessor(service),
        ];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return this.sites.handleOutputAsync(command, out);
    }
}
