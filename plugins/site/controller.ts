import { hasQdPermission } from '@qodalis/server-abstractions';
import multer from 'multer';
import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { isDeadlock, isUniqueViolation } from './db-errors';
import { SiteError, SitePermissions, StoreConflictError } from './model';
import { explorerCaller, SYSTEM_CALLER, type SiteCaller, type SiteService } from './service';
import { requestOrigin } from './serve';
import { MAX_THEME_UPLOAD_BYTES } from './themes';

export const SITE_PREFIX = '/api/v1/qd/site';

type AuthLike = { userId?: string; userName?: string; permissions?: string[] };

/** The caller of a request: the signed-in user with their permissions, or (a server without sign-in) one who may do everything. */
export function callerOf(req: Request): SiteCaller {
    const auth = (req as Request & { qdServerAuth?: AuthLike }).qdServerAuth;
    const ip = req.ip || req.socket?.remoteAddress || undefined;
    if (!auth) return { ...SYSTEM_CALLER, ip };
    return { name: auth.userName, userId: auth.userId, signedIn: true, can: (permission) => hasQdPermission(auth.permissions, permission), ip, explorer: explorerCaller(auth, ip) };
}

/** Answers a {@link SiteError} as `{ error, code, field?, ...extra }`; a bad body as 400 or 413. */
export function siteErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
    // an answer was sent already (a body that was refused while it streamed): nothing more to say
    if (res.headersSent) return;
    if (err instanceof SiteError) {
        res.status(err.status).json({ error: err.message, code: err.code, ...(err.field ? { field: err.field } : {}), ...(err.extra ?? {}) });
        return;
    }
    if (isDeadlock(err)) {
        res.status(409).json({ error: 'the database was busy with another change; nothing was saved, try again', code: 'conflict' });
        return;
    }
    if (err instanceof StoreConflictError || isUniqueViolation(err)) {
        res.status(409).json({ error: 'the same record was created at the same moment; try again', code: 'conflict' });
        return;
    }
    const type = err && typeof err === 'object' ? (err as { type?: string }).type : undefined;
    if (type === 'entity.parse.failed') {
        res.status(400).json({ error: 'the body is not valid JSON', code: 'invalid' });
        return;
    }
    if (type === 'parameters.too.many') {
        res.status(413).json({ error: 'the body has too many fields', code: 'too_large' });
        return;
    }
    if (type === 'entity.too.large') {
        res.status(413).json({ error: 'the body is too large', code: 'too_large' });
        return;
    }
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') res.status(413).json({ error: 'the file is too large', code: 'too_large', field: 'file' });
        else res.status(400).json({ error: `the upload is not valid: ${err.message}`, code: 'invalid', field: err.field });
        return;
    }
    next(err);
}

export const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
};

const revisionNumber = (value: string): number => {
    if (!/^\d+$/.test(value)) throw new SiteError('revision must be a whole number', 400, 'revision');
    return Number(value);
};

/**
 * The admin API (`/api/v1/qd/site`). A protected server's route permissions need `site:read` for every route (reads and writes alike);
 * the service then checks the finer permission of each action (`site:edit`, `site:publish`, `site:design`, `site:forms`, `site:admin`).
 */
