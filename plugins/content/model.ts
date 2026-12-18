import { randomBytes } from 'crypto';

/** Permissions of the content plugin (the API, the terminal commands and the MCP tools check them). */
export const ContentPermissions = {
    Read: 'content:read',
    Write: 'content:write',
    Publish: 'content:publish',
    Sources: 'content:sources',
    ModerateComments: 'comments:moderate',
    Admin: 'content:admin',
} as const;

export const ARTICLE_KINDS = ['article', 'link'] as const;
export type ArticleKind = (typeof ARTICLE_KINDS)[number];
export const ARTICLE_STATUSES = ['draft', 'scheduled', 'published', 'hidden', 'archived'] as const;
export type ArticleStatus = (typeof ARTICLE_STATUSES)[number];
export const COMMENTS_MODES = ['open', 'closed', 'hidden'] as const;
export type CommentsMode = (typeof COMMENTS_MODES)[number];
export const COMMENT_STATUSES = ['pending', 'approved', 'spam', 'deleted'] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];

/** Revisions kept per article. */
export const MAX_REVISIONS = 50;

/** The generic `code` of an error without a specific one: by status. */
export function defaultErrorCode(status: number): string {
    switch (status) {
        case 400: return 'invalid';
        case 401: return 'sign_in_required';
        case 403: return 'forbidden';
        case 404: return 'not_found';
        case 409: return 'conflict';
        case 429: return 'too_many_requests';
        default: return 'invalid';
    }
}

/** An error the API answers with `status` and `{ error, code, field? }`; `code` is a stable snake_case string clients translate by. */
export class ContentError extends Error {
    readonly code: string;
    constructor(
        message: string,
        readonly status: number = 400,
        readonly field?: string,
        code?: string,
    ) {
        super(message);
        this.code = code ?? defaultErrorCode(status);
        this.name = 'ContentError';
    }
}

/** An article as stored: dates are ISO 8601 UTC strings (`2026-12-14T10:00:00.000Z`). */
export interface ArticleRecord {
    id: string;
    kind: ArticleKind;
    slug: string;
    title: string;
    excerpt: string | null;
    body: string | null;
    sourceUrl: string | null;
    sourceId: string | null;
    coverUrl: string | null;
    language: string;
    authors: string[];
    status: ArticleStatus;
    publishAt: string | null;
    publishedAt: string | null;
    createdAt: string;
    updatedAt: string;
    createdBy: string | null;
    updatedBy: string | null;
    metaTitle: string | null;
    metaDescription: string | null;
    canonicalUrl: string | null;
    ogImageUrl: string | null;
    commentsMode: CommentsMode;
    commentCount: number;
    revision: number;
    /** Category ids. */
    categories: string[];
    /** Lowercased, trimmed. */
    tags: string[];
    /** `{ taxonomy: [values] }`. */
    terms: Record<string, string[]>;
}

/** The editable fields of an article, as a revision snapshot keeps them. */
export interface ArticleSnapshot {
    kind: ArticleKind;
    slug: string;
    title: string;
    excerpt: string | null;
    body: string | null;
    sourceUrl: string | null;
    coverUrl: string | null;
    language: string;
    authors: string[];
    status: ArticleStatus;
    publishAt: string | null;
    metaTitle: string | null;
    metaDescription: string | null;
    canonicalUrl: string | null;
    ogImageUrl: string | null;
    commentsMode: CommentsMode;
    categories: string[];
    tags: string[];
    terms: Record<string, string[]>;
}

export interface RevisionRecord {
    articleId: string;
    revision: number;
    snapshot: ArticleSnapshot;
    createdAt: string;
    createdBy: string | null;
}

export interface CategoryRecord {
    id: string;
    parentId: string | null;
    slug: string;
    name: string;
    position: number;
}

export interface SourceRecord {
    id: string;
    name: string;
    feedUrl: string;
    enabled: boolean;
    requireApproval: boolean;
    summaryLength: number;
    allowImages: boolean;
    language: string | null;
    terms: Record<string, string[]>;
    /** Category ids (or slugs, resolved when importing). */
    categories: string[];
    intervalMinutes: number;
    /** Items whose link contains any of these (case-insensitive) are skipped. */
    excludeUrlPatterns: string[];
    /** Items dated more than this many days before now are skipped; null = no limit. */
    maxAgeDays: number | null;
    /** Display label. */
    shortName: string | null;
    /** `#rrggbb`. */
    color: string | null;
    website: string | null;
    /** Sources with the same group are language variants of one publication. */
    group: string | null;
    lastFetchedAt: string | null;
    lastError: string | null;
}

