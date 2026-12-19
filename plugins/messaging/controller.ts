import { hasCliPermission } from '@qodalis/cli-server-abstractions';
import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { MessagingError, MessagingPermissions } from './model';
import { SYSTEM_CALLER, type MessagingCaller, type MessagingService } from './service';

export const MESSAGING_PREFIX = '/api/v1/qcli/messaging';
/** Where the anonymous endpoints are: provider webhooks and the unsubscribe link. */
export const MESSAGING_PUBLIC_PREFIX = '/api/qcli/messaging';

type AuthLike = { userId?: string; userName?: string; permissions?: string[] };

/** The caller of a request: the signed-in user with their permissions, or (a server without sign-in) the system. */
export function callerOf(req: Request): MessagingCaller {
    const auth = (req as Request & { qcliServerAuth?: AuthLike }).qcliServerAuth;
    if (!auth) return SYSTEM_CALLER;
    return { name: auth.userName, userId: auth.userId, signedIn: true, can: (permission) => hasCliPermission(auth.permissions, permission) };
}

/** Answers a {@link MessagingError} as `{ error, field?, position? }`; a bad JSON body as 400. */
export function messagingErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
    if (err instanceof MessagingError) {
        res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.field ? { field: err.field } : {}), ...(err.position !== undefined ? { position: err.position, line: err.line, column: err.column } : {}) });
        return;
    }
    const type = err && typeof err === 'object' ? (err as { type?: string }).type : undefined;
    if (type === 'entity.parse.failed') {
        res.status(400).json({ error: 'the body is not valid JSON' });
        return;
    }
    if (type === 'entity.too.large') {
        res.status(413).json({ error: 'the body is too large' });
        return;
    }
    next(err);
}

export const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
};

/**
 * The admin API (`/api/v1/qcli/messaging`): send, the delivery log, templates, providers, suppressions, the capture inbox
 * and stats. Permissions: `messaging:send` send, `messaging:read` the log, stats and capture, `messaging:manage` templates,
 * retry and cancel (and un-masked addresses and bodies), `messaging:admin` providers and suppressions.
 */
export function createMessagingController(service: MessagingService): Router {
    const router = Router();
    // Bodies are read by the server's JSON parser (1 MB; 16 MB on the send routes, for attachments); this one only covers a router mounted alone
    router.use(json({ limit: '16mb' }));
    const caller = callerOf;

    // Takes `attachments` (base64 `content`, up to the maxAttachmentBytes setting)
    router.post('/send', wrap(async (req, res) => {
        res.status(202).json(await service.send(req.body, caller(req)));
    }));
    router.get('/messages', wrap(async (req, res) => {
        res.json(await service.listMessages(caller(req), service.parseQuery(req.query)));
    }));
    router.get('/messages/:id', wrap(async (req, res) => {
        res.json(await service.getMessage(caller(req), req.params.id));
    }));
    router.post('/messages/:id/retry', wrap(async (req, res) => {
        res.json(await service.retry(caller(req), req.params.id));
    }));
    router.post('/messages/:id/cancel', wrap(async (req, res) => {
        res.json(await service.cancel(caller(req), req.params.id));
    }));
    router.get('/stats', wrap(async (req, res) => {
        res.json(await service.stats(caller(req), req.query.since));
    }));

    router.get('/templates', wrap(async (req, res) => {
        res.json(await service.listTemplates(caller(req), req.query));
    }));
    router.post('/templates/preview', wrap(async (req, res) => {
        res.json(await service.preview(caller(req), req.body));
    }));
    router.post('/templates/test', wrap(async (req, res) => {
        res.status(202).json(await service.testSend(caller(req), req.body));
    }));
    router.get('/templates/:key/:channel/:language', wrap(async (req, res) => {
        res.json(await service.getTemplate(caller(req), req.params.key, req.params.channel, req.params.language));
    }));
    router.put('/templates/:key/:channel/:language', wrap(async (req, res) => {
        res.json(await service.saveTemplate(caller(req), req.params.key, req.params.channel, req.params.language, req.body));
    }));
    router.delete('/templates/:key/:channel/:language', wrap(async (req, res) => {
        await service.resetTemplate(caller(req), req.params.key, req.params.channel, req.params.language);
        res.status(204).end();
    }));

    router.get('/providers', wrap(async (req, res) => {
        res.json(await service.listProviders(caller(req), req.query));
    }));
    router.post('/providers', wrap(async (req, res) => {
        res.status(201).json(await service.createProvider(caller(req), req.body));
    }));
    router.put('/providers/:id', wrap(async (req, res) => {
        res.json(await service.updateProvider(caller(req), req.params.id, req.body));
    }));
    router.delete('/providers/:id', wrap(async (req, res) => {
        await service.deleteProvider(caller(req), req.params.id);
        res.status(204).end();
    }));
    router.post('/providers/:id/test', wrap(async (req, res) => {
        res.json(await service.testProvider(caller(req), req.params.id));
    }));

    router.get('/suppressions', wrap(async (req, res) => {
        res.json(await service.listSuppressions(caller(req), req.query));
    }));
    router.post('/suppressions', wrap(async (req, res) => {
        res.status(201).json(await service.addSuppression(caller(req), req.body));
    }));
    router.delete('/suppressions/:channel/:address', wrap(async (req, res) => {
        await service.removeSuppression(caller(req), req.params.channel, req.params.address);
        res.status(204).end();
    }));

    router.get('/capture', wrap(async (req, res) => {
        res.json(await service.listCapture(caller(req), req.query));
    }));
    router.get('/capture/:id/attachments/:index', wrap(async (req, res) => {
        const a = await service.getCaptureAttachment(caller(req), req.params.id, /^\d+$/.test(req.params.index) ? Number(req.params.index) : -1);
        res.setHeader('Content-Type', a.contentType);
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(a.content);
    }));
    router.delete('/capture', wrap(async (req, res) => {
        await service.clearCapture(caller(req));
        res.status(204).end();
    }));

    router.use((_req, res) => {
        res.status(404).json({ error: 'not found' });
    });
    router.use(messagingErrorHandler);
    return router;
}

/** The permissions the plugin adds to the server's catalog. */
export const MESSAGING_PERMISSION_ENTRIES = [
    { name: MessagingPermissions.Send, description: 'Send messages (email, SMS, push, chat)', group: 'Messaging' },
    { name: MessagingPermissions.Read, description: 'See the delivery log (addresses masked), stats and the capture inbox', group: 'Messaging' },
    { name: MessagingPermissions.Manage, description: 'See addresses and bodies, edit templates, retry and cancel messages', group: 'Messaging' },
    { name: MessagingPermissions.Admin, description: 'Providers and the suppression list', group: 'Messaging' },
];
