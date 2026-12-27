import type { NextFunction, Request, Response } from 'express';
import { scrubSecrets } from '@qodalis/cli-server-abstractions';

/**
 * The one choke point of every JSON answer of the data explorer routes: an `error` text in the body (at the top, or in the
 * elements of an array property such as a script's `statements`) is scrubbed of credentials before it is sent, whoever wrote it
 * (a route's catch, a refusal, a provider's message passed through). Row data (`rows`, `columns`) is never touched.
 */
export function scrubErrorBody(body: unknown): unknown {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return body;
    const record = body as Record<string, unknown>;
    let copy: Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(record)) {
        if (key === 'rows' || key === 'columns') continue;
        let next = value;
        if (key === 'error' && typeof value === 'string') next = scrubSecrets(value);
        else if (Array.isArray(value)) {
            let items: unknown[] | undefined;
            value.forEach((item, i) => {
                if (item === null || typeof item !== 'object' || Array.isArray(item)) return;
                const e = (item as Record<string, unknown>).error;
                if (typeof e === 'string' && scrubSecrets(e) !== e) (items ??= [...value])[i] = { ...(item as object), error: scrubSecrets(e) };
            });
            if (items) next = items;
        }
        if (next !== value) (copy ??= { ...record })[key] = next;
    }
    return copy ?? body;
}

/** Router middleware: every `res.json` of the routes under it goes through {@link scrubErrorBody}. */
export function scrubJsonErrors(_req: Request, res: Response, next: NextFunction): void {
    const json = res.json.bind(res);
    res.json = (body?: unknown): Response => json(scrubErrorBody(body));
    next();
}

/** Router error handler (last): an error thrown outside a route's own catch answers JSON with a scrubbed message, never the default page with its stack. */
export function scrubbedErrorHandler(err: any, _req: Request, res: Response, next: NextFunction): void {
    if (res.headersSent) {
        next(err);
        return;
    }
    const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
    res.status(status).json({ error: scrubSecrets(err?.message ?? String(err)) });
}
