import { cutAtWord, firstImageSrc, parseFeed, stripHtml, type FeedItem } from './feed-parser';
import { safeFetch, type FeedResponse } from './safe-fetch';
import { isoNow, newId, snapshotOf, type ArticleRecord, type ContentImportContext, type ContentImportHook, type SourceRecord } from './model';
import { canonicalSourceUrl, sourceUrlVariants } from './source-url';
import { slugify, uniqueSlug } from './slug';
import type { ContentStore } from './store';

/** The result of one import run. */
export interface ImportResult {
    fetched: number;
    added: number;
    skipped: number;
    /** Items the import hook (or saving) failed on: the run goes on, the source's last error says so. */
    failed?: number;
    error?: string;
}

/** How a feed is fetched; the default checks every address and redirect and caps the body. A test passes its recorded feeds. */
export type FeedFetcher = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<FeedResponse>;

export interface ImporterOptions {
    store: ContentStore;
    /** Version in the `User-Agent: QodalisCLI-Content/<version>`. */
    version: string;
    fetcher?: FeedFetcher;
    timeoutMs?: number;
    /** Fetch from loopback, private and other special addresses too (default false: tests, a feed on localhost in development). */
    allowPrivateFeedHosts?: boolean;
    /** Largest feed in bytes (default 8 MB). */
    maxFeedBytes?: number;
    /** Default comments mode of new articles. */
    commentsMode: () => Promise<'open' | 'closed' | 'hidden'>;
    keepRevisions: number;
    /** Runs for every new item before it is saved. */
    onImport?: ContentImportHook;
    logger?: { warn(message: string, ...args: unknown[]): void };
    now?: () => Date;
}

const MAX_FEED_BYTES = 8 * 1024 * 1024;

/** True for an http(s) URL. */
export function isHttpUrl(value: string): boolean {
    try {
        const u = new URL(value);
        return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
        return false;
    }
}

const validImage = (url: string | null | undefined): string | null => (url && isHttpUrl(url) && url.length <= 700 ? url : null);

/** A hook's terms (lists or sets): trimmed, unique ignoring case, sorted, empty ones dropped. */
function normalizeTerms(terms: Record<string, string[] | Set<string>>): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [key, raw] of Object.entries(terms ?? {})) {
        const values: string[] = [];
        for (const value of raw ?? []) {
            const t = String(value).trim();
            if (t && !values.some((x) => x.toLowerCase() === t.toLowerCase())) values.push(t);
        }
        if (values.length) out[key.toLowerCase()] = [...(out[key.toLowerCase()] ?? []), ...values].sort();
    }
    return out;
}

/** Category ids or slugs to ids, unknown ones dropped. */
function resolveCategories(refs: string[], known: Array<{ id: string; slug: string }>): string[] {
    const ids = (refs ?? []).map((r) => known.find((c) => c.id === r || c.slug === r)?.id).filter((id): id is string => !!id);
    return Array.from(new Set(ids)).sort();
}

/** Reads feeds (RSS 2.0, Atom 1.0) and adds their items as `link` articles, skipping what exists (any status). */
export class ContentImporter {
    private readonly inFlight = new Map<string, Promise<ImportResult>>();

    constructor(private readonly options: ImporterOptions) {}

    /** Runs the source's import; a run already going for the source is joined. Never throws: a failure is the result's `error`. */
    run(source: SourceRecord): Promise<ImportResult> {
        const running = this.inFlight.get(source.id);
        if (running) return running;
        const promise = this.import(source).finally(() => this.inFlight.delete(source.id));
        this.inFlight.set(source.id, promise);
        return promise;
    }

