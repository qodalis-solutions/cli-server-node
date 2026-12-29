import { createHash } from 'crypto';
import type { AuditEntry, IQdNotifications } from '@qodalis/server-abstractions';
import { ContentImporter, isHttpUrl, type FeedFetcher, type ImportResult } from './importer';
import {
    ArticleConflictError,
    MAX_ACTOR_LENGTH,
    ARTICLE_KINDS,
    ARTICLE_STATUSES,
    COMMENTS_MODES,
    COMMENT_STATUSES,
    ContentError,
    ContentPermissions,
    DEFAULT_SETTINGS,
    MAX_REVISIONS,
    isoNow,
    newId,
    parseDate,
    snapshotOf,
    toArticle,
    toSummary,
    type ArticleKind,
    type ArticleQuery,
    type ArticleRecord,
    type ArticleSnapshot,
    type ArticleSort,
    type ArticleStatus,
    type CategoryRecord,
    type CommentRecord,
    type CommentStatus,
    type CommentsMode,
    type ContentSettings,
    type SourceRecord,
    type ArticleSourceInfo,
    type ContentAuthorAvatarsHook,
    type ContentImportHook,
} from './model';
import { canonicalSourceUrl, sourceUrlVariants } from './source-url';
import { SLUG_PATTERN, slugify, uniqueSlug } from './slug';
import type { ContentStore } from './store';
import * as v from './validation';

/** Who makes a request: the signed-in user (protected servers), or an open server's anonymous caller who may do everything. */
export interface ContentCaller {
    name?: string;
    userId?: string;
    /** A signed-in user (the request carries a CLI user). */
    signedIn: boolean;
    can(permission: string): boolean;
    /** The client's address, for the guest rate limit (hashed before it is stored). */
    ip?: string;
}

/** The caller of code (jobs, startup): may do everything. */
export const SYSTEM_CALLER: ContentCaller = { signedIn: false, can: () => true };

export interface ContentServiceOptions {
    store: ContentStore;
    version: string;
    /** `https://example.com/blog`: the link of an article is this + `/` + slug (feed, sitemap). */
    publicBaseUrl?: string;
    /** Title and description of the feeds. */
    feedTitle?: string;
    feedDescription?: string;
    /** `Cache-Control: public, max-age=` of the public API (default 60). */
    cacheSeconds?: number;
    audit?: (entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }) => Promise<void>;
    /** Called after every change to content (an audited action): the plugin publishes `content:changed` from it. */
    changed?: (event: string, properties?: Record<string, unknown>) => void | Promise<void>;
    notifications?: () => IQdNotifications | undefined;
    fetcher?: FeedFetcher;
    importTimeoutMs?: number;
    /** Fetch feeds from loopback, private and other special addresses too (default false). */
    allowPrivateFeedHosts?: boolean;
    /** Largest feed in bytes (default 8 MB). */
    maxFeedBytes?: number;
    /** Runs for every new imported item before it is saved (see `ContentImportContext`). */
    onImport?: ContentImportHook;
    /** Resolves the authors' pictures when comments are listed (see `ContentAuthorAvatarsHook`). */
    authorAvatars?: ContentAuthorAvatarsHook;
    now?: () => Date;
    logger?: { warn(message: string, ...args: unknown[]): void };
}

/** What the tests and the terminal read of an article lookup. */
export interface ArticleLookup {
    article: ArticleRecord;
    oldSlugs: string[];
    redirectedFrom?: string;
}

const SORTS: readonly ArticleSort[] = ['publishedAt', '-publishedAt', 'updatedAt', '-updatedAt', 'title'];
const BULK_ARTICLE_ACTIONS = ['publish', 'hide', 'archive', 'draft', 'delete'] as const;
const BULK_COMMENT_ACTIONS: Record<string, CommentStatus> = { approve: 'approved', spam: 'spam', delete: 'deleted', pending: 'pending' };
const COMMENT_AUDIT: Record<string, string> = { approved: 'content.comment.approve', spam: 'content.comment.spam', deleted: 'content.comment.delete', pending: 'content.comment.pending' };

/** The caller's name as the `CreatedBy` / `UpdatedBy` columns keep it. */
const actorName = (caller: ContentCaller): string | null => (caller.name ? caller.name.slice(0, MAX_ACTOR_LENGTH) : null);
const MAX_BULK = 500;
/** FROZEN (never rename): the prefix of the hash that identifies a commenter's address in stored comments; a changed byte makes every stored hash unmatched. Allowed by scripts/check-names.allow. */
const CONTENT_IP_HASH_PREFIX = 'qcli-content:';
const LINK_PATTERN = /(?:https?:\/\/|www\.)/gi;

const NOTIFY_KEY = (commentId: string) => `content.comment.pending:${commentId}`;

export class ContentService {
    readonly store: ContentStore;
    readonly importer: ContentImporter;
    private readonly now: () => Date;

    constructor(readonly options: ContentServiceOptions) {
        this.store = options.store;
        this.now = options.now ?? (() => new Date());
        this.importer = new ContentImporter({
            store: options.store,
            version: options.version,
            fetcher: options.fetcher,
            timeoutMs: options.importTimeoutMs,
            allowPrivateFeedHosts: options.allowPrivateFeedHosts,
            maxFeedBytes: options.maxFeedBytes,
            commentsMode: async () => (await this.settings()).defaultCommentsMode,
            keepRevisions: MAX_REVISIONS,
            onImport: options.onImport,
            logger: options.logger,
            now: this.now,
        });
    }

    private iso(): string {
        return this.now().toISOString();
    }

    // ---------------------------------------------------------------- audit

