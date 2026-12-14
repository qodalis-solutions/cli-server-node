import { cutAtWord, parseFeed, stripHtml, type FeedItem } from './feed-parser';
import { safeFetch, type FeedResponse } from './safe-fetch';
import { isoNow, newId, snapshotOf, type ArticleRecord, type SourceRecord } from './model';
import { slugify, uniqueSlug } from './slug';
import type { ContentStore } from './store';

/** The result of one import run. */
export interface ImportResult {
    fetched: number;
    added: number;
    skipped: number;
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
            for (const item of items) {
                // One item that cannot be stored never fails the run
                try {
                    const link = item.link.trim();
                    if (!link || !isHttpUrl(link) || link.length > 700 || seen.has(link)) {
                        result.skipped++;
                        continue;
                    }
                    seen.add(link);
                    // Any status counts: a hidden article is a tombstone, a draft waits for approval
                    if (await store.findBySourceUrl(link)) {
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
                        sourceUrl: link,
                        sourceId: source.id,
                        // An image address longer than the column is left out, not a reason to skip the item
                        coverUrl: source.allowImages && item.image && isHttpUrl(item.image) && item.image.length <= 700 ? item.image : null,
                        language: source.language ?? 'en',
                        authors: [],
                        status: source.requireApproval ? 'draft' : 'published',
                        publishAt: null,
                        publishedAt: item.date ?? now,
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
        } catch (err) {
            result.error = err instanceof Error ? err.message : String(err);
        }
        // The source as it is now (edited or deleted while the run went)
        const current = await store.getSource(source.id);
        if (current) await store.saveSource({ ...current, lastFetchedAt: now || isoNow(), lastError: result.error ?? null });
        return result;
    }
}
