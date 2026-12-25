import { cliEtag, cliResponseCache, cliSendCached, type ICliCache } from '@qodalis/cli-server-abstractions';
import { Router, json, type Request, type Response } from 'express';
import { callerOf, contentErrorHandler, wrap } from './controller';
import { ContentError, type ArticleRecord, type ContentCommenter } from './model';
import type { ContentCaller, ContentService } from './service';

// Characters XML 1.0 does not allow are dropped (a control character in a title would make the whole feed unparseable)
const INVALID_XML = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const xml = (s: string) => s.replace(INVALID_XML, '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);

export interface PublicApiOptions {
    /** Where the site's pages are (`https://example.com/blog`): the feeds' channel link and Atom id, and every article link. */
    publicBaseUrl?: string;
    /** The server's public URL (`https://api.example.com`): the feeds' `rel="self"` link is this + the endpoint's path; else it comes from the request. */
    publicApiBaseUrl?: string;
    feedTitle: string;
    feedDescription: string;
    cacheSeconds: number;
    /** Identifies who comments on the public comment routes; when set the CLI principal is not consulted there. */
    commenter?: (req: Request) => ContentCommenter | null | Promise<ContentCommenter | null>;
    logger?: { warn(message: string, ...args: unknown[]): void };
    /** The cache the public GET answers are kept in (tags `content:articles` and `content:article:<slug>`); resolved on each request, so it may arrive after the router is built. */
    cache?: () => ICliCache | undefined;
}

/**
 * The public read API (`/api/qcli/content/public`): published articles, their approved comments, comment posting
 * (signed in, or guests when the setting allows), the RSS and Atom feeds and the sitemap. Responses carry an `ETag`
 * and `Cache-Control: public, max-age=<cacheSeconds>`; `If-None-Match` answers 304.
 */
export function createPublicContentController(service: ContentService, options: PublicApiOptions): Router {
    const router = Router();
    router.use(json({ limit: '64kb' }));
    const maxAge = options.cacheSeconds;

    // Public GET answers are cached (never for a request with credentials: the middleware's rule); the comments of a site that
    // identifies its readers through a hook differ per reader, so they are left out then
    const cached = options.cache && maxAge > 0 ? new Map<ICliCache, ReturnType<typeof cliResponseCache>>() : undefined;
    router.use((req, res, next) => {
        const cache = options.cache?.();
        if (!cached || !cache || (options.commenter && /\/comments\/?$/.test(req.path))) return next();
        let middleware = cached.get(cache);
        if (!middleware) {
            middleware = cliResponseCache({
                cache,
                ttl: maxAge,
                tags: (r) => {
                    const slug = /^\/articles\/([^/]+)/.exec(r.url ?? '')?.[1];
                    return ['content:articles', ...(slug ? [`content:article:${decodeURIComponent(slug)}`] : [])];
                },
            });
            cached.set(cache, middleware);
        }
        middleware(req, res, next);
    });

    const send = (req: Request, res: Response, contentType: string, body: string): void => {
        // An answer that holds the request's own scheme and host is shared only when the server has a public URL to build it from (contract 22)
        const cacheControl = res.locals.requestDerived ? 'no-store' : `public, max-age=${maxAge}`;
        void cliSendCached(req, res, { etag: cliEtag(body), cacheControl }, () => res.status(200).type(contentType).send(body));
    };
    const sendJson = (req: Request, res: Response, value: unknown) => send(req, res, 'application/json; charset=utf-8', JSON.stringify(value));
    // Anything else than a cached read is never cached
    router.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') res.setHeader('Cache-Control', 'no-store');
        next();
    });

    // Who comments: the host's commenter hook when set (null = signed out; a throw answers 500), else the CLI principal
    const commenterOf = async (req: Request): Promise<ContentCaller> => {
        const hook = options.commenter;
        if (!hook) return callerOf(req);
        const ip = req.ip || req.socket?.remoteAddress || undefined;
        let commenter: ContentCommenter | null;
        try {
            commenter = await hook(req);
        } catch (err) {
            options.logger?.warn(`content: commenter hook failed: ${err instanceof Error ? err.message : String(err)}`);
            throw new ContentError('the commenter could not be identified', 500, undefined, 'internal_error');
        }
        if (!commenter) return { signedIn: false, can: () => false, ip };
        const userId = typeof commenter.userId === 'string' ? commenter.userId.trim() : '';
        const name = typeof commenter.name === 'string' ? commenter.name.trim().slice(0, 80).trim() : '';
        if (!userId || !name) throw new ContentError('the commenter needs a user id and a name', 400, undefined, 'invalid');
        return { userId, name, signedIn: true, can: () => false, ip };
    };

    const base = (req: Request): string => {
        const configured = options.publicBaseUrl?.replace(/\/+$/, '');
        return configured ?? `${req.protocol}://${req.get('host') ?? 'localhost'}`;
    };
    const linkOf = (req: Request, a: ArticleRecord) => `${base(req)}/${a.slug}`;
    // The feed's own address (rel="self"): the API's, not the site's
    const selfOf = (req: Request): string => `${options.publicApiBaseUrl?.replace(/\/+$/, '') ?? `${req.protocol}://${req.get('host') ?? 'localhost'}`}${req.baseUrl}${req.path}`;

    router.get('/articles', wrap(async (req, res) => {
        const query = service.parseArticleQuery(req.query, { pub: true, maxSize: 100 });
        const { items, total } = await service.listArticles(query);
        sendJson(req, res, { items: await service.publicSummaries(items), total });
    }));

    router.get('/articles/:slug', wrap(async (req, res) => {
        const found = await service.publicArticleBySlug(req.params.slug);
        if ('redirect' in found) {
            res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
            res.redirect(301, `${req.baseUrl}/articles/${encodeURIComponent(found.redirect)}`);
            return;
        }
        sendJson(req, res, await service.publicArticleJson(found.article));
    }));

    router.get('/articles/:slug/comments', wrap(async (req, res) => {
        // The answer depends on who asks (own pending comments), so caches key on the credentials too
        res.vary('Authorization');
        res.vary('Cookie');
        const caller = await commenterOf(req);
        const result = await service.publicComments(req.params.slug, req.query, caller);
        // The own pending comments of a signed-in reader differ per reader: not shared
        if (caller.userId) {
            res.setHeader('Cache-Control', 'private, no-store');
            res.json(result);
            return;
        }
        sendJson(req, res, result);
    }));

    router.post('/articles/:slug/comments', wrap(async (req, res) => {
        res.status(201).json(await service.postComment(req.params.slug, req.body, await commenterOf(req)));
    }));
    router.patch('/comments/:id', wrap(async (req, res) => {
        res.json(await service.editComment(req.params.id, req.body, await commenterOf(req)));
    }));
    router.delete('/comments/:id', wrap(async (req, res) => {
        await service.deleteOwnComment(req.params.id, await commenterOf(req));
        res.status(204).end();
    }));
    router.post('/comments/:id/report', wrap(async (req, res) => {
        await service.reportComment(req.params.id, req.body, await commenterOf(req));
        res.status(204).end();
    }));

    router.get('/feed.xml', wrap(async (req, res) => {
        if (!options.publicBaseUrl || !options.publicApiBaseUrl) res.locals.requestDerived = true;
        const articles = await service.feedArticles(req.query);
        const names = await service.categoryNames();
        const self = selfOf(req);
        const items = articles
            .map(
                (a) =>
                    `<item><title>${xml(a.title)}</title><link>${xml(linkOf(req, a))}</link><guid isPermaLink="true">${xml(linkOf(req, a))}</guid>` +
                    `${a.publishedAt ? `<pubDate>${new Date(a.publishedAt).toUTCString()}</pubDate>` : ''}` +
                    `${a.excerpt ? `<description>${xml(a.excerpt)}</description>` : ''}${[...a.categories.map((c) => names.get(c)).filter((n): n is string => !!n), ...a.tags].map((t) => `<category>${xml(t)}</category>`).join('')}</item>`,
            )
            .join('');
        const latest = articles[0]?.publishedAt;
        send(
            req,
            res,
            'application/rss+xml; charset=utf-8',
            `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${xml(options.feedTitle)}</title><link>${xml(base(req))}</link>` +
                `<description>${xml(options.feedDescription || options.feedTitle)}</description>${latest ? `<lastBuildDate>${new Date(latest).toUTCString()}</lastBuildDate>` : ''}` +
                `<atom:link href="${xml(self)}" rel="self" type="application/rss+xml"/>${items}</channel></rss>\n`,
        );
    }));

    router.get('/atom.xml', wrap(async (req, res) => {
        if (!options.publicBaseUrl || !options.publicApiBaseUrl) res.locals.requestDerived = true;
        const articles = await service.feedArticles(req.query);
        const names = await service.categoryNames();
        const self = selfOf(req);
        const updated = articles.map((a) => a.updatedAt).sort().pop() ?? new Date(0).toISOString();
        const entries = articles
            .map(
                (a) =>
                    `<entry><title>${xml(a.title)}</title><link href="${xml(linkOf(req, a))}"/><id>${xml(linkOf(req, a))}</id><updated>${a.updatedAt}</updated>` +
                    `${a.publishedAt ? `<published>${a.publishedAt}</published>` : ''}${a.excerpt ? `<summary>${xml(a.excerpt)}</summary>` : ''}${[...a.categories.map((c) => names.get(c)).filter((n): n is string => !!n), ...a.tags].map((t) => `<category term="${xml(t)}"/>`).join('')}</entry>`,
            )
            .join('');
        send(
            req,
            res,
            'application/atom+xml; charset=utf-8',
            `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom"><title>${xml(options.feedTitle)}</title>${options.feedDescription ? `<subtitle>${xml(options.feedDescription)}</subtitle>` : ''}` +
                `<link href="${xml(base(req))}"/><link rel="self" href="${xml(self)}"/><id>${xml(base(req))}</id><updated>${updated}</updated>${entries}</feed>\n`,
        );
    }));

    router.get('/sitemap.xml', wrap(async (req, res) => {
        if (!options.publicBaseUrl) res.locals.requestDerived = true;
        const articles = await service.sitemapArticles();
        const urls = articles.map((a) => `<url><loc>${xml(linkOf(req, a))}</loc><lastmod>${a.updatedAt}</lastmod></url>`).join('');
        send(req, res, 'application/xml; charset=utf-8', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>\n`);
    }));

    router.use((_req, res) => {
        res.status(404).json({ error: 'not found', code: 'not_found' });
    });
    router.use(contentErrorHandler);
    return router;
}

export { ContentError };
