import { ArticleConflictError, ContentError, type ArticleQuery, type ArticleRecord, type CategoryRecord, type CommentQuery, type CommentRecord, type CommentStatus, type ReportRecord, type RevisionRecord, type SourceRecord } from './model';
import type { ContentStore } from './store';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Compare for sorting; nulls last. */
function compareNullable(a: string | null, b: string | null): number {
    if (a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return a < b ? -1 : 1;
}

/** An in-memory store: tests and the demo. Everything is lost on a restart. */
export class MemoryContentStore implements ContentStore {
    readonly kind = 'memory' as const;
    readonly ready = Promise.resolve();
    private articles = new Map<string, ArticleRecord>();
    private slugs = new Map<string, string>(); // old slug -> article id
    private revisions = new Map<string, RevisionRecord[]>();
    private categories = new Map<string, CategoryRecord>();
    private sources = new Map<string, SourceRecord>();
    private comments = new Map<string, CommentRecord>();
    private reports: ReportRecord[] = [];
    private settings: Record<string, unknown> = {};

    async getArticle(id: string) {
        const a = this.articles.get(id);
        return a ? clone(a) : undefined;
    }

    async getArticleBySlug(slug: string) {
        for (const a of this.articles.values()) if (a.slug === slug) return clone(a);
        return undefined;
    }

    async findBySourceUrl(url: string) {
        for (const a of this.articles.values()) if (a.sourceUrl === url) return { id: a.id, status: a.status };
        return undefined;
    }

    async findBySourceUrls(urls: string[]) {
        for (const a of this.articles.values()) if (a.sourceUrl && urls.includes(a.sourceUrl)) return { id: a.id, status: a.status };
        return undefined;
    }

    async slugTaken(slug: string, exceptArticleId?: string) {
        for (const a of this.articles.values()) if (a.slug === slug && a.id !== exceptArticleId) return true;
        const owner = this.slugs.get(slug);
        return owner !== undefined && owner !== exceptArticleId;
    }

    async resolveOldSlug(slug: string) {
        return this.slugs.get(slug);
    }

    async oldSlugs(articleId: string) {
        return Array.from(this.slugs.entries()).filter(([, id]) => id === articleId).map(([s]) => s);
    }

    async saveArticle(article: ArticleRecord, options: { create: boolean; oldSlug?: string; revision?: RevisionRecord; keepRevisions: number; expectedRevision?: number }) {
        if (!options.create && options.expectedRevision !== undefined && this.articles.get(article.id)?.revision !== options.expectedRevision) throw new ArticleConflictError();
        if (options.create) {
            for (const a of this.articles.values()) {
                if (a.slug === article.slug) throw new Error('duplicate slug');
                if (article.sourceUrl && a.sourceUrl === article.sourceUrl) throw new Error('duplicate source url');
            }
        }
        this.articles.set(article.id, clone(article));
        // The article's own slug is never also an old one
        this.slugs.delete(article.slug);
        if (options.oldSlug && options.oldSlug !== article.slug) this.slugs.set(options.oldSlug, article.id);
        if (options.revision) {
            const list = (this.revisions.get(article.id) ?? []).filter((r) => r.revision !== options.revision!.revision);
            list.push(clone(options.revision));
            list.sort((a, b) => a.revision - b.revision);
            this.revisions.set(article.id, list.slice(-options.keepRevisions));
        }
    }

    async deleteArticle(id: string) {
        this.articles.delete(id);
        for (const [slug, owner] of this.slugs) if (owner === id) this.slugs.delete(slug);
        this.revisions.delete(id);
        const gone = new Set<string>();
        for (const [cid, c] of this.comments) {
            if (c.articleId === id) {
                gone.add(cid);
                this.comments.delete(cid);
            }
        }
        this.reports = this.reports.filter((r) => !gone.has(r.commentId));
    }

    async listArticles(q: ArticleQuery) {
        const cats = new Map(Array.from(this.categories.values()).map((c) => [c.id, c]));
        const needle = q.q?.toLowerCase();
        let items = Array.from(this.articles.values()).filter((a) => {
            if (q.status && a.status !== q.status) return false;
            if (q.kind && a.kind !== q.kind) return false;
            if (q.sourceLanguage) {
                const sl = q.sourceLanguage;
                const own = a.sourceId !== null && sl.knownSourceIds.includes(a.sourceId);
                // An imported article follows its source group's pick; the others the plain language filter
                if (own ? !sl.allowedSourceIds.includes(a.sourceId!) : a.language.toLowerCase() !== sl.language.toLowerCase()) return false;
            } else if (q.language && a.language.toLowerCase() !== q.language.toLowerCase()) return false;
            if (q.sourceId && a.sourceId !== q.sourceId) return false;
            if (q.category && !a.categories.some((id) => id === q.category || cats.get(id)?.slug === q.category)) return false;
            if (q.tag && !a.tags.includes(q.tag.toLowerCase())) return false;
            const taxonomy = Object.entries(q.taxonomy ?? {});
            if (taxonomy.length) {
                const matches = ([key, values]: [string, string[]]) => (a.terms[key] ?? []).some((t) => values.some((v) => v.toLowerCase() === t.toLowerCase()));
                if (q.match === 'any' ? !taxonomy.some(matches) : !taxonomy.every(matches)) return false;
            }
            if (needle && !`${a.title}\n${a.excerpt ?? ''}\n${a.body ?? ''}`.toLowerCase().includes(needle)) return false;
            if (q.publicAt && !(a.status === 'published' && a.publishedAt !== null && a.publishedAt <= q.publicAt)) return false;
            if (q.from && !(a.publishedAt !== null && a.publishedAt >= q.from)) return false;
            if (q.to && !(a.publishedAt !== null && a.publishedAt < q.to)) return false;
            return true;
        });
        const sort = q.sort ?? '-publishedAt';
        items.sort((a, b) => {
            switch (sort) {
                case 'publishedAt':
                    return compareNullable(a.publishedAt, b.publishedAt) || (a.id < b.id ? -1 : 1);
                case 'updatedAt':
                    return compareNullable(a.updatedAt, b.updatedAt) || (a.id < b.id ? -1 : 1);
                case '-updatedAt':
                    return compareNullable(b.updatedAt, a.updatedAt) || (a.id < b.id ? 1 : -1);
                case 'title':
                    return a.title.localeCompare(b.title) || (a.id < b.id ? -1 : 1);
                default:
                    return compareNullable(b.publishedAt, a.publishedAt) || (a.id < b.id ? 1 : -1);
            }
        });
        const total = items.length;
        items = items.slice(q.skip, q.skip + q.take);
        return { items: items.map(clone), total };
    }

    async dueScheduled(now: string) {
        return Array.from(this.articles.values()).filter((a) => a.status === 'scheduled' && a.publishAt !== null && a.publishAt <= now).map((a) => a.id);
    }

    async articleCountsByStatus() {
        const counts: Record<string, number> = {};
        for (const a of this.articles.values()) counts[a.status] = (counts[a.status] ?? 0) + 1;
        return counts;
    }

    async listRevisions(articleId: string) {
        return (this.revisions.get(articleId) ?? []).map((r) => ({ revision: r.revision, createdAt: r.createdAt, createdBy: r.createdBy })).reverse();
    }

    async getRevision(articleId: string, revision: number) {
        const r = (this.revisions.get(articleId) ?? []).find((x) => x.revision === revision);
        return r ? clone(r) : undefined;
    }

    async listCategories() {
        return Array.from(this.categories.values()).map(clone).sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
    }

    async getCategory(id: string) {
        const c = this.categories.get(id);
        return c ? clone(c) : undefined;
    }

    async saveCategory(category: CategoryRecord) {
        for (const c of this.categories.values()) if (c.slug === category.slug && c.id !== category.id) throw new Error('duplicate category slug');
        this.categories.set(category.id, clone(category));
    }

    async deleteCategory(id: string) {
        const gone = this.categories.get(id);
        this.categories.delete(id);
        for (const c of this.categories.values()) if (c.parentId === id) c.parentId = gone?.parentId ?? null;
        for (const a of this.articles.values()) a.categories = a.categories.filter((c) => c !== id);
    }

    async categoryCounts() {
        const counts: Record<string, number> = {};
        for (const a of this.articles.values()) for (const c of a.categories) counts[c] = (counts[c] ?? 0) + 1;
        return counts;
    }

    async taxonomies() {
        const map = new Map<string, Map<string, number>>();
        for (const a of this.articles.values()) {
            for (const [key, values] of Object.entries(a.terms)) {
                const inner = map.get(key) ?? new Map<string, number>();
                for (const v of new Set(values)) inner.set(v, (inner.get(v) ?? 0) + 1);
                map.set(key, inner);
            }
        }
        return Array.from(map.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, values]) => ({ key, values: Array.from(values.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([value, count]) => ({ value, count })) }));
    }

    async listSources() {
        return Array.from(this.sources.values()).map(clone).sort((a, b) => a.name.localeCompare(b.name));
    }

    async getSource(id: string) {
        const s = this.sources.get(id);
        return s ? clone(s) : undefined;
    }

    async saveSource(source: SourceRecord, options: { create?: boolean } = {}) {
        if (options.create && this.sources.has(source.id)) throw new ContentError('a source with this id exists', 409, 'id');
        this.sources.set(source.id, clone(source));
    }

    async deleteSource(id: string) {
        this.sources.delete(id);
    }

    async getComment(id: string) {
        const c = this.comments.get(id);
        return c ? clone(c) : undefined;
    }

    async saveComment(comment: CommentRecord) {
        this.comments.set(comment.id, clone(comment));
    }

    async listComments(q: CommentQuery) {
        const statuses = q.statuses ?? (q.status ? [q.status] : undefined);
        let items = Array.from(this.comments.values()).filter((c) => {
            if (statuses && !statuses.includes(c.status)) return false;
            if (q.articleId && c.articleId !== q.articleId) return false;
            if (q.parentId !== undefined && c.parentId !== q.parentId) return false;
            return true;
        });
        const dir = q.order === 'asc' ? 1 : -1;
        if (q.sort === 'reported') items.sort((a, b) => b.reportCount - a.reportCount || (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1));
        else items.sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -dir : dir) : a.createdAt < b.createdAt ? -dir : dir));
        const total = items.length;
        items = items.slice(q.skip, q.skip + q.take);
        return { items: items.map(clone), total };
    }

    async countCommentsByIp(ip: string, since: string) {
        return Array.from(this.comments.values()).filter((c) => c.ip === ip && c.createdAt >= since).length;
    }

    async setCommentStatus(ids: string[], status: CommentStatus, onlyFrom?: CommentStatus) {
        const changed: CommentRecord[] = [];
        for (const id of ids) {
            const c = this.comments.get(id);
            if (!c || c.status === status || (onlyFrom && c.status !== onlyFrom)) continue;
            c.status = status;
            changed.push(clone(c));
        }
        return changed;
    }

    async refreshCommentCount(articleId: string) {
        const a = this.articles.get(articleId);
        if (a) a.commentCount = Array.from(this.comments.values()).filter((c) => c.articleId === articleId && c.status === 'approved').length;
    }

    async addReport(report: ReportRecord) {
        const c = this.comments.get(report.commentId);
        if (this.reports.some((r) => r.commentId === report.commentId && r.reporterKey === report.reporterKey)) return { added: false, count: c?.reportCount ?? 0 };
        this.reports.push(clone(report));
        if (c) c.reportCount += 1;
        return { added: true, count: c?.reportCount ?? 0 };
    }

    async countReportsByIp(ip: string, since: string) {
        return this.reports.filter((r) => r.ip === ip && r.createdAt >= since).length;
    }

    async listReports(commentIds: string[]) {
        const set = new Set(commentIds);
        return this.reports.filter((r) => set.has(r.commentId)).map(clone);
    }

    async pendingCommentCount() {
        return Array.from(this.comments.values()).filter((c) => c.status === 'pending').length;
    }

    async getSettings() {
        return clone(this.settings);
    }

    async setSettings(values: Record<string, unknown>) {
        this.settings = clone(values);
    }
}