/** What the public and admin APIs return of an imported article's source. */
export interface ArticleSourceInfo {
    id: string;
    name: string;
    shortName: string | null;
    color: string | null;
    website: string | null;
}

/** What the host's import hook sees of an item about to be saved (it may change `terms` and `categories`, or set `skip`). */
export interface ContentImportContext {
    source: SourceRecord;
    title: string;
    excerpt: string | null;
    sourceUrl: string;
    language: string;
    /** Taxonomy key -> values, prefilled with the source's terms (a list or a Set may be assigned). */
    terms: Record<string, string[] | Set<string>>;
    /** Category ids (or slugs), prefilled with the source's. */
    categories: string[];
    /** Set true to drop the item. */
    skip: boolean;
}

/** `(ctx) => void | Promise<void>`: runs for every new item before it is saved. */
export type ContentImportHook = (ctx: ContentImportContext) => void | Promise<void>;

/** Who comments, as the host's `commenter` hook tells: the author id (stored, compared for `mine`, ownership and reports) and the public name (1-80 chars). */
export interface ContentCommenter {
    userId: string;
    name: string;
}

/** `(req) => commenter | null`: identifies the reader on the public comment routes; null is signed out. */
export type ContentCommenterHook = (req: import('express').Request) => ContentCommenter | null | Promise<ContentCommenter | null>;

/** Author user id -> avatar URL (absolute, or relative to the API host); null or missing: none. */
export type ContentAuthorAvatars = ReadonlyMap<string, string | null | undefined> | Record<string, string | null | undefined>;

/** `(userIds) => avatars`: resolves the pictures of one page of comments (the distinct author ids, never empty), once per list. A throw is logged and the list is answered without pictures. */
export type ContentAuthorAvatarsHook = (userIds: string[]) => ContentAuthorAvatars | Promise<ContentAuthorAvatars>;

export interface CommentRecord {
    id: string;
    articleId: string;
    parentId: string | null;
    authorUserId: string | null;
    authorName: string;
    authorEmail: string | null;
    body: string;
    status: CommentStatus;
    createdAt: string;
    editedAt: string | null;
    /** Hashed address, for the guest rate limit; never returned. */
    ip: string | null;
    reportCount: number;
}

export interface ReportRecord {
    id: string;
    commentId: string;
    reason: string;
    reporterUserId: string | null;
    /** Who reported, for one report per reporter: `u:<user id>` or `ip:<hashed address>`. */
    reporterKey: string;
    /** The hashed address, for the report rate limit; never returned. */
    ip: string | null;
    createdAt: string;
}

/** Thrown by a store when the article was changed since it was read (its revision is not the one expected). */
export class ArticleConflictError extends Error {
    constructor() {
        super('the article changed since it was read (stale revision)');
        this.name = 'ArticleConflictError';
    }
}

/** Longest text of the `CreatedBy` / `UpdatedBy` columns. */
export const MAX_ACTOR_LENGTH = 200;

/** The moderation settings (`GET/PUT /settings`). */
export interface ContentSettings {
    allowGuests: boolean;
    autoApproveUsers: boolean;
    wordFilter: string[];
    maxLinks: number;
    guestRateLimitPerHour: number;
    editWindowMinutes: number;
    reportThreshold: number;
    defaultCommentsMode: CommentsMode;
}

export const DEFAULT_SETTINGS: ContentSettings = {
    allowGuests: false,
    autoApproveUsers: false,
    wordFilter: [],
    maxLinks: 2,
    guestRateLimitPerHour: 5,
    editWindowMinutes: 15,
    reportThreshold: 3,
    defaultCommentsMode: 'open',
};

export type ArticleSort = 'publishedAt' | '-publishedAt' | 'updatedAt' | '-updatedAt' | 'title';

/** A filtered, sorted page of articles. */
export interface ArticleQuery {
    status?: ArticleStatus;
    kind?: ArticleKind;
    language?: string;
    /** A category id or slug. */
    category?: string;
    tag?: string;
    sourceId?: string;
    /** Case-insensitive substring of title, excerpt and body. */
    q?: string;
    /** Taxonomy key -> accepted values (OR within a key). */
    taxonomy?: Record<string, string[]>;
    /** `all` (default): every taxonomy key must match; `any`: one key is enough. */
    match?: 'any' | 'all';
    /** With `language`: articles of a source group use the sources of that language, else this one (see the service). */
    languageFallback?: string;
    /** Set by the service from `languageFallback`: replaces the plain language filter. */
    sourceLanguage?: { language: string; allowedSourceIds: string[]; knownSourceIds: string[] };
    /** `PublishedAt` range (inclusive from, exclusive to). */
    from?: string;
    to?: string;
    /** Only published articles with `PublishedAt <= now` (the public API). */
    publicAt?: string;
    sort?: ArticleSort;
    skip: number;
    take: number;
}

