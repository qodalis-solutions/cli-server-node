import type {
    ArticleConflictError,
    ArticleQuery,
    ArticleRecord,
    CategoryRecord,
    CommentQuery,
    CommentRecord,
    CommentStatus,
    ReportRecord,
    RevisionRecord,
    SourceRecord,
} from './model';

/** The content plugin's storage: an in-memory one (tests, the demo) or a database's tables. */
export interface ContentStore {
    /** Where the data lives, for the terminal and the API. */
    readonly kind: 'memory' | 'database';
    /** Resolves once the store is usable (the tables exist). */
    readonly ready: Promise<void>;

    // Articles
    getArticle(id: string): Promise<ArticleRecord | undefined>;
    getArticleBySlug(slug: string): Promise<ArticleRecord | undefined>;
    /** The article with this `SourceUrl`, any status (dedupe and tombstones). */
    findBySourceUrl(url: string): Promise<{ id: string; status: string } | undefined>;
    /** The article whose `SourceUrl` is any of these addresses, any status (the canonical address and its older stored forms). */
    findBySourceUrls(urls: string[]): Promise<{ id: string; status: string } | undefined>;
    /** True when `slug` is an article's slug or another article's old slug. */
    slugTaken(slug: string, exceptArticleId?: string): Promise<boolean>;
    /** The article an old slug redirects to. */
    resolveOldSlug(slug: string): Promise<string | undefined>;
    oldSlugs(articleId: string): Promise<string[]>;
    /**
     * Writes the article with its categories, tags and terms, the old slug it replaced and its revision (older ones
     * beyond `keepRevisions` dropped), together. With `expectedRevision` the update only happens when the stored revision
     * is that one, else it throws {@link ArticleConflictError} and changes nothing.
     */
    saveArticle(article: ArticleRecord, options: { create: boolean; oldSlug?: string; revision?: RevisionRecord; keepRevisions: number; expectedRevision?: number }): Promise<void>;
    /** Removes the article and its rows (slugs, categories, tags, terms, revisions, comments and their reports). */
    deleteArticle(id: string): Promise<void>;
    listArticles(query: ArticleQuery): Promise<{ items: ArticleRecord[]; total: number }>;
    /** Ids of the scheduled articles whose `PublishAt` is due. */
    dueScheduled(now: string): Promise<string[]>;
    articleCountsByStatus(): Promise<Record<string, number>>;

    // Revisions
    listRevisions(articleId: string): Promise<Array<Pick<RevisionRecord, 'revision' | 'createdAt' | 'createdBy'>>>;
    getRevision(articleId: string, revision: number): Promise<RevisionRecord | undefined>;

    // Categories
    listCategories(): Promise<CategoryRecord[]>;
    getCategory(id: string): Promise<CategoryRecord | undefined>;
    saveCategory(category: CategoryRecord): Promise<void>;
    /** Removes the category and its links to articles; its children move to its parent. */
    deleteCategory(id: string): Promise<void>;
    /** Articles per category id. */
    categoryCounts(): Promise<Record<string, number>>;

    // Taxonomies
    taxonomies(): Promise<Array<{ key: string; values: Array<{ value: string; count: number }> }>>;

    // Sources
    listSources(): Promise<SourceRecord[]>;
    getSource(id: string): Promise<SourceRecord | undefined>;
    /** Saves a source; with `create` it only inserts (an existing id is a conflict: two creators at once cannot both win). */
    saveSource(source: SourceRecord, options?: { create?: boolean }): Promise<void>;
    deleteSource(id: string): Promise<void>;

    // Comments
    getComment(id: string): Promise<CommentRecord | undefined>;
    saveComment(comment: CommentRecord): Promise<void>;
    listComments(query: CommentQuery): Promise<{ items: CommentRecord[]; total: number }>;
    /** Comments by the hashed address since `since` (any status), for the guest rate limit. */
    countCommentsByIp(ip: string, since: string): Promise<number>;
    /** Sets the status of comments, only of those now in `onlyFrom` when given (the change is one statement); returns the comments that changed. */
    setCommentStatus(ids: string[], status: CommentStatus, onlyFrom?: CommentStatus): Promise<CommentRecord[]>;
    /** Sets the article's comment count to its approved comments in one statement (no lost update between two moderators). */
    refreshCommentCount(articleId: string): Promise<void>;
    /** Adds the report unless its reporter reported this comment already; `count` is the comment's distinct reporters. */
    addReport(report: ReportRecord): Promise<{ added: boolean; count: number }>;
    /** Reports from the hashed address since `since` (any comment), for the report rate limit. */
    countReportsByIp(ip: string, since: string): Promise<number>;
    listReports(commentIds: string[]): Promise<ReportRecord[]>;
    pendingCommentCount(): Promise<number>;

    // Settings
    getSettings(): Promise<Record<string, unknown>>;
    setSettings(values: Record<string, unknown>): Promise<void>;
}
