import { hasCliPermission } from '@qodalis/cli-server-abstractions';
import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { isDeadlock, isUniqueViolation } from './db-errors';
import { ContentError, ContentPermissions } from './model';
import { SYSTEM_CALLER, type ContentCaller, type ContentService } from './service';

export const CONTENT_PREFIX = '/api/v1/qcli/content';
export const CONTENT_PUBLIC_PREFIX = '/api/qcli/content/public';

type AuthLike = { userId?: string; userName?: string; permissions?: string[] };

/** The caller of a request: the signed-in user with their permissions, or (a server without sign-in) one who may do everything. */
export function callerOf(req: Request): ContentCaller {
    const auth = (req as Request & { qcliServerAuth?: AuthLike }).qcliServerAuth;
    const ip = req.ip || req.socket?.remoteAddress || undefined;
    if (!auth) return { ...SYSTEM_CALLER, ip };
    return {
        name: auth.userName,
        userId: auth.userId,
        signedIn: true,
        can: (permission) => hasCliPermission(auth.permissions, permission),
        ip,
    };
}

/** Answers a {@link ContentError} as `{ error, field? }`; a bad JSON body as 400. */
export function contentErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
    if (err instanceof ContentError) {
        res.status(err.status).json({ error: err.message, code: err.code, ...(err.field ? { field: err.field } : {}) });
        return;
    }
    // Two writers at once: the loser's unique or primary key fails; that is a conflict, never a server error
    // A deadlock was retried once inside the store; the write was rolled back, not committed
    if (isDeadlock(err)) {
        res.status(409).json({ error: 'the database was busy with another change; nothing was saved, try again', code: 'conflict' });
        return;
    }
    if (isUniqueViolation(err)) {
        res.status(409).json({ error: 'the same record was created at the same moment; try again', code: 'conflict' });
        return;
    }
    if (err && typeof err === 'object' && (err as { type?: string }).type === 'entity.parse.failed') {
        res.status(400).json({ error: 'the body is not valid JSON', code: 'invalid' });
        return;
    }
    if (err && typeof err === 'object' && (err as { type?: string }).type === 'entity.too.large') {
        res.status(413).json({ error: 'the body is too large', code: 'invalid' });
        return;
    }
    next(err);
}

export const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
};

/**
 * The admin API (`/api/v1/qcli/content`): articles, revisions, categories, taxonomies, sources, comments, settings and stats.
 * Permissions: `content:read` GET, `content:write` changes, `content:publish` setting published or scheduled and restoring,
 * `content:sources` sources, `comments:moderate` comments, `content:admin` settings and deleting articles and sources
 * (the route permissions of the plugin enforce the first of them on a protected server; the service checks the rest).
 */