    private async audit(event: string, caller: ContentCaller, target: string, details: string, properties?: Record<string, unknown>): Promise<void> {
        try {
            await this.options.changed?.(event, properties);
        } catch (err) {
            this.options.logger?.warn(`content: change hook failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!this.options.audit) return;
        try {
            const username = caller.name ?? 'system';
            await this.options.audit({ event, username, actor: username, target, details, ...(properties ? { properties } : {}) });
        } catch (err) {
            this.options.logger?.warn(`content: audit failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private require(caller: ContentCaller, permission: string): void {
        if (!caller.can(permission)) throw new ContentError(`forbidden: missing permission ${permission}`, 403);
    }

    // ------------------------------------------------------------- settings

    async settings(): Promise<ContentSettings> {
        const stored = await this.store.getSettings();
        const merged: ContentSettings = { ...DEFAULT_SETTINGS, wordFilter: [] };
        for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof ContentSettings>) {
            if (stored[key] !== undefined && typeof stored[key] === typeof DEFAULT_SETTINGS[key]) (merged as unknown as Record<string, unknown>)[key] = stored[key];
        }
        if (Array.isArray(stored.wordFilter)) merged.wordFilter = stored.wordFilter.filter((w): w is string => typeof w === 'string');
        return merged;
    }

    async updateSettings(body: unknown, caller: ContentCaller): Promise<ContentSettings> {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        this.require(caller, ContentPermissions.Admin);
        const current = await this.settings();
        const next: ContentSettings = { ...current };
        const b = v.boolean(body, 'allowGuests');
        if (b !== undefined) next.allowGuests = b;
        const a = v.boolean(body, 'autoApproveUsers');
        if (a !== undefined) next.autoApproveUsers = a;
        const words = v.stringList(body, 'wordFilter', { maxItems: 1000, maxLength: 100 });
        if (words !== undefined) next.wordFilter = words;
        next.maxLinks = v.integer(body, 'maxLinks', 0, 100) ?? next.maxLinks;
        next.guestRateLimitPerHour = v.integer(body, 'guestRateLimitPerHour', 1, 10_000) ?? next.guestRateLimitPerHour;
        next.editWindowMinutes = v.integer(body, 'editWindowMinutes', 0, 10_080) ?? next.editWindowMinutes;
        next.reportThreshold = v.integer(body, 'reportThreshold', 1, 1000) ?? next.reportThreshold;
        next.defaultCommentsMode = v.oneOf(body, 'defaultCommentsMode', COMMENTS_MODES) ?? next.defaultCommentsMode;
        await this.store.setSettings({ ...next });
        await this.audit('content.settings.update', caller, 'content:settings', 'Content settings changed', { before: current, after: next });
        return next;
    }

    // ------------------------------------------------------------- articles

    /** Parses `status`, `kind`, ... of a list request into a query (400 for a bad value). */
    parseArticleQuery(query: Record<string, unknown>, options: { pub: boolean; maxSize?: number }): ArticleQuery & { page: number; size: number } {
        const str = (name: string): string | undefined => {
            const raw = query[name];
            if (raw === undefined || raw === '') return undefined;
            if (typeof raw !== 'string') throw new ContentError(`${name} must be a single value`, 400, name);
            return raw;
        };
        const status = str('status');
        if (status !== undefined && !(ARTICLE_STATUSES as readonly string[]).includes(status)) throw new ContentError(`status must be one of: ${ARTICLE_STATUSES.join(', ')}`, 400, 'status');
        const kind = str('kind');
        if (kind !== undefined && !(ARTICLE_KINDS as readonly string[]).includes(kind)) throw new ContentError(`kind must be one of: ${ARTICLE_KINDS.join(', ')}`, 400, 'kind');
        const sort = str('sort');
        if (sort !== undefined && !(SORTS as readonly string[]).includes(sort)) throw new ContentError(`sort must be one of: ${SORTS.join(', ')}`, 400, 'sort');
        const taxonomy: Record<string, string[]> = {};
        // `taxonomy.currency=MDL,EUR`: several values of one key, OR between them
        const addTaxonomy = (key: string, value: unknown) => {
            if (typeof value !== 'string' || !value) return;
            const values = value.split(',').map((x) => x.trim()).filter(Boolean);
            if (values.length) taxonomy[key.toLowerCase()] = values;
        };
        for (const [key, value] of Object.entries(query)) {
            const m = /^taxonomy[.[]([^\]]+)\]?$/.exec(key);
            if (m) addTaxonomy(m[1], value);
        }
        if (isObjectLike(query.taxonomy)) {
            for (const [key, value] of Object.entries(query.taxonomy)) addTaxonomy(key, value);
        }
        const match = str('match');
        if (match !== undefined && match !== 'any' && match !== 'all') throw new ContentError('match must be one of: any, all', 400, 'match');
        const language = str('language');
        const languageFallback = str('languageFallback');
        const from = str('from');
        const to = str('to');
        const fromIso = from === undefined ? undefined : parseDate(from);
        const toIso = to === undefined ? undefined : parseDate(to);
        if (from !== undefined && !fromIso) throw new ContentError('from must be an ISO 8601 date', 400, 'from');
        if (to !== undefined && !toIso) throw new ContentError('to must be an ISO 8601 date', 400, 'to');
        const { page, size, skip } = v.pageParams(query, options.maxSize ?? 100);
        return {
            status: options.pub ? undefined : (status as ArticleStatus | undefined),
            kind: kind as ArticleKind | undefined,
            language,
            languageFallback: language ? languageFallback : undefined,
            match: match as 'any' | 'all' | undefined,
            category: str('category'),
            tag: str('tag'),
            sourceId: options.pub ? undefined : str('source'),
            q: str('q'),
            taxonomy: Object.keys(taxonomy).length ? taxonomy : undefined,
            from: fromIso ?? undefined,
            to: toIso ?? undefined,
            publicAt: options.pub ? this.iso() : undefined,
            // The Console's list shows what changed last; the public one what was published last
            sort: (sort ?? (options.pub ? '-publishedAt' : '-updatedAt')) as ArticleSort,
            skip,
            take: size,
            page,
            size,
        };
    }

    async listArticles(query: ArticleQuery) {
        const { languageFallback, ...rest } = query;
        if (!languageFallback || !query.language) return this.store.listArticles(rest);
        return this.store.listArticles({ ...rest, sourceLanguage: await this.sourceLanguage(query.language, languageFallback) });
    }

    /**
     * The sources an article list uses for `language` with a fallback: sources are grouped by `group` (a source without one is
     * its own group); in each group the sources of the language, else those of the fallback, else the group's first source by id.
     */
    private async sourceLanguage(language: string, fallback: string): Promise<NonNullable<ArticleQuery['sourceLanguage']>> {
        const sources = (await this.store.listSources()).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const groups = new Map<string, SourceRecord[]>();
        for (const s of sources) {
            const key = s.group ? `g:${s.group}` : `s:${s.id}`;
            groups.set(key, [...(groups.get(key) ?? []), s]);
        }
        // A source without a language never matches the language or the fallback (it can only be a group's first source)
        const same = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();
        const allowed: string[] = [];
        for (const members of groups.values()) {
            const pick = members.filter((m) => same(m.language, language));
            const chosen = pick.length ? pick : members.filter((m) => same(m.language, fallback));
            allowed.push(...(chosen.length ? chosen : [members[0]]).map((m) => m.id));
        }
        return { language, allowedSourceIds: allowed, knownSourceIds: sources.map((s) => s.id) };
    }

    /** `{ id, name, shortName, color, website }` per source id, for the articles' `source` block. */
    private async sourceInfos(articles: ArticleRecord[]): Promise<Map<string, ArticleSourceInfo>> {
        const out = new Map<string, ArticleSourceInfo>();
        if (!articles.some((a) => a.sourceId)) return out;
        for (const s of await this.store.listSources()) out.set(s.id, { id: s.id, name: s.name, shortName: s.shortName, color: s.color, website: s.website });
        return out;
    }

    /** The article summaries as the admin API returns them (with `source`). */
    async summaries(items: ArticleRecord[]) {
        const infos = await this.sourceInfos(items);
        return items.map((a) => ({ ...toSummary(a), source: (a.sourceId && infos.get(a.sourceId)) || null }));
    }

    /** The article summaries as the public API returns them. */
    async publicSummaries(items: ArticleRecord[]) {
        const infos = await this.sourceInfos(items);
        return items.map((a) => ({ ...this.publicSummary(a), source: (a.sourceId && infos.get(a.sourceId)) || null }));
    }

    /** An article by id, slug, or old slug (then `redirectedFrom`). */
    async lookupArticle(idOrSlug: string): Promise<ArticleLookup | undefined> {
        const byId = await this.store.getArticle(idOrSlug);
        const article = byId ?? (await this.store.getArticleBySlug(idOrSlug));
        if (article) return { article, oldSlugs: await this.store.oldSlugs(article.id) };
        const ownerId = await this.store.resolveOldSlug(idOrSlug);
        const owner = ownerId ? await this.store.getArticle(ownerId) : undefined;
        if (owner) return { article: owner, oldSlugs: await this.store.oldSlugs(owner.id), redirectedFrom: idOrSlug };
        return undefined;
    }

    async getArticleJson(idOrSlug: string) {
        const found = await this.lookupArticle(idOrSlug);
        if (!found) throw new ContentError('article not found', 404);
        const infos = await this.sourceInfos([found.article]);
        return { ...toArticle(found.article, found.oldSlugs, found.redirectedFrom), source: (found.article.sourceId && infos.get(found.article.sourceId)) || null };
    }

    private async requireArticle(id: string): Promise<ArticleRecord> {
        const article = await this.store.getArticle(id);
        if (!article) throw new ContentError('article not found', 404);
        return article;
    }

    private async normalizeRefs(body: v.Json): Promise<{ categories?: string[] }> {
        const ids = v.stringList(body, 'categories', { maxItems: 100, maxLength: 64 });
        if (ids === undefined) return {};
        const known = await this.store.listCategories();
        const resolved: string[] = [];
        for (const ref of ids) {
            const c = known.find((k) => k.id === ref) ?? known.find((k) => k.slug === ref);
            if (!c) throw new ContentError(`unknown category: ${ref}`, 400, 'categories');
            if (!resolved.includes(c.id)) resolved.push(c.id);
        }
        return { categories: resolved };
    }

    /** Applies the input's fields to `base`, validating them; slug and status rules are the caller's. */
    private async applyInput(base: ArticleSnapshot, body: v.Json): Promise<{ next: ArticleSnapshot; slugGiven?: string }> {
        const next: ArticleSnapshot = { ...base, authors: [...base.authors], categories: [...base.categories], tags: [...base.tags], terms: { ...base.terms } };
        const kind = v.oneOf(body, 'kind', ARTICLE_KINDS);
        if (kind) next.kind = kind;
        const title = v.text(body, 'title', 500);
        if (title !== undefined) {
            if (title === null) throw new ContentError('title is required', 400, 'title');
            next.title = title;
        }
        const set = <K extends 'excerpt' | 'body' | 'metaTitle' | 'metaDescription'>(field: K, max: number, keep = false) => {
            const value = v.text(body, field, max, { keepWhitespace: keep });
            if (value !== undefined) next[field] = value as ArticleSnapshot[K];
        };
        set('excerpt', 2000);
        set('body', 1_000_000, true);
        set('metaTitle', 300);
        set('metaDescription', 1000);
        const url = (field: 'sourceUrl' | 'coverUrl' | 'canonicalUrl' | 'ogImageUrl') => {
            const value = v.httpUrl(v.text(body, field, 700), field);
            if (value !== undefined) next[field] = value;
        };
        url('sourceUrl');
        url('coverUrl');
        url('canonicalUrl');
        url('ogImageUrl');
        const lang = v.language(v.text(body, 'language', 35));
        if (lang) next.language = lang;
        const authors = v.stringList(body, 'authors', { maxItems: 50, maxLength: 200 });
        if (authors !== undefined) next.authors = authors;
        const mode = v.oneOf(body, 'commentsMode', COMMENTS_MODES);
        if (mode) next.commentsMode = mode;
        const tags = v.stringList(body, 'tags', { maxItems: 50, maxLength: 64, lower: true });
        if (tags !== undefined) next.tags = tags;
        const t = v.terms(body, 'terms');
        if (t !== undefined) next.terms = t;
        const refs = await this.normalizeRefs(body);
        if (refs.categories) next.categories = refs.categories;
        const status = v.oneOf(body, 'status', ARTICLE_STATUSES);
        if (status) next.status = status;
        if (body.publishAt !== undefined) {
            if (body.publishAt === null || body.publishAt === '') next.publishAt = null;
            else {
                const at = parseDate(body.publishAt);
                if (!at) throw new ContentError('publishAt must be an ISO 8601 date', 400, 'publishAt');
                next.publishAt = at;
            }
        }
        const slugGiven = v.text(body, 'slug', 200);
        if (slugGiven !== undefined && slugGiven !== null && !SLUG_PATTERN.test(slugGiven)) {
            throw new ContentError('slug must be 1-200 characters of a-z, 0-9 and -', 400, 'slug');
        }
        // One order, whatever the store: what the SQL store returns
        next.tags.sort();
        next.categories.sort();
        for (const key of Object.keys(next.terms)) next.terms[key] = [...next.terms[key]].sort();
        // Rules between fields
        if (next.kind === 'link') {
            if (!next.sourceUrl) throw new ContentError('a link needs a sourceUrl', 400, 'sourceUrl');
            next.body = null;
        } else {
            next.sourceUrl = null;
        }
        if (next.status === 'scheduled' && !next.publishAt) throw new ContentError('a scheduled article needs publishAt', 400, 'publishAt');
        return { next, slugGiven: slugGiven ?? undefined };
    }

    private blankSnapshot(commentsMode: CommentsMode): ArticleSnapshot {
        return {
            kind: 'article', slug: '', title: '', excerpt: null, body: null, sourceUrl: null, coverUrl: null, language: 'en', authors: [],
            status: 'draft', publishAt: null, metaTitle: null, metaDescription: null, canonicalUrl: null, ogImageUrl: null, commentsMode,
            categories: [], tags: [], terms: {},
        };
    }

    private checkPublish(caller: ContentCaller, from: ArticleStatus | undefined, to: ArticleStatus): void {
        if ((to === 'published' || to === 'scheduled') && to !== from) this.require(caller, ContentPermissions.Publish);
    }

    async createArticle(body: unknown, caller: ContentCaller) {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        const settings = await this.settings();
        const { next, slugGiven } = await this.applyInput(this.blankSnapshot(settings.defaultCommentsMode), body);
        if (!next.title) throw new ContentError('title is required', 400, 'title');
        this.checkPublish(caller, undefined, next.status);
        if (next.sourceUrl) {
            next.sourceUrl = canonicalSourceUrl(next.sourceUrl);
            if (await this.store.findBySourceUrls(sourceUrlVariants(next.sourceUrl))) throw new ContentError('an article with this sourceUrl exists', 409, 'sourceUrl');
        }
        let slug: string;
        if (slugGiven) {
            if (await this.store.slugTaken(slugGiven)) throw new ContentError('slug is taken', 409, 'slug');
            slug = slugGiven;
        } else {
            slug = await uniqueSlug(slugify(next.title) || 'article', (s) => this.store.slugTaken(s));
        }
        const now = this.iso();
        const article: ArticleRecord = {
            ...next,
            slug,
            id: newId(this.now().getTime()),
            sourceId: null,
            publishedAt: next.status === 'published' ? now : null,
            createdAt: now,
            updatedAt: now,
            createdBy: actorName(caller),
            updatedBy: actorName(caller),
            commentCount: 0,
            revision: 1,
        };
        await this.store.saveArticle(article, {
            create: true,
            keepRevisions: MAX_REVISIONS,
            revision: { articleId: article.id, revision: 1, snapshot: snapshotOf(article), createdAt: now, createdBy: actorName(caller) },
        });
        await this.audit(article.status === 'published' ? 'content.article.publish' : 'content.article.create', caller, `content:article/${article.id}`, `Article created: ${article.title}`, { id: article.id, slug, status: article.status });
        return toArticle(article, []);
    }

    async updateArticle(id: string, body: unknown, caller: ContentCaller) {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        const current = await this.requireArticle(id);
        const expected = body.revision;
        if (expected !== undefined && expected !== null) {
            if (typeof expected !== 'number' || !Number.isInteger(expected)) throw new ContentError('revision must be a whole number', 400, 'revision');
            if (expected !== current.revision) throw new ContentError('the article changed since it was read (stale revision)', 409, 'revision');
        }
        return this.saveChanges(current, body, caller);
    }

    private async saveChanges(current: ArticleRecord, body: v.Json, caller: ContentCaller, action?: 'restore') {
        const { next, slugGiven } = await this.applyInput(snapshotOf(current), body);
        if (!next.title) throw new ContentError('title is required', 400, 'title');
        this.checkPublish(caller, current.status, next.status);
        if (action === 'restore') this.require(caller, ContentPermissions.Publish);
        if (next.sourceUrl) next.sourceUrl = canonicalSourceUrl(next.sourceUrl);
        if (next.sourceUrl && next.sourceUrl !== current.sourceUrl) {
            const dup = await this.store.findBySourceUrls(sourceUrlVariants(next.sourceUrl));
            if (dup && dup.id !== current.id) throw new ContentError('an article with this sourceUrl exists', 409, 'sourceUrl');
        }
        let slug = current.slug;
        let oldSlug: string | undefined;
        if (slugGiven && slugGiven !== current.slug) {
            if (await this.store.slugTaken(slugGiven, current.id)) throw new ContentError('slug is taken', 409, 'slug');
            slug = slugGiven;
            oldSlug = current.slug;
        }
        const now = this.iso();
        const article: ArticleRecord = {
            ...next,
            slug,
            id: current.id,
            sourceId: current.sourceId,
            publishedAt: current.publishedAt ?? (next.status === 'published' ? now : null),
            createdAt: current.createdAt,
            updatedAt: now,
            createdBy: current.createdBy,
            updatedBy: actorName(caller),
            commentCount: current.commentCount,
            revision: current.revision + 1,
        };
        try {
            await this.store.saveArticle(article, {
                create: false,
                oldSlug,
                keepRevisions: MAX_REVISIONS,
                expectedRevision: current.revision,
                revision: { articleId: article.id, revision: article.revision, snapshot: snapshotOf(article), createdAt: now, createdBy: actorName(caller) },
            });
        } catch (err) {
            if (err instanceof ArticleConflictError) throw new ContentError(err.message, 409, 'revision');
            throw err;
        }
        const event =
            action === 'restore'
                ? 'content.article.restore'
                : article.status === 'published' && current.status !== 'published'
                  ? 'content.article.publish'
                  : article.status === 'hidden' && current.status !== 'hidden'
                    ? 'content.article.hide'
                    : 'content.article.update';
        await this.audit(event, caller, `content:article/${article.id}`, `Article ${event.split('.').pop()}: ${article.title}`, { id: article.id, slug: article.slug, status: article.status, revision: article.revision });
        return toArticle(article, await this.store.oldSlugs(article.id));
    }

    async deleteArticle(id: string, caller: ContentCaller): Promise<void> {
        this.require(caller, ContentPermissions.Admin);
        const article = await this.requireArticle(id);
        await this.resolveNotificationsOf(article.id);
        await this.store.deleteArticle(id);
        await this.audit('content.article.delete', caller, `content:article/${id}`, `Article deleted: ${article.title}`, { id, slug: article.slug });
    }

    /** `publish`, `hide`, `archive`, `draft` or `delete` on many articles; returns how many changed. */
    async bulkArticles(body: unknown, caller: ContentCaller): Promise<{ updated: number }> {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        const ids = bulkIds(body);
        const action = v.oneOf(body, 'action', BULK_ARTICLE_ACTIONS);
        if (!action) throw new ContentError(`action must be one of: ${BULK_ARTICLE_ACTIONS.join(', ')}`, 400, 'action');
        if (action === 'delete') this.require(caller, ContentPermissions.Admin);
        if (action === 'publish') this.require(caller, ContentPermissions.Publish);
        let updated = 0;
        for (const id of ids) {
            const current = await this.store.getArticle(id);
            if (!current) continue;
            if (action === 'delete') {
                await this.deleteArticle(id, caller);
                updated++;
                continue;
            }
            const status: ArticleStatus = action === 'publish' ? 'published' : action === 'hide' ? 'hidden' : action === 'archive' ? 'archived' : 'draft';
            if (current.status === status) continue;
            await this.saveChanges(current, { status, ...(status === 'published' ? { publishAt: null } : {}) }, caller);
            updated++;
        }
        return { updated };
    }

    // ------------------------------------------------------------ revisions

    async listRevisions(articleId: string, query: Record<string, unknown> = {}) {
        const { skip, size } = v.pageParams(query);
        await this.requireArticle(articleId);
        const all = await this.store.listRevisions(articleId);
        return { items: all.slice(skip, skip + size), total: all.length };
    }

    async getRevision(articleId: string, revision: number) {
        await this.requireArticle(articleId);
        const r = await this.store.getRevision(articleId, revision);
        if (!r) throw new ContentError('revision not found', 404);
        return { revision: r.revision, createdAt: r.createdAt, createdBy: r.createdBy, snapshot: r.snapshot };
    }

    /** Restores a revision: an update with its snapshot, so it is a new revision itself. */
    async restoreRevision(articleId: string, revision: number, caller: ContentCaller) {
        const current = await this.requireArticle(articleId);
        const r = await this.store.getRevision(articleId, revision);
        if (!r) throw new ContentError('revision not found', 404);
        const snap = r.snapshot;
        // A deleted category no longer exists: the rest of the snapshot is restored
        const known = new Set((await this.store.listCategories()).map((c) => c.id));
        // The content comes back; the article keeps its current status and schedule (a restore never publishes or unpublishes)
        const { status: _status, publishAt: _publishAt, ...content } = snap;
        void [_status, _publishAt];
        const body: v.Json = { ...content, categories: snap.categories.filter((c) => known.has(c)) };
        // The slug may have been taken since: keep the current one then
        if (snap.slug !== current.slug && (await this.store.slugTaken(snap.slug, current.id))) body.slug = current.slug;
        return this.saveChanges(current, body, caller, 'restore');
    }

    // ------------------------------------------------------------ scheduling

    /** Moves the due scheduled articles to published (`PublishedAt = PublishAt`); returns how many. */
    async publishDue(): Promise<number> {
        const ids = await this.store.dueScheduled(this.iso());
        let published = 0;
        for (const id of ids) {
            const article = await this.store.getArticle(id);
            if (!article || article.status !== 'scheduled' || !article.publishAt) continue;
            const now = this.iso();
            const next: ArticleRecord = { ...article, status: 'published', publishedAt: article.publishAt, updatedAt: now, updatedBy: 'system:scheduler', revision: article.revision + 1 };
            try {
                await this.store.saveArticle(next, {
                    create: false,
                    keepRevisions: MAX_REVISIONS,
                    expectedRevision: article.revision,
                    revision: { articleId: id, revision: next.revision, snapshot: snapshotOf(next), createdAt: now, createdBy: 'system:scheduler' },
                });
            } catch (err) {
                // Changed meanwhile (edited, or published by another server): the next run looks again
                if (err instanceof ArticleConflictError) continue;
                throw err;
            }
            await this.audit('content.article.publish', SYSTEM_CALLER, `content:article/${id}`, `Scheduled article published: ${article.title}`, { id, slug: article.slug, scheduled: true });
            published++;
        }
        return published;
    }

    // ----------------------------------------------------------- categories

    /** Categories by position, then name, one page at a time. */
    async listCategories(query: Record<string, unknown> = {}) {
        const { skip, size } = v.pageParams(query);
        const [all, counts] = await Promise.all([this.store.listCategories(), this.store.categoryCounts()]);
        return { items: all.slice(skip, skip + size).map((c) => ({ ...c, articleCount: counts[c.id] ?? 0 })), total: all.length };
    }

    private async categoryJson(c: CategoryRecord) {
        return { ...c, articleCount: (await this.store.categoryCounts())[c.id] ?? 0 };
    }

    async createCategory(body: unknown, caller: ContentCaller = SYSTEM_CALLER) {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        const name = v.text(body, 'name', 200, { required: true }) as string;
        const given = v.text(body, 'slug', 200);
        if (given && !SLUG_PATTERN.test(given)) throw new ContentError('slug must be 1-200 characters of a-z, 0-9 and -', 400, 'slug');
        const all = await this.store.listCategories();
        const slugs = new Set(all.map((c) => c.slug));
        if (given && slugs.has(given)) throw new ContentError('slug is taken', 409, 'slug');
        const slug = given ?? (await uniqueSlug(slugify(name) || 'category', async (s) => slugs.has(s)));
        const parentId = await this.parentOf(body, all, undefined);
        const position = v.integer(body, 'position', 0, 1_000_000) ?? all.length;
        const category: CategoryRecord = { id: newId(this.now().getTime()), parentId, slug, name, position };
        await this.store.saveCategory(category);
        await this.audit('content.category.create', caller, `content:category/${category.id}`, `Category created: ${category.name}`, { id: category.id, slug: category.slug });
        return this.categoryJson(category);
    }

    private async parentOf(body: v.Json, all: CategoryRecord[], selfId: string | undefined): Promise<string | null> {
        if (body.parentId === undefined) return selfId ? (all.find((c) => c.id === selfId)?.parentId ?? null) : null;
        if (body.parentId === null || body.parentId === '') return null;
        if (typeof body.parentId !== 'string') throw new ContentError('parentId must be a string', 400, 'parentId');
        const parent = all.find((c) => c.id === body.parentId);
        if (!parent) throw new ContentError('unknown parent category', 400, 'parentId');
        // No cycles: the parent may not be the category or one of its descendants
        for (let c: CategoryRecord | undefined = parent; c && selfId; c = all.find((x) => x.id === c!.parentId)) {
            if (c.id === selfId) throw new ContentError('a category cannot be its own ancestor', 400, 'parentId');
        }
        return parent.id;
    }

    async updateCategory(id: string, body: unknown, caller: ContentCaller = SYSTEM_CALLER) {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        const all = await this.store.listCategories();
        const current = all.find((c) => c.id === id);
        if (!current) throw new ContentError('category not found', 404);
        const name = v.text(body, 'name', 200);
        const slug = v.text(body, 'slug', 200);
        if (slug && !SLUG_PATTERN.test(slug)) throw new ContentError('slug must be 1-200 characters of a-z, 0-9 and -', 400, 'slug');
        if (slug && all.some((c) => c.slug === slug && c.id !== id)) throw new ContentError('slug is taken', 409, 'slug');
        if (name === null) throw new ContentError('name is required', 400, 'name');
        const updated: CategoryRecord = {
            ...current,
            name: name ?? current.name,
            slug: slug ?? current.slug,
            parentId: await this.parentOf(body, all, id),
            position: v.integer(body, 'position', 0, 1_000_000) ?? current.position,
        };
        await this.store.saveCategory(updated);
        await this.audit('content.category.update', caller, `content:category/${id}`, `Category updated: ${updated.name}`, { id, slug: updated.slug });
        return this.categoryJson(updated);
    }

    async deleteCategory(id: string, caller: ContentCaller = SYSTEM_CALLER): Promise<void> {
        const category = await this.store.getCategory(id);
        if (!category) throw new ContentError('category not found', 404);
        await this.store.deleteCategory(id);
        await this.audit('content.category.delete', caller, `content:category/${id}`, `Category deleted: ${category.name}`, { id, slug: category.slug });
    }

    /** The taxonomies by key, a page at a time; each carries its value count and the first page of its values (`taxonomyValues` pages the rest). */
    async taxonomies(query: Record<string, unknown> = {}) {
        const { skip, size } = v.pageParams(query);
        const all = suggest(await this.store.taxonomies(), query.q, (t) => t.key);
        return { items: all.slice(skip, skip + size).map((t) => ({ key: t.key, valueCount: t.values.length, values: t.values.slice(0, 100) })), total: all.length };
    }

    /** The values of one taxonomy (most used first is not promised: alphabetical), a page at a time. */
    async taxonomyValues(key: string, query: Record<string, unknown> = {}) {
        const { skip, size } = v.pageParams(query);
        const found = (await this.store.taxonomies()).find((t) => t.key === key.toLowerCase());
        if (!found) throw new ContentError('taxonomy not found', 404);
        const values = suggest(found.values, query.q, (x) => String((x as { value?: unknown }).value ?? x));
        return { key: found.key, items: values.slice(skip, skip + size), total: values.length };
    }

    // -------------------------------------------------------------- sources

    private sourceJson(s: SourceRecord) {
        return { ...s };
    }

    async listSources(query: Record<string, unknown> = {}) {
        const { skip, size } = v.pageParams(query);
        const all = await this.store.listSources();
        return { items: all.slice(skip, skip + size).map((s) => this.sourceJson(s)), total: all.length };
    }

    async getSource(id: string) {
        const s = await this.store.getSource(id);
        if (!s) throw new ContentError('source not found', 404);
        return this.sourceJson(s);
    }

    private parseSource(body: v.Json, base: SourceRecord): SourceRecord {
        const next = { ...base };
        const name = v.text(body, 'name', 200);
        if (name === null) throw new ContentError('name is required', 400, 'name');
        if (name !== undefined) next.name = name;
        const feedUrl = v.httpUrl(v.text(body, 'feedUrl', 2000), 'feedUrl');
        if (feedUrl === null) throw new ContentError('feedUrl is required', 400, 'feedUrl');
        if (feedUrl !== undefined) next.feedUrl = feedUrl;
        next.enabled = v.boolean(body, 'enabled') ?? next.enabled;
        next.requireApproval = v.boolean(body, 'requireApproval') ?? next.requireApproval;
        next.allowImages = v.boolean(body, 'allowImages') ?? next.allowImages;
        next.summaryLength = v.integer(body, 'summaryLength', 20, 2000) ?? next.summaryLength;
        next.intervalMinutes = v.integer(body, 'intervalMinutes', 1, 10_080) ?? next.intervalMinutes;
        if (body.language !== undefined) next.language = body.language === null ? null : (v.language(v.text(body, 'language', 35)) ?? null);
        const t = v.terms(body, 'terms');
        if (t !== undefined) next.terms = t;
        const cats = v.stringList(body, 'categories', { maxItems: 100, maxLength: 64 });
        if (cats !== undefined) next.categories = cats;
        Object.assign(next, this.parseImportOptions(body));
        if (!next.name) throw new ContentError('name is required', 400, 'name');
        if (!next.feedUrl) throw new ContentError('feedUrl is required', 400, 'feedUrl');
        return next;
    }

    /** The six optional import and display fields of a source (only those present in `body`), validated. */
    parseImportOptions(body: v.Json): Partial<SourceRecord> {
        const out: Partial<SourceRecord> = {};
        const patterns = v.stringList(body, 'excludeUrlPatterns', { maxItems: 20, maxLength: 200 });
        if (patterns !== undefined) out.excludeUrlPatterns = patterns;
        const age = v.nullableInteger(body, 'maxAgeDays', 1, 3650);
        if (age !== undefined) out.maxAgeDays = age;
        if (body.shortName !== undefined) out.shortName = v.text(body, 'shortName', 32) ?? null;
        if (body.color !== undefined) {
            const color = v.text(body, 'color', 7) ?? null;
            if (color !== null && !/^#[0-9a-fA-F]{6}$/.test(color)) throw new ContentError('color must be #rrggbb', 400, 'color');
            out.color = color;
        }
        if (body.website !== undefined) out.website = v.httpUrl(v.text(body, 'website', 300), 'website') ?? null;
        if (body.group !== undefined) {
            const group = v.text(body, 'group', 64) ?? null;
            if (group !== null && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(group)) throw new ContentError('group must be 1-64 characters of letters, digits, _, . and -', 400, 'group');
            out.group = group;
        }
        return out;
    }

    blankSource(id: string): SourceRecord {
        return { id, name: '', feedUrl: '', enabled: true, requireApproval: true, summaryLength: 300, allowImages: false, language: null, terms: {}, categories: [], intervalMinutes: 60, excludeUrlPatterns: [], maxAgeDays: null, shortName: null, color: null, website: null, group: null, lastFetchedAt: null, lastError: null };
    }

    async createSource(body: unknown, caller: ContentCaller) {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        let id = v.text(body, 'id', 64);
        if (id !== undefined && id !== null) {
            if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) throw new ContentError('id must be 1-64 characters of letters, digits, _, . and -', 400, 'id');
            if (await this.store.getSource(id)) throw new ContentError('a source with this id exists', 409, 'id');
        } else {
            id = newId(this.now().getTime());
        }
        const source = this.parseSource(body, this.blankSource(id));
        await this.store.saveSource(source, { create: true });
        await this.audit('content.source.create', caller, `content:source/${id}`, `Source created: ${source.name}`, { id, feedUrl: source.feedUrl });
        this.sourceChanged?.(source);
        return this.sourceJson(source);
    }

    async updateSource(id: string, body: unknown, caller: ContentCaller) {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        const current = await this.store.getSource(id);
        if (!current) throw new ContentError('source not found', 404);
        const source = this.parseSource(body, current);
        await this.store.saveSource(source);
        await this.audit('content.source.update', caller, `content:source/${id}`, `Source updated: ${source.name}`, { id });
        this.sourceChanged?.(source);
        return this.sourceJson(source);
    }

    async deleteSource(id: string, caller: ContentCaller): Promise<void> {
        this.require(caller, ContentPermissions.Admin);
        const current = await this.store.getSource(id);
        if (!current) throw new ContentError('source not found', 404);
        await this.store.deleteSource(id);
        await this.audit('content.source.delete', caller, `content:source/${id}`, `Source deleted: ${current.name}`, { id });
        this.sourceRemoved?.(id);
    }

    /** Called when a source is created or changed (the plugin keeps its job in step). */
    sourceChanged?: (source: SourceRecord) => void;
    /** Called when a source is deleted (the plugin removes its job). */
    sourceRemoved?: (id: string) => void;

    /** Fetches a source now (also when it is disabled); the source's `LastFetchedAt` and `LastError` are updated. */
    async fetchSource(id: string, caller: ContentCaller = SYSTEM_CALLER): Promise<ImportResult> {
        const source = await this.store.getSource(id);
        if (!source) throw new ContentError('source not found', 404);
        const result = await this.importer.run(source);
        await this.audit('content.source.fetch', caller, `content:source/${id}`, `Source fetched: ${source.name}`, { id, ...result });
        return result;
    }

    /** The scheduled import of a source: nothing when it is gone or disabled. */
    async runScheduledImport(id: string): Promise<ImportResult> {
        const source = await this.store.getSource(id);
        if (!source || !source.enabled) return { fetched: 0, added: 0, skipped: 0 };
        return this.importer.run(source);
    }

    /** Sources given in code: created, or updated in the fields the code sets (the run state is kept). */
    async upsertCodeSources(sources: Array<Partial<SourceRecord> & { id: string }>): Promise<void> {
        for (const given of sources) {
            const existing = await this.store.getSource(given.id);
            const defined: Record<string, unknown> = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
            // The same normal form as a source saved from the Console
            if (given.terms !== undefined) defined.terms = v.terms({ terms: given.terms }, 'terms');
            Object.assign(defined, this.parseImportOptions(given as v.Json));
            const merged: SourceRecord = { ...(existing ?? this.blankSource(given.id)), ...defined, lastFetchedAt: existing?.lastFetchedAt ?? null, lastError: existing?.lastError ?? null } as SourceRecord;
            if (!merged.name) merged.name = merged.id;
            if (!merged.feedUrl || !isHttpUrl(merged.feedUrl)) throw new Error(`content source ${merged.id}: feedUrl must be an http or https URL`);
            await this.store.saveSource(merged);
        }
    }

    // ---------------------------------------------------------------- stats

    async stats() {
        const [counts, pendingComments, sources] = await Promise.all([this.store.articleCountsByStatus(), this.store.pendingCommentCount(), this.store.listSources()]);
        const articles: Record<string, number> = {};
        for (const s of ARTICLE_STATUSES) articles[s] = counts[s] ?? 0;
        const last = sources.map((s) => s.lastFetchedAt).filter((d): d is string => !!d).sort().pop() ?? null;
        return { articles, pendingComments, sources: sources.length, lastImport: last };
    }

    // ------------------------------------------------------------- comments

    private hashIp(ip: string | undefined): string | null {
        return ip ? createHash('sha256').update(`${CONTENT_IP_HASH_PREFIX}${ip}`).digest('hex').slice(0, 32) : null;
    }

    /** The pictures of these comments' authors in one hook call; empty without a hook, without author ids, or when the hook throws. */
    private async avatarsOf(comments: CommentRecord[]): Promise<Map<string, string>> {
        const found = new Map<string, string>();
        const hook = this.options.authorAvatars;
        if (!hook) return found;
        const ids = [...new Set(comments.map((c) => c.authorUserId).filter((id): id is string => !!id))];
        if (!ids.length) return found;
        try {
            const answer = await hook(ids);
            const entries = answer instanceof Map ? [...answer.entries()] : Object.entries(answer ?? {});
            for (const [id, url] of entries) if (typeof url === 'string' && url.trim()) found.set(id, url.trim());
        } catch (err) {
            this.options.logger?.warn(`content: authorAvatars hook failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        return found;
    }

    private publicComment(c: CommentRecord, caller: ContentCaller, editWindowMinutes: number, avatars: Map<string, string>, shownStatus?: string) {
        const mine = !!caller.userId && c.authorUserId === caller.userId;
        const editableUntil = mine && editWindowMinutes > 0 ? new Date(new Date(c.createdAt).getTime() + editWindowMinutes * 60_000).toISOString() : null;
        return { id: c.id, parentId: c.parentId, authorName: c.authorName, authorAvatarUrl: (c.authorUserId && avatars.get(c.authorUserId)) || null, body: c.body, createdAt: c.createdAt, editedAt: c.editedAt, status: shownStatus ?? c.status, mine, editableUntil };
    }

    /** Runs a field validation and gives its error the comment-specific `code`. */
    private coded<T>(code: string, fn: () => T): T {
        try {
            return fn();
        } catch (err) {
            if (err instanceof ContentError && err.status === 400 && err.field) throw new ContentError(err.message, err.status, err.field, code);
            throw err;
        }
    }

    private async recount(articleId: string): Promise<void> {
        await this.store.refreshCommentCount(articleId);
    }

    private async notifyPending(comment: CommentRecord, article: ArticleRecord): Promise<void> {
        const notifications = this.options.notifications?.();
        if (!notifications) return;
        try {
            notifications.notify({
                key: NOTIFY_KEY(comment.id),
                kind: 'content.comment.pending',
                severity: 'info',
                title: 'Comment awaiting moderation',
                message: `${comment.authorName} on "${article.title}": ${comment.body.replace(/\s+/g, ' ').slice(0, 200)}`.slice(0, 2000),
                link: '/content',
                requiredPermission: ContentPermissions.ModerateComments,
                data: { commentId: comment.id, articleId: article.id },
            });
        } catch (err) {
            this.options.logger?.warn(`content: notification failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private resolveNotification(commentId: string): void {
        try {
            this.options.notifications?.()?.resolve(NOTIFY_KEY(commentId));
        } catch {
            // best effort
        }
    }

    private async resolveNotificationsOf(articleId: string): Promise<void> {
        for (let skip = 0; ; skip += 200) {
            const page = await this.store.listComments({ articleId, status: 'pending', skip, take: 200 });
            for (const c of page.items) this.resolveNotification(c.id);
            if (skip + 200 >= page.total) break;
        }
    }

    private violatesFilters(body: string, settings: ContentSettings): boolean {
        const lower = body.toLowerCase();
        if (settings.wordFilter.some((w) => w && lower.includes(w.toLowerCase()))) return true;
        return (body.match(LINK_PATTERN)?.length ?? 0) > settings.maxLinks;
    }

    /** The published article the public comment routes address (by slug or old slug), or 404. */
    private async publicArticleFor(slug: string): Promise<ArticleRecord> {
        const lookup = await this.lookupArticle(slug);
        const a = lookup?.article;
        if (!a || !this.isPublic(a)) throw new ContentError('article not found', 404, undefined, 'article_not_found');
        return a;
    }

    isPublic(a: ArticleRecord): boolean {
        return a.status === 'published' && a.publishedAt !== null && a.publishedAt <= this.iso();
    }

    async publicComments(slug: string, query: Record<string, unknown>, caller: ContentCaller) {
        const article = await this.publicArticleFor(slug);
        if (article.commentsMode === 'hidden') throw new ContentError('article not found', 404, undefined, 'comments_unavailable');
        const settings = await this.settings();
        const { skip, size } = v.pageParams(query);
        const own = caller.userId;
        const page = await this.store.listComments({ articleId: article.id, statuses: ['approved'], order: 'asc', skip, take: size });
        let items = page.items;
        let total = page.total;
        // A signed-in author also sees their own comments that await moderation (and they count in the total)
        if (own) {
            const mine = await this.store.listComments({ articleId: article.id, status: 'pending', order: 'asc', skip: 0, take: 200 });
            const extra = mine.items.filter((c) => c.authorUserId === own);
            total += extra.length;
            if (skip === 0) items = [...items, ...extra].sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1));
        }
        const avatars = await this.avatarsOf(items);
        return { items: items.map((c) => this.publicComment(c, caller, settings.editWindowMinutes, avatars, c.status === 'approved' ? 'approved' : c.authorUserId === own ? c.status : undefined)), total };
    }

    async postComment(slug: string, body: unknown, caller: ContentCaller) {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        const article = await this.publicArticleFor(slug);
        if (article.commentsMode === 'hidden') throw new ContentError('article not found', 404, undefined, 'comments_unavailable');
        if (article.commentsMode === 'closed') throw new ContentError('comments are closed', 403, undefined, 'comments_closed');
        const settings = await this.settings();
        const user = caller.signedIn && caller.userId ? caller : undefined;
        if (!user && !settings.allowGuests) throw new ContentError('sign in to comment', 401, undefined, 'sign_in_required');
        const text = this.coded('comment_body_invalid', () => v.text(body, 'body', 5000, { required: true, keepWhitespace: true })) as string;
        let authorName: string;
        let authorEmail: string | null = null;
        if (user) {
            authorName = (user.name ?? 'user').slice(0, 100);
        } else {
            authorName = this.coded('author_name_invalid', () => v.text(body, 'authorName', 100, { required: true })) as string;
            authorEmail = (this.coded('author_email_invalid', () => v.text(body, 'authorEmail', 320)) as string | null | undefined) ?? null;
            if (authorEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(authorEmail)) throw new ContentError('authorEmail is not a valid email address', 400, 'authorEmail', 'author_email_invalid');
        }
        let parentId: string | null = null;
        const rawParent = v.text(body, 'parentId', 64);
        if (rawParent) {
            const parent = await this.store.getComment(rawParent);
            if (!parent || parent.articleId !== article.id) throw new ContentError('parent comment not found on this article', 400, 'parentId', 'parent_invalid');
            if (parent.parentId !== null) throw new ContentError('replies go to a top-level comment', 400, 'parentId', 'parent_invalid');
            if (parent.status !== 'approved') throw new ContentError('parent comment not found on this article', 400, 'parentId', 'parent_invalid');
            parentId = parent.id;
        }
        const now = this.iso();
        const ip = this.hashIp(caller.ip);
        if (!user) {
            const since = new Date(this.now().getTime() - 3_600_000).toISOString();
            if (ip && (await this.store.countCommentsByIp(ip, since)) >= settings.guestRateLimitPerHour) throw new ContentError('too many comments: try again later', 429, undefined, 'comment_rate_limited');
        }
        const honeypot = typeof body.website === 'string' && body.website.trim() !== '';
        let status: CommentStatus;
        if (honeypot) status = 'spam';
        else if (this.violatesFilters(text, settings)) status = 'pending';
        // Trusted: a signed-in moderator, or any signed-in user when the setting says so (guests are never trusted)
        else status = user && (user.can(ContentPermissions.ModerateComments) || settings.autoApproveUsers) ? 'approved' : 'pending';
        const comment: CommentRecord = {
            id: newId(this.now().getTime()),
            articleId: article.id,
            parentId,
            authorUserId: user?.userId ?? null,
            authorName,
            authorEmail,
            body: text,
            status,
            createdAt: now,
            editedAt: null,
            ip,
            reportCount: 0,
        };
        await this.store.saveComment(comment);
        if (status === 'approved') await this.recount(article.id);
        if (status === 'pending') await this.notifyPending(comment, article);
        // A bot gets the answer of a held comment
        return this.publicComment(comment, caller, settings.editWindowMinutes, await this.avatarsOf([comment]), status === 'spam' ? 'pending' : status);
    }

    private async ownComment(id: string, caller: ContentCaller): Promise<{ comment: CommentRecord; article: ArticleRecord; settings: ContentSettings }> {
        const comment = await this.store.getComment(id);
        if (!comment || comment.status === 'deleted' || comment.status === 'spam') throw new ContentError('comment not found', 404, undefined, 'comment_not_found');
        const article = await this.store.getArticle(comment.articleId);
        if (!article) throw new ContentError('comment not found', 404, undefined, 'comment_not_found');
        // Guests have no identity to prove they are the author: only signed-in authors change a comment
        if (!caller.userId) throw new ContentError('sign in to change a comment', 401, undefined, 'sign_in_required');
        if (comment.authorUserId !== caller.userId) throw new ContentError('only the author can change a comment', 403, undefined, 'not_comment_author');
        const settings = await this.settings();
        const age = this.now().getTime() - new Date(comment.createdAt).getTime();
        if (age > settings.editWindowMinutes * 60_000) throw new ContentError('the edit window of this comment has passed', 403, undefined, 'edit_window_over');
        return { comment, article, settings };
    }

    async editComment(id: string, body: unknown, caller: ContentCaller) {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        const { comment, article, settings } = await this.ownComment(id, caller);
        const text = this.coded('comment_body_invalid', () => v.text(body, 'body', 5000, { required: true, keepWhitespace: true })) as string;
        comment.body = text;
        comment.editedAt = this.iso();
        const wasApproved = comment.status === 'approved';
        if (wasApproved && this.violatesFilters(text, settings)) comment.status = 'pending';
        await this.store.saveComment(comment);
        if (wasApproved && comment.status !== 'approved') {
            await this.recount(article.id);
            await this.notifyPending(comment, article);
        }
        return this.publicComment(comment, caller, settings.editWindowMinutes, await this.avatarsOf([comment]));
    }

    async deleteOwnComment(id: string, caller: ContentCaller): Promise<void> {
        const { comment, article } = await this.ownComment(id, caller);
        await this.store.setCommentStatus([comment.id], 'deleted');
        this.resolveNotification(comment.id);
        await this.recount(article.id);
        await this.audit('content.comment.delete', caller, `content:comment/${comment.id}`, `Comment deleted by its author: ${comment.authorName}`, { id: comment.id, articleId: comment.articleId, byAuthor: true });
    }

    async reportComment(id: string, body: unknown, caller: ContentCaller): Promise<void> {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        const comment = await this.store.getComment(id);
        if (!comment || comment.status !== 'approved') throw new ContentError('comment not found', 404, undefined, 'comment_not_found');
        const article = await this.store.getArticle(comment.articleId);
        if (!article || !this.isPublic(article) || article.commentsMode === 'hidden') throw new ContentError('comment not found', 404, undefined, 'comment_not_found');
        const settings = await this.settings();
        if (!caller.userId && !settings.allowGuests) throw new ContentError('sign in to report a comment', 401, undefined, 'sign_in_required');
        const reason = this.coded('report_reason_invalid', () => v.text(body, 'reason', 500, { required: true })) as string;
        const ip = this.hashIp(caller.ip);
        if (ip) {
            const since = new Date(this.now().getTime() - 3_600_000).toISOString();
            if ((await this.store.countReportsByIp(ip, since)) >= settings.guestRateLimitPerHour) throw new ContentError('too many reports: try again later', 429, undefined, 'report_rate_limited');
        }
        const reporterKey = caller.userId ? `u:${caller.userId}` : ip ? `ip:${ip}` : 'anonymous';
        const { added, count } = await this.store.addReport({ id: newId(this.now().getTime()), commentId: id, reason, reporterUserId: caller.userId ?? null, reporterKey, ip, createdAt: this.iso() });
        // One report per reporter: a repeat is accepted and changes nothing
        // The move to moderation is one conditional update: only if the comment is still approved (a moderator may have acted meanwhile)
        if (added && count >= settings.reportThreshold && (await this.store.setCommentStatus([id], 'pending', 'approved')).length > 0) {
            await this.recount(article.id);
            await this.notifyPending({ ...comment, status: 'pending' }, article);
            await this.audit('content.comment.reported', caller, `content:comment/${id}`, `Comment sent back to moderation after ${count} reports`, { id, articleId: article.id, reports: count });
        }
    }

    // Admin

    async listAdminComments(query: Record<string, unknown>) {
        const status = typeof query.status === 'string' && query.status ? query.status : undefined;
        if (status !== undefined && !(COMMENT_STATUSES as readonly string[]).includes(status)) throw new ContentError(`status must be one of: ${COMMENT_STATUSES.join(', ')}`, 400, 'status');
        const articleId = typeof query.articleId === 'string' && query.articleId ? query.articleId : undefined;
        const sort = typeof query.sort === 'string' && query.sort ? query.sort : 'newest';
        if (sort !== 'newest' && sort !== 'reported') throw new ContentError('sort must be one of: newest, reported', 400, 'sort');
        const { skip, size } = v.pageParams(query);
        const page = await this.store.listComments({ status: status as CommentStatus | undefined, articleId, order: 'desc', ...(sort === 'reported' ? { sort: 'reported' as const } : {}), skip, take: size });
        const reports = await this.store.listReports(page.items.map((c) => c.id));
        const titles = new Map<string, string>();
        for (const c of page.items) {
            if (!titles.has(c.articleId)) titles.set(c.articleId, (await this.store.getArticle(c.articleId))?.title ?? '');
        }
        const avatars = await this.avatarsOf(page.items);
        return {
            items: page.items.map((c) => ({
                id: c.id,
                articleId: c.articleId,
                articleTitle: titles.get(c.articleId) ?? '',
                parentId: c.parentId,
                authorUserId: c.authorUserId,
                authorName: c.authorName,
                authorAvatarUrl: (c.authorUserId && avatars.get(c.authorUserId)) || null,
                authorEmail: c.authorEmail,
                body: c.body,
                status: c.status,
                createdAt: c.createdAt,
                editedAt: c.editedAt,
                reportCount: c.reportCount,
                reports: reports.filter((r) => r.commentId === c.id).map((r) => ({ reason: r.reason, createdAt: r.createdAt })),
            })),
            total: page.total,
        };
    }

    /** `approve`, `spam`, `delete` or `pending` on many comments; returns how many changed. */
    async bulkComments(body: unknown, caller: ContentCaller): Promise<{ updated: number }> {
        if (!v.isObject(body)) throw new ContentError('the body must be a JSON object');
        const ids = bulkIds(body);
        const action = typeof body.action === 'string' ? body.action : '';
        const status = BULK_COMMENT_ACTIONS[action];
        if (!status) throw new ContentError(`action must be one of: ${Object.keys(BULK_COMMENT_ACTIONS).join(', ')}`, 400, 'action');
        return { updated: (await this.setCommentsStatus(ids, status, caller)).length };
    }

    async setCommentsStatus(ids: string[], status: CommentStatus, caller: ContentCaller): Promise<CommentRecord[]> {
        const changed = await this.store.setCommentStatus(ids, status);
        const articles = new Set(changed.map((c) => c.articleId));
        for (const articleId of articles) await this.recount(articleId);
        for (const c of changed) {
            if (status !== 'pending') this.resolveNotification(c.id);
            const event = COMMENT_AUDIT[status];
            if (event) await this.audit(event, caller, `content:comment/${c.id}`, `Comment ${status}: ${c.authorName}`, { id: c.id, articleId: c.articleId });
        }
        return changed;
    }

    // ----------------------------------------------------------- public API

    summaryJson(a: ArticleRecord) {
        return toSummary(a);
    }

    publicSummary(a: ArticleRecord) {
        const { status: _s, publishAt: _p, sourceId: _i, updatedAt: _u, ...rest } = toSummary(a);
        void [_s, _p, _i, _u];
        return { ...rest, authors: a.authors };
    }

    async publicArticleJson(a: ArticleRecord) {
        return {
            ...(await this.publicSummaries([a]))[0],
            body: a.body,
            metaTitle: a.metaTitle,
            metaDescription: a.metaDescription,
            canonicalUrl: a.canonicalUrl,
            ogImageUrl: a.ogImageUrl,
            commentsMode: a.commentsMode,
        };
    }

    async publicArticleBySlug(slug: string): Promise<{ article: ArticleRecord } | { redirect: string }> {
        const found = await this.store.getArticleBySlug(slug);
        if (found) {
            if (!this.isPublic(found)) throw new ContentError('article not found', 404);
            return { article: found };
        }
        const ownerId = await this.store.resolveOldSlug(slug);
        const owner = ownerId ? await this.store.getArticle(ownerId) : undefined;
        if (owner && this.isPublic(owner)) return { redirect: owner.slug };
        throw new ContentError('article not found', 404);
    }

    /** The newest published articles of a feed. */
    async feedArticles(query: Record<string, unknown>, limit = 50): Promise<ArticleRecord[]> {
        const language = typeof query.language === 'string' && query.language ? query.language : undefined;
        const category = typeof query.category === 'string' && query.category ? query.category : undefined;
        return (await this.store.listArticles({ language, category, publicAt: this.iso(), sort: '-publishedAt', skip: 0, take: limit })).items;
    }

    /** Category id → name, for the feeds' `<category>` elements. */
    async categoryNames(): Promise<Map<string, string>> {
        return new Map((await this.store.listCategories()).map((c) => [c.id, c.name]));
    }

    async sitemapArticles(): Promise<ArticleRecord[]> {
        const out: ArticleRecord[] = [];
        for (let skip = 0; skip < 50_000; skip += 1000) {
            const page = await this.store.listArticles({ publicAt: this.iso(), sort: '-publishedAt', skip, take: 1000 });
            out.push(...page.items);
            if (skip + 1000 >= page.total) break;
        }
        return out;
    }
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bulkIds(body: v.Json): string[] {
    const ids = body.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((i) => typeof i !== 'string' || !i)) throw new ContentError('ids must be a non-empty list of ids', 400, 'ids');
    if (ids.length > MAX_BULK) throw new ContentError(`at most ${MAX_BULK} ids at a time`, 400, 'ids');
    return Array.from(new Set(ids as string[]));
}

/** Case-insensitive `q` filter for suggestions: prefix matches first, then the others that contain it; the given order within each. */
function suggest<T>(rows: T[], q: unknown, text: (row: T) => string): T[] {
    const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
    if (!needle) return rows;
    const starts: T[] = [];
    const contains: T[] = [];
    for (const r of rows) {
        const t = text(r).toLowerCase();
        if (t.startsWith(needle)) starts.push(r);
        else if (t.includes(needle)) contains.push(r);
    }
    return [...starts, ...contains];
}
