import { Router, raw, type Request } from 'express';
import { MessagingError } from './model';
import { messagingErrorHandler, wrap } from './controller';
import type { MessagingService } from './service';

const page = (title: string, message: string) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${title}</h1><p>${message}</p></body></html>`;

/**
 * The anonymous endpoints: `POST /webhooks/:providerId` (the provider verifies its signature on the raw body) and
 * `GET|POST /unsubscribe?t=<token>` (the signed link of marketing email; POST is the one-click `List-Unsubscribe-Post`).
 */
export function createPublicMessagingController(service: MessagingService): Router {
    const router = Router();
    // The server's JSON parser keeps `req.rawBody`; any other content type is read here
    router.post(
        '/webhooks/:providerId',
        raw({ type: () => true, limit: '1mb' }),
        wrap(async (req, res) => {
            const body = (req as Request & { rawBody?: Buffer }).rawBody ?? (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
            const headers: Record<string, string | undefined> = {};
            for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(',') : v;
            await service.handleWebhook(req.params.providerId, { headers, body: body.toString('utf8') });
            res.status(200).json({ ok: true });
        }),
    );
    const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
    // GET only asks: a mail scanner that follows the link must not unsubscribe anyone
    router.get(
        '/unsubscribe',
        wrap(async (req, res) => {
            const token = String(req.query.t ?? '');
            const { channel, address } = service.verifyUnsubscribe(token);
            const shown = channel === 'email' ? `${address[0]}***${address.slice(address.indexOf('@'))}` : channel;
            res.status(200).type('html').send(
                page(
                    'Unsubscribe',
                    `Stop receiving these messages at ${esc(shown)}?</p><form method="post" action="?t=${encodeURIComponent(token)}"><button type="submit" style="font:inherit;padding:.5rem 1rem">Unsubscribe</button></form><p>`,
                ),
            );
        }),
    );
    // The button's POST, and the one-click POST of mail clients (RFC 8058)
    router.post(
        '/unsubscribe',
        wrap(async (req, res) => {
            await service.unsubscribe(String(req.query.t ?? ''));
            if (String(req.headers.accept ?? '').includes('text/html')) res.status(200).type('html').send(page('Unsubscribed', 'You will not receive these messages any more.'));
            else res.status(200).json({ ok: true });
        }),
    );
    router.use((err: unknown, req: Request, res: import('express').Response, next: import('express').NextFunction) => {
        // A bad link on GET is a page for a person; the POST (one-click) answers JSON unless it asks for HTML
        if (err instanceof MessagingError && req.path === '/unsubscribe' && (req.method === 'GET' || String(req.headers.accept ?? '').includes('text/html'))) {
            res.status(err.status).type('html').send(page('Not valid', err.message));
            return;
        }
        messagingErrorHandler(err, req, res, next);
    });
    return router;
}