export function createContentController(service: ContentService): Router {
    const router = Router();
    router.use(json({ limit: '2mb' }));
    const caller = callerOf;

    router.get('/stats', wrap(async (_req, res) => {
        res.json(await service.stats());
    }));

    // Articles (bulk before /:id)
    router.get('/articles', wrap(async (req, res) => {
        const query = service.parseArticleQuery(req.query, { pub: false });
        const { items, total } = await service.listArticles(query);
        res.json({ items: await service.summaries(items), total });
    }));
    router.post('/articles/bulk', wrap(async (req, res) => {
        res.json(await service.bulkArticles(req.body, caller(req)));
    }));
    router.post('/articles', wrap(async (req, res) => {
        res.status(201).json(await service.createArticle(req.body, caller(req)));
    }));
    router.get('/articles/:id', wrap(async (req, res) => {
        res.json(await service.getArticleJson(req.params.id));
    }));
    router.put('/articles/:id', wrap(async (req, res) => {
        res.json(await service.updateArticle(req.params.id, req.body, caller(req)));
    }));
    router.delete('/articles/:id', wrap(async (req, res) => {
        await service.deleteArticle(req.params.id, caller(req));
        res.status(204).end();
    }));
    router.get('/articles/:id/revisions', wrap(async (req, res) => {
        res.json(await service.listRevisions(req.params.id, req.query));
    }));
    router.get('/articles/:id/revisions/:rev', wrap(async (req, res) => {
        res.json(await service.getRevision(req.params.id, revisionNumber(req.params.rev)));
    }));
    router.post('/articles/:id/revisions/:rev/restore', wrap(async (req, res) => {
        res.json(await service.restoreRevision(req.params.id, revisionNumber(req.params.rev), caller(req)));
    }));

    // Categories and taxonomies
    router.get('/categories', wrap(async (req, res) => {
        res.json(await service.listCategories(req.query));
    }));
    router.post('/categories', wrap(async (req, res) => {
        res.status(201).json(await service.createCategory(req.body, caller(req)));
    }));
    router.put('/categories/:id', wrap(async (req, res) => {
        res.json(await service.updateCategory(req.params.id, req.body, caller(req)));
    }));
    router.delete('/categories/:id', wrap(async (req, res) => {
        await service.deleteCategory(req.params.id, caller(req));
        res.status(204).end();
    }));
    router.get('/taxonomies', wrap(async (req, res) => {
        res.json(await service.taxonomies(req.query));
    }));
    router.get('/taxonomies/:key/values', wrap(async (req, res) => {
        res.json(await service.taxonomyValues(req.params.key, req.query));
    }));

    // Sources
    router.get('/sources', wrap(async (req, res) => {
        res.json(await service.listSources(req.query));
    }));
    router.post('/sources', wrap(async (req, res) => {
        res.status(201).json(await service.createSource(req.body, caller(req)));
    }));
    router.get('/sources/:id', wrap(async (req, res) => {
        res.json(await service.getSource(req.params.id));
    }));
    router.put('/sources/:id', wrap(async (req, res) => {
        res.json(await service.updateSource(req.params.id, req.body, caller(req)));
    }));
    router.delete('/sources/:id', wrap(async (req, res) => {
        await service.deleteSource(req.params.id, caller(req));
        res.status(204).end();
    }));
    router.post('/sources/:id/fetch', wrap(async (req, res) => {
        res.json(await service.fetchSource(req.params.id, caller(req)));
    }));

    // Comments
    router.get('/comments', wrap(async (req, res) => {
        res.json(await service.listAdminComments(req.query));
    }));
    router.post('/comments/bulk', wrap(async (req, res) => {
        res.json(await service.bulkComments(req.body, caller(req)));
    }));

    // Settings
    router.get('/settings', wrap(async (_req, res) => {
        res.json(await service.settings());
    }));
    router.put('/settings', wrap(async (req, res) => {
        res.json(await service.updateSettings(req.body, caller(req)));
    }));

    router.use((_req, res) => {
        res.status(404).json({ error: 'not found', code: 'not_found' });
    });
    router.use(contentErrorHandler);
    return router;
}

function revisionNumber(value: string): number {
    if (!/^\d+$/.test(value)) throw new ContentError('revision must be a whole number', 400, 'revision');
    return Number(value);
}

/** The permissions the plugin adds to the server's catalog. */
export const CONTENT_PERMISSION_ENTRIES = [
    { name: ContentPermissions.Read, description: 'See every article (drafts and all statuses), categories, sources and stats', group: 'Content' },
    { name: ContentPermissions.Write, description: 'Create, edit, hide and categorize articles', group: 'Content' },
    { name: ContentPermissions.Publish, description: 'Publish and schedule articles, restore revisions', group: 'Content' },
    { name: ContentPermissions.Sources, description: 'Manage feed importer sources and fetch them', group: 'Content' },
    { name: ContentPermissions.ModerateComments, description: 'Moderate comments (queue, approve, spam, delete, reports)', group: 'Content' },
    { name: ContentPermissions.Admin, description: 'Content settings, deleting articles and sources', group: 'Content' },
];