    private async fetchFeed(url: string): Promise<{ text: string; status: number; contentType: string }> {
        if (!isHttpUrl(url)) throw new Error('the feed URL must be http or https');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 20_000);
        try {
            const max = this.options.maxFeedBytes ?? MAX_FEED_BYTES;
            const fetcher: FeedFetcher =
                this.options.fetcher ?? ((u, init) => safeFetch(u, { ...init, allowPrivate: this.options.allowPrivateFeedHosts, maxBytes: max }));
            const res = await fetcher(url, {
                signal: controller.signal,
                headers: { 'User-Agent': `QodalisCLI-Content/${this.options.version}`, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5' },
            });
            if (!res.ok) throw new Error(`the feed answered HTTP ${res.status}`);
            const text = await res.text();
            if (Buffer.byteLength(text) > max) throw new Error(`the feed is larger than ${Math.round(max / 1024 / 1024)} MB`);
            return { text, status: res.status, contentType: res.contentType ?? 'unknown' };
        } catch (err) {
            if (controller.signal.aborted) throw new Error(`the feed did not answer within ${Math.round((this.options.timeoutMs ?? 20_000) / 1000)} s`);
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    private async import(source: SourceRecord): Promise<ImportResult> {
        const store = this.options.store;
        const result: ImportResult = { fetched: 0, added: 0, skipped: 0 };
        const now = (this.options.now ?? (() => new Date()))().toISOString();
        let itemError: string | null = null;
        try {
            const fetched = await this.fetchFeed(source.feedUrl);
            let items: FeedItem[];
            try {
                items = parseFeed(fetched.text);
            } catch {
                // Never echo what the server answered: it may be an internal page
                throw new Error(`not a valid RSS/Atom feed (HTTP ${fetched.status}, content-type ${fetched.contentType.split(';')[0].trim().slice(0, 100)})`);
            }
            result.fetched = items.length;
            const categories = await store.listCategories();
            const categoryIds = source.categories
                .map((ref) => categories.find((c) => c.id === ref || c.slug === ref)?.id)
                .filter((id): id is string => !!id);
            const mode = await this.options.commentsMode();
            const seen = new Set<string>();
            const patterns = source.excludeUrlPatterns.map((p) => p.toLowerCase()).filter(Boolean);
            const nowMs = new Date(now).getTime();
            const oldest = source.maxAgeDays ? nowMs - source.maxAgeDays * 86_400_000 : null;
            let failed = 0;
            let firstFailure = '';
            for (const item of items) {
                // One item that cannot be stored never fails the run
                try {
                    const link = item.link.trim();
                    if (!link || !isHttpUrl(link) || link.length > 700 || seen.has(canonicalSourceUrl(link))) {
                        result.skipped++;
                        continue;
                    }
                    seen.add(canonicalSourceUrl(link));
                    // Not stored at all (no tombstone): a pattern of the source, or older than it keeps
                    const lowerLink = link.toLowerCase();
                    if (patterns.some((p) => lowerLink.includes(p)) || (oldest !== null && item.date && new Date(item.date).getTime() < oldest)) {
                        result.skipped++;
                        continue;
                    }
                    // Any status counts: a hidden article is a tombstone, a draft waits for approval
                    if (await store.findBySourceUrls(sourceUrlVariants(link))) {
                        result.skipped++;
                        continue;
                    }
                    const title = (item.title.trim() || link).slice(0, 500);
                    const slug = await uniqueSlug(slugify(title) || 'link', (s) => store.slugTaken(s));
                    const excerpt = cutAtWord(stripHtml(item.summary), Math.min(Math.max(1, source.summaryLength), 2000)) || null;
                    const article: ArticleRecord = {
                        id: newId(),
                        kind: 'link',
                        slug,
                        title,
                        excerpt,
                        body: null,
                        sourceUrl: canonicalSourceUrl(link),
                        sourceId: source.id,
                        // An image address longer than the column is left out, not a reason to skip the item
                        coverUrl: source.allowImages ? validImage(item.image) ?? validImage(firstImageSrc(item.html)) : null,
                        language: source.language ?? 'en',
                        authors: [],
                        status: source.requireApproval ? 'draft' : 'published',
                        publishAt: null,
                        // A feed dating an item in the future never sorts it first
                        publishedAt: item.date && item.date < now ? item.date : now,
                        createdAt: now,
                        updatedAt: now,
                        createdBy: `importer:${source.id}`,
                        updatedBy: `importer:${source.id}`,
                        metaTitle: null,
                        metaDescription: null,
                        canonicalUrl: null,
                        ogImageUrl: null,
                        commentsMode: mode,
                        commentCount: 0,
                        revision: 1,
                        categories: [...categoryIds].sort(),
                        tags: [],
                        terms: Object.fromEntries(Object.entries(source.terms).map(([k, v]) => [k, [...v].sort()])),
                    };
                    if (this.options.onImport) {
                        const ctx: ContentImportContext = {
                            source: { ...source },
                            title: article.title,
                            excerpt: article.excerpt,
                            sourceUrl: link,
                            language: article.language,
                            terms: Object.fromEntries(Object.entries(article.terms).map(([k, v]) => [k, [...v]])),
                            categories: [...article.categories],
                            skip: false,
                        };
                        try {
                            await this.options.onImport(ctx);
                        } catch (err) {
                            failed++;
                            const message = err instanceof Error ? err.message : String(err);
                            firstFailure ||= message;
                            this.options.logger?.warn(`content: the import hook failed for ${link}: ${message}`);
                            result.skipped++;
                            continue;
                        }
                        if (ctx.skip) {
                            result.skipped++;
                            continue;
                        }
                        article.terms = normalizeTerms(ctx.terms);
                        article.categories = resolveCategories(ctx.categories, categories);
                    }
                    try {
                        await store.saveArticle(article, {
                            create: true,
                            keepRevisions: this.options.keepRevisions,
                            revision: { articleId: article.id, revision: 1, snapshot: snapshotOf(article), createdAt: now, createdBy: article.createdBy },
                        });
                        result.added++;
                    } catch {
                        // Added meanwhile (a concurrent run, another server): the same as an existing one
                        result.skipped++;
                    }
                } catch {
                    result.skipped++;
                }
            }
            if (failed > 0) {
                result.failed = failed;
                itemError = `${failed} item(s) failed in the import hook: ${firstFailure}`.slice(0, 1000);
            }
        } catch (err) {
            result.error = err instanceof Error ? err.message : String(err);
        }
        // The source as it is now (edited or deleted while the run went)
        const current = await store.getSource(source.id);
        if (current) await store.saveSource({ ...current, lastFetchedAt: now || isoNow(), lastError: result.error ?? itemError });
        return result;
    }
}