export function createSiteController(service: SiteService): Router {
    const router = Router();
    const caller = callerOf;
    const q = (req: Request) => req.query as Record<string, unknown>;

    // A build upload is larger than any other body
    router.post('/sites/:id/versions', (req, _res, next) => {
        // The permission first: a caller without site:publish gets 403 and the body is never read
        try {
            service.requirePermission(caller(req), SitePermissions.Publish);
            next();
        } catch (err) {
            next(err);
        }
    }, json({ limit: '26mb' }), wrap(async (req, res) => {
        res.status(201).json(await service.createVersion(req.params.id, req.body, caller(req)));
    }));
    router.use(json({ limit: '2mb' }));
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: service.maxUploadBytes, files: 1, fields: 10, parts: 12 } });

    router.get('/info', (_req, res) => {
        res.json(service.info());
    });
    router.get('/catalog', wrap(async (req, res) => {
        res.json(typeof req.query.site === 'string' && req.query.site ? await service.catalogOfSite(req.query.site) : service.catalog());
    }));
    router.get('/stats', wrap(async (_req, res) => {
        res.json(await service.stats());
    }));

    // Sites
    router.get('/sites', wrap(async (req, res) => {
        res.json(await service.listSites(q(req)));
    }));
    router.post('/sites', wrap(async (req, res) => {
        res.status(201).json(await service.createSite(req.body, caller(req)));
    }));
    // Registered before `/sites/:id` is read by id: the check does not save anything and needs no more than the permission to read
    router.post('/sites/address-check', wrap(async (req, res) => {
        res.json(await service.checkSiteAddress(req.body, requestOrigin(req, undefined, 'http://localhost')));
    }));
    router.get('/sites/:id', wrap(async (req, res) => {
        res.json(await service.getSite(req.params.id));
    }));
    router.put('/sites/:id', wrap(async (req, res) => {
        res.json(await service.updateSite(req.params.id, req.body, caller(req)));
    }));
    router.delete('/sites/:id', wrap(async (req, res) => {
        // 204, or 200 with how many flows scoped to the site were disabled (only when there were some)
        const disabledFlows = await service.deleteSite(req.params.id, caller(req));
        if (disabledFlows > 0) res.json({ disabledFlows });
        else res.status(204).end();
    }));

    // Pages and revisions
    router.get('/sites/:id/pages', wrap(async (req, res) => {
        res.json(await service.listPages(req.params.id, q(req)));
    }));
    router.post('/sites/:id/pages', wrap(async (req, res) => {
        res.status(201).json(await service.createPage(req.params.id, req.body, caller(req)));
    }));
    router.get('/pages/:id', wrap(async (req, res) => {
        res.json(await service.getPage(req.params.id));
    }));
    router.put('/pages/:id', wrap(async (req, res) => {
        res.json(await service.updatePage(req.params.id, req.body, caller(req)));
    }));
    router.delete('/pages/:id', wrap(async (req, res) => {
        await service.deletePage(req.params.id, caller(req));
        res.status(204).end();
    }));
    router.post('/pages/:id/move', wrap(async (req, res) => {
        res.json(await service.movePage(req.params.id, req.body, caller(req)));
    }));
    router.post('/pages/:id/duplicate', wrap(async (req, res) => {
        res.status(201).json(await service.duplicatePage(req.params.id, caller(req)));
    }));
    router.get('/pages/:id/revisions', wrap(async (req, res) => {
        res.json(await service.listRevisions(req.params.id, q(req)));
    }));
    router.get('/pages/:id/revisions/:rev', wrap(async (req, res) => {
        res.json(await service.getRevision(req.params.id, revisionNumber(req.params.rev)));
    }));
    router.post('/pages/:id/revisions/:rev/restore', wrap(async (req, res) => {
        res.json(await service.restoreRevision(req.params.id, revisionNumber(req.params.rev), caller(req)));
    }));

    // The theme of a site: apply (or take back with `restore`) and preview
    router.post('/sites/:id/theme', wrap(async (req, res) => {
        res.json(await service.applyTheme(req.params.id, req.body, caller(req)));
    }));
    router.post('/sites/:id/theme/add', wrap(async (req, res) => {
        res.status(201).json(await service.addFromTheme(req.params.id, req.body, caller(req)));
    }));
    router.post('/sites/:id/theme/export', wrap(async (req, res) => {
        const { theme, created } = await service.exportTheme(req.params.id, req.body, caller(req));
        res.status(created ? 201 : 200).json(theme);
    }));
    router.post('/sites/:id/preview', wrap(async (req, res) => {
        res.json(await service.previewPage(req.params.id, req.body, caller(req), requestOrigin(req, undefined, 'http://localhost')));
    }));

    // Publishing and versions
    router.post('/sites/:id/bundle', wrap(async (req, res) => {
        res.json(await service.bundle(req.params.id, req.body, caller(req)));
    }));
    router.post('/sites/:id/publish', wrap(async (req, res) => {
        res.status(201).json(await service.publish(req.params.id, req.body, caller(req)));
    }));
    router.get('/sites/:id/versions', wrap(async (req, res) => {
        res.json(await service.listVersions(req.params.id, q(req)));
    }));
    router.get('/versions/:id', wrap(async (req, res) => {
        res.json(await service.getVersion(req.params.id));
    }));
    router.delete('/versions/:id', wrap(async (req, res) => {
        await service.deleteVersion(req.params.id, caller(req));
        res.status(204).end();
    }));
    router.post('/versions/:id/activate', wrap(async (req, res) => {
        res.json(await service.activateVersion(req.params.id, caller(req)));
    }));
    router.get('/versions/:id/export', wrap(async (req, res) => {
        const { fileName, bytes } = await service.exportVersion(req.params.id, caller(req));
        res.status(200).set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${fileName}"`, 'Content-Length': String(bytes.length) }).end(bytes);
    }));

    // Menus
    router.get('/sites/:id/menus', wrap(async (req, res) => {
        res.json(await service.listMenus(req.params.id, q(req)));
    }));
    router.post('/sites/:id/menus', wrap(async (req, res) => {
        res.status(201).json(await service.createMenu(req.params.id, req.body, caller(req)));
    }));
    router.get('/menus/:id', wrap(async (req, res) => {
        res.json(await service.getMenu(req.params.id));
    }));
    router.put('/menus/:id', wrap(async (req, res) => {
        res.json(await service.updateMenu(req.params.id, req.body, caller(req)));
    }));
    router.delete('/menus/:id', wrap(async (req, res) => {
        await service.deleteMenu(req.params.id, caller(req));
        res.status(204).end();
    }));

    // Parts: headers, footers, shared sections, snippets and templates
    router.get('/sites/:id/parts', wrap(async (req, res) => {
        res.json(await service.listParts(req.params.id, q(req)));
    }));
    router.post('/sites/:id/parts', wrap(async (req, res) => {
        res.status(201).json(await service.createPart(req.params.id, req.body, caller(req)));
    }));
    router.get('/parts/:id', wrap(async (req, res) => {
        res.json(await service.getPart(req.params.id));
    }));
    router.put('/parts/:id', wrap(async (req, res) => {
        res.json(await service.updatePart(req.params.id, req.body, caller(req)));
    }));
    router.post('/parts/:id/duplicate', wrap(async (req, res) => {
        res.status(201).json(await service.duplicatePart(req.params.id, caller(req)));
    }));
    router.get('/parts/:id/usage', wrap(async (req, res) => {
        res.json(await service.partUsage(req.params.id));
    }));
    router.delete('/parts/:id', wrap(async (req, res) => {
        await service.deletePart(req.params.id, caller(req));
        res.status(204).end();
    }));

    // Dynamic data: what a site may show, a preview of its rows, and the data sets (query-backed collections)
    router.get('/sites/:id/data/collections', wrap(async (req, res) => {
        res.json(await service.listCollections(req.params.id, q(req), caller(req)));
    }));
    router.post('/sites/:id/data/rows', wrap(async (req, res) => {
        res.json(await service.sampleRows(req.params.id, req.body, caller(req)));
    }));
    router.get('/datasets', wrap(async (req, res) => {
        res.json(await service.listDatasets(q(req), caller(req)));
    }));
    router.post('/datasets', wrap(async (req, res) => {
        res.status(201).json(await service.createDataset(req.body, caller(req)));
    }));
    router.post('/datasets/test', wrap(async (req, res) => {
        res.json(await service.testDataset(req.body, caller(req)));
    }));
    router.get('/datasets/:id', wrap(async (req, res) => {
        res.json(await service.getDataset(req.params.id, caller(req)));
    }));
    router.put('/datasets/:id', wrap(async (req, res) => {
        res.json(await service.updateDataset(req.params.id, req.body, caller(req)));
    }));
    router.delete('/datasets/:id', wrap(async (req, res) => {
        await service.deleteDataset(req.params.id, caller(req));
        res.status(204).end();
    }));

    // Forms and submissions
    router.get('/sites/:id/forms', wrap(async (req, res) => {
        res.json(await service.listForms(req.params.id, q(req)));
    }));
    router.post('/sites/:id/forms', wrap(async (req, res) => {
        res.status(201).json(await service.createForm(req.params.id, req.body, caller(req)));
    }));
    router.get('/forms/:id', wrap(async (req, res) => {
        res.json(await service.getForm(req.params.id));
    }));
    router.put('/forms/:id', wrap(async (req, res) => {
        res.json(await service.updateForm(req.params.id, req.body, caller(req)));
    }));
    router.delete('/forms/:id', wrap(async (req, res) => {
        await service.deleteForm(req.params.id, caller(req));
        res.status(204).end();
    }));
    router.get('/forms/:id/submissions/export', wrap(async (req, res) => {
        // in pages: the first piece is read before anything is sent (a refusal is still a plain error answer), the rest follows as it is read
        const pieces = service.exportSubmissionsChunks(req.params.id, caller(req));
        const first = await pieces.next();
        res.status(200).set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="submissions-${req.params.id}.csv"` });
        if (first.done) return void res.end();
        res.write(first.value);
        try {
            for await (const piece of pieces) {
                if (!res.write(piece)) await new Promise<void>((resolve) => { res.once('drain', resolve); res.once('close', resolve); });
                if (res.destroyed) return;
            }
        } catch {
            // the answer has started: the connection is cut, a half file never looks complete
            return void res.destroy();
        }
        res.end();
    }));
    router.get('/forms/:id/submissions', wrap(async (req, res) => {
        res.json(await service.listSubmissions(req.params.id, q(req), caller(req)));
    }));
    router.post('/sites/:id/forms/:formId/submissions/status', wrap(async (req, res) => {
        res.json(await service.setSubmissionsStatus(req.params.id, req.params.formId, req.body, caller(req)));
    }));
    router.patch('/submissions/:id', wrap(async (req, res) => {
        res.json(await service.updateSubmission(req.params.id, req.body, caller(req)));
    }));
    router.put('/submissions/:id/values', wrap(async (req, res) => {
        res.json(await service.updateSubmissionValues(req.params.id, req.body, caller(req)));
    }));
    router.delete('/submissions/:id', wrap(async (req, res) => {
        await service.deleteSubmission(req.params.id, caller(req));
        res.status(204).end();
    }));

    // Media
    router.get('/sites/:id/media', wrap(async (req, res) => {
        res.json(await service.listMedia(req.params.id, q(req)));
    }));
    // Link a file of Files (`application/json`: `{ path, alt?, width?, height? }`) or upload one into the site's media folder (`multipart/form-data`: `file`, `alt`, ...)
    const multipart = (req: Request) => !!req.is('multipart/form-data');
    router.post('/sites/:id/media', (req, _res, next) => {
        // The permissions first: a caller without them gets 403 and a multipart body is never read
        try {
            service.requirePermission(caller(req), SitePermissions.Edit);
            if (!multipart(req)) service.requirePermission(caller(req), 'files:read');
            next();
        } catch (err) {
            next(err);
        }
    }, (req, res, next) => (multipart(req) ? upload.single('file')(req, res, next) : next()), wrap(async (req, res) => {
        if (multipart(req)) {
            const { item, created } = await service.uploadMedia(req.params.id, req.file, req.body ?? {}, caller(req));
            res.status(created ? 201 : 200).json(item);
            return;
        }
        const { item, created } = await service.linkMedia(req.params.id, req.body, caller(req));
        res.status(created ? 201 : 200).json(item);
    }));
    router.get('/media/:id/usage', wrap(async (req, res) => {
        res.json(await service.mediaUsage(req.params.id));
    }));
    router.get('/media/:id', wrap(async (req, res) => {
        res.json(await service.getMedia(req.params.id));
    }));
    router.put('/media/:id', wrap(async (req, res) => {
        res.json(await service.updateMedia(req.params.id, req.body, caller(req)));
    }));
    router.delete('/media/:id', wrap(async (req, res) => {
        await service.deleteMedia(req.params.id, caller(req));
        res.status(204).end();
    }));

    // Themes: installed packages. Reads need site:read; install, check, download and remove need site:themes, checked before a body is read
    const themeUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_THEME_UPLOAD_BYTES, files: 1, fields: 10, parts: 12 } });
    const themesPermission = (req: Request, _res: Response, next: NextFunction) => {
        try {
            service.requirePermission(caller(req), SitePermissions.Themes);
            next();
        } catch (err) {
            next(err);
        }
    };
    const flag = (req: Request, name: string) => ['1', 'true'].includes(String(q(req)[name] ?? '').toLowerCase());
    router.get('/themes', wrap(async (req, res) => {
        res.json(await service.themes.list(q(req)));
    }));
    router.post('/themes/check', themesPermission, themeUpload.single('file'), wrap(async (req, res) => {
        res.json(await service.themes.check(req.file, caller(req)));
    }));
    router.post('/themes/upload', themesPermission, themeUpload.single('file'), wrap(async (req, res) => {
        const { theme, created } = await service.themes.upload(req.file, caller(req), { replace: flag(req, 'replace'), downgrade: flag(req, 'downgrade') });
        res.status(created ? 201 : 200).json(theme);
    }));
    // Themes from the Plugin store
    router.get('/themes/store', wrap(async (req, res) => {
        res.json(await service.themeStore.list(q(req), caller(req)));
    }));
    router.get('/themes/store/pictures', wrap(async (req, res) => {
        const { bytes, type } = await service.themeStore.picture(q(req), caller(req));
        // a picture, whatever else it might be taken for: sniffing off, no script, no frame, kept by the browser of this person only
        res.set({ 'Content-Type': type, 'Content-Length': String(bytes.length), 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'" }).send(bytes);
    }));
    router.post('/themes/store/install', wrap(async (req, res) => {
        const { theme, created } = await service.themeStore.install(req.body, caller(req));
        res.status(created ? 201 : 200).json(theme);
    }));
    router.post('/themes/:id/update', wrap(async (req, res) => {
        res.json(await service.themeStore.update(req.params.id, caller(req)));
    }));
    router.post('/themes/:id/trust', wrap(async (req, res) => {
        res.json(await service.themes.setTrust(req.params.id, req.body, caller(req)));
    }));
    // Buttons that start a flow: recipes, actions, what the site does
    router.get('/action-recipes', wrap(async (req, res) => {
        res.json(service.actions.recipes(caller(req)));
    }));
    router.get('/sites/:id/actions', wrap(async (req, res) => {
        res.json(await service.actions.list(req.params.id, q(req), caller(req)));
    }));
    router.post('/sites/:id/actions', wrap(async (req, res) => {
        res.status(201).json(await service.actions.create(req.params.id, req.body, caller(req)));
    }));
    router.post('/sites/:id/actions/from-recipe', wrap(async (req, res) => {
        res.status(201).json(await service.actions.fromRecipe(req.params.id, req.body, caller(req)));
    }));
    router.get('/sites/:id/actions/:actionId', wrap(async (req, res) => {
        res.json(await service.actions.get(req.params.id, req.params.actionId, caller(req)));
    }));
    router.put('/sites/:id/actions/:actionId', wrap(async (req, res) => {
        res.json(await service.actions.put(req.params.id, req.params.actionId, req.body, caller(req)));
    }));
    router.delete('/sites/:id/actions/:actionId', wrap(async (req, res) => {
        await service.actions.remove(req.params.id, req.params.actionId, q(req), caller(req));
        res.status(204).end();
    }));
    router.put('/sites/:id/actions/:actionId/enabled', wrap(async (req, res) => {
        res.json(await service.actions.setEnabled(req.params.id, req.params.actionId, req.body, caller(req)));
    }));
    router.put('/sites/:id/actions/:actionId/recipe', wrap(async (req, res) => {
        res.json(await service.actions.editRecipe(req.params.id, req.params.actionId, req.body, caller(req)));
    }));
    router.post('/sites/:id/actions/:actionId/test', wrap(async (req, res) => {
        res.json(await service.actions.test(req.params.id, req.params.actionId, caller(req)));
    }));
    router.get('/sites/:id/actions/:actionId/usage', wrap(async (req, res) => {
        res.json(await service.actions.usage(req.params.id, req.params.actionId, caller(req)));
    }));
    router.get('/sites/:id/automations', wrap(async (req, res) => {
        res.json(await service.actions.automations(req.params.id, q(req), caller(req)));
    }));
    router.put('/sites/:id/automations/:automationId/recipe', wrap(async (req, res) => {
        res.json(await service.actions.editAutomationRecipe(req.params.id, req.params.automationId, req.body, caller(req)));
    }));
    router.delete('/sites/:id/automations/:automationId', wrap(async (req, res) => {
        await service.actions.removeAutomation(req.params.id, req.params.automationId, caller(req));
        res.status(204).end();
    }));
    router.post('/sites/:id/forms/:formId/flows/:flowId/test', wrap(async (req, res) => {
        res.json(await service.actions.testFormFlow(req.params.id, req.params.formId, req.params.flowId, req.body, caller(req)));
    }));
    router.get('/script-presets', wrap(async (_req, res) => {
        res.json(service.scriptPresets());
    }));
    router.get('/sites/:id/scripts', wrap(async (req, res) => {
        res.json(await service.listScripts(req.params.id, caller(req)));
    }));
    router.get('/sites/:id/texts', wrap(async (req, res) => {
        res.json(await service.listTexts(req.params.id, req.query, caller(req)));
    }));
    router.put('/sites/:id/texts/:name', wrap(async (req, res) => {
        res.json(await service.setText(req.params.id, req.params.name, req.body, caller(req)));
    }));
    router.delete('/sites/:id/texts/:name', wrap(async (req, res) => {
        await service.deleteText(req.params.id, req.params.name, caller(req), { force: ['1', 'true'].includes(String(q(req).force ?? '').toLowerCase()) });
        res.status(204).end();
    }));
    router.post('/sites/:id/maintenance', wrap(async (req, res) => {
        res.json(await service.setMaintenance(req.params.id, req.body, caller(req)));
    }));
    router.get('/sites/:id/theme/suggest', wrap(async (req, res) => {
        res.json(await service.themeSuggest(req.params.id, caller(req)));
    }));
    router.post('/themes/:id/preview', wrap(async (req, res) => {
        res.json(await service.previewThemePage(req.params.id, req.body, caller(req)));
    }));
    router.get('/themes/:id/sites', wrap(async (req, res) => {
        res.json(await service.themes.sitesOf(req.params.id, req.query));
    }));
    router.get('/themes/:id', wrap(async (req, res) => {
        res.json(await service.themes.get(req.params.id));
    }));
    router.get('/block-packs', wrap(async (req, res) => {
        res.json(service.listBlockPacks(req.query));
    }));
    router.put('/block-packs/:id/disabled', wrap(async (req, res) => {
        if (typeof req.body?.disabled !== 'boolean') throw new SiteError('disabled must be true or false', 400, 'disabled');
        res.json(await service.setBlockPackDisabled(req.params.id, req.body.disabled, caller(req)));
    }));
    router.post('/block-packs/:id/disable', wrap(async (req, res) => {
        res.json(await service.setBlockPackDisabled(req.params.id, true, caller(req)));
    }));
    router.post('/block-packs/:id/enable', wrap(async (req, res) => {
        res.json(await service.setBlockPackDisabled(req.params.id, false, caller(req)));
    }));
    router.get('/block-packs/:id', wrap(async (req, res) => {
        res.json(service.blocks.get(req.params.id));
    }));
    router.get('/block-packs/:id/files/*', wrap(async (req, res) => {
        const file = service.blocks.file(req.params.id, String(req.params[0] ?? ''));
        const etag = `"${file.hash.slice(0, 32)}"`;
        // sandboxed and never sniffed, like every file of a package
        res.set({ 'Content-Type': file.contentType, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'", 'Cache-Control': 'private, no-cache', ETag: etag });
        if ((req.get('if-none-match') ?? '').split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) {
            res.status(304).end();
            return;
        }
        res.status(200).end(file.bytes);
    }));
    router.get('/themes/:id/files/*', wrap(async (req, res) => {
        const file = await service.themes.file(req.params.id, String(req.params[0] ?? ''));
        const etag = `"${file.hash.slice(0, 32)}"`;
        // Every file of a package is sent sandboxed and never sniffed: an SVG opened in a tab runs nothing, also on the Console's origin
        res.set({ 'Content-Type': file.contentType, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'", 'Cache-Control': 'private, no-cache', ETag: etag });
        if ((req.get('if-none-match') ?? '').split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) {
            res.status(304).end();
            return;
        }
        res.status(200).end(file.bytes);
    }));
    router.get('/themes/:id/download', themesPermission, wrap(async (req, res) => {
        const { fileName, bytes } = await service.themes.download(req.params.id, caller(req));
        res.status(200).set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${fileName}"`, 'Content-Length': String(bytes.length) }).end(bytes);
    }));
    router.delete('/themes/:id', themesPermission, wrap(async (req, res) => {
        await service.themes.remove(req.params.id, caller(req));
        res.status(204).end();
    }));

    // Redirects
    router.get('/sites/:id/redirects', wrap(async (req, res) => {
        res.json(await service.listRedirects(req.params.id, q(req)));
    }));
    router.post('/sites/:id/redirects', wrap(async (req, res) => {
        res.status(201).json(await service.createRedirect(req.params.id, req.body, caller(req)));
    }));
    router.delete('/redirects/:id', wrap(async (req, res) => {
        await service.deleteRedirect(req.params.id, caller(req));
        res.status(204).end();
    }));

    router.use((_req, res) => {
        res.status(404).json({ error: 'not found', code: 'not_found' });
    });
    router.use(siteErrorHandler);
    return router;
}