export interface CommentQuery {
    status?: CommentStatus;
    statuses?: CommentStatus[];
    articleId?: string;
    parentId?: string | null;
    /** Newest first (admin) or oldest first (public). */
    order?: 'asc' | 'desc';
    /** `reported`: most reports first, then oldest first (the moderation queue). Default newest first. */
    sort?: 'reported';
    skip: number;
    take: number;
}

const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

let lastTime = 0;
let lastRandom: number[] = [];

/**
 * A ULID: 10 characters of time, 16 of randomness; sortable by creation time and, within a process, strictly increasing
 * (an id made in the same millisecond as the previous one increments its random part).
 */
export function newId(now: number = Date.now()): string {
    let time = Math.max(now, lastTime);
    if (time === lastTime && lastRandom.length === 16) {
        // Same millisecond (or the clock went back): the next value of the random part
        const next = [...lastRandom];
        for (let i = 15; i >= 0; i--) {
            if (next[i] < 31) {
                next[i]++;
                break;
            }
            next[i] = 0;
        }
        lastRandom = next;
    } else {
        const bytes = randomBytes(16);
        // Leave room to increment within a millisecond
        lastRandom = Array.from(bytes, (b, i) => (i === 0 ? b % 16 : b % 32));
        lastTime = time;
    }
    let out = '';
    for (let i = 0; i < 10; i++) {
        out = ENCODING[time % 32] + out;
        time = Math.floor(time / 32);
    }
    return out + lastRandom.map((n) => ENCODING[n]).join('');
}

export const isoNow = (): string => new Date().toISOString();

/** Normalizes a date value of a database (Date or text) to `2026-12-14T10:00:00.000Z`, or null. */
export function toIso(value: unknown): string | null {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) return value.toISOString();
    const text = String(value);
    // `2026-12-14 10:00:00` (a database's text) is UTC
    const withZone = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text;
    const date = new Date(withZone);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** `2026-12-14T10:00:00Z` or a date: an ISO string, or null when invalid. */
export function parseDate(value: unknown): string | null {
    if (typeof value !== 'string' || !value.trim()) return null;
    const date = new Date(value.trim());
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Article summary fields the lists return (JSON shape of `ArticleSummary`). */
export function toSummary(a: ArticleRecord) {
    return {
        id: a.id,
        kind: a.kind,
        slug: a.slug,
        title: a.title,
        excerpt: a.excerpt,
        status: a.status,
        language: a.language,
        publishedAt: a.publishedAt,
        publishAt: a.publishAt,
        updatedAt: a.updatedAt,
        sourceId: a.sourceId,
        sourceUrl: a.sourceUrl,
        coverUrl: a.coverUrl,
        commentCount: a.commentCount,
        categories: a.categories,
        tags: a.tags,
        terms: a.terms,
    };
}

/** JSON shape of `Article`. */
export function toArticle(a: ArticleRecord, oldSlugs: string[], redirectedFrom?: string) {
    return {
        ...toSummary(a),
        body: a.body,
        authors: a.authors,
        metaTitle: a.metaTitle,
        metaDescription: a.metaDescription,
        canonicalUrl: a.canonicalUrl,
        ogImageUrl: a.ogImageUrl,
        commentsMode: a.commentsMode,
        revision: a.revision,
        createdAt: a.createdAt,
        createdBy: a.createdBy,
        updatedBy: a.updatedBy,
        oldSlugs,
        ...(redirectedFrom ? { redirectedFrom } : {}),
    };
}

export function snapshotOf(a: ArticleRecord): ArticleSnapshot {
    return {
        kind: a.kind,
        slug: a.slug,
        title: a.title,
        excerpt: a.excerpt,
        body: a.body,
        sourceUrl: a.sourceUrl,
        coverUrl: a.coverUrl,
        language: a.language,
        authors: [...a.authors],
        status: a.status,
        publishAt: a.publishAt,
        metaTitle: a.metaTitle,
        metaDescription: a.metaDescription,
        canonicalUrl: a.canonicalUrl,
        ogImageUrl: a.ogImageUrl,
        commentsMode: a.commentsMode,
        categories: [...a.categories],
        tags: [...a.tags],
        terms: Object.fromEntries(Object.entries(a.terms).map(([k, v]) => [k, [...v]])),
    };
}