/** The permissions the plugin adds to the server's catalog. */
export const SITE_PERMISSION_ENTRIES = [
    { name: SitePermissions.Read, description: 'See sites, pages, menus, forms, media, versions and redirects (not submissions); open the Site page of the Console', group: 'Site' },
    { name: SitePermissions.Edit, description: 'Create, edit, move and delete pages, restore revisions; edit menus and form definitions; upload and delete media', group: 'Site' },
    { name: SitePermissions.Publish, description: 'Publish and unpublish pages, activate versions, manage redirects', group: 'Site' },
    { name: SitePermissions.Design, description: 'Change a site\'s name, texts, logo, favicon, header and footer menus and theme', group: 'Site' },
    { name: SitePermissions.Forms, description: 'Read, mark, delete and export form submissions', group: 'Site' },
    { name: SitePermissions.Admin, description: 'Create and delete sites, set their address, delete versions, export a version', group: 'Site' },
    { name: SitePermissions.Scripts, description: 'Add, change and remove the scripts of a site (analytics, widgets, its own code) and the consent banner texts: they run in every visitor\'s browser', group: 'Site' },
    { name: SitePermissions.Themes, description: 'Install, upload, update, download and remove themes (a theme can run its own scripts on the pages of a site)', group: 'Site' },
];
