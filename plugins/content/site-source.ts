import { ContentError, type ArticleRecord } from './model';
import type { ContentService } from './service';

/**
 * The data source `content` for the site plugin, shared as the service `site.sources:content`: one collection, `articles`, the public articles newest first (key
 * `slug`). The types are the ones of `SiteDataSource` of `@qodalis/server-abstractions`, written here as plain shapes so this plugin does not depend on the site plugin.
 */
export interface ContentSiteSource {
    id: 'content';
    label: string;
    collections(): Array<{ id: string; label: string; keyField: string; fields: Array<{ name: string; label: string; type: string }> }>;
    rows(collection: string, options: { limit: number }): Promise<Array<Record<string, unknown>>>;
    get(collection: string, key: string): Promise<Record<string, unknown> | null>;
}

const FIELDS = [
    { name: 'title', label: 'Title', type: 'text' },
    { name: 'slug', label: 'Slug', type: 'text' },
    { name: 'excerpt', label: 'Excerpt', type: 'longtext' },
    { name: 'body', label: 'Body', type: 'markdown' },
    { name: 'coverUrl', label: 'Cover image', type: 'image' },
    { name: 'publishedAt', label: 'Published', type: 'date' },
    { name: 'authors', label: 'Authors', type: 'list' },
    { name: 'categories', label: 'Categories', type: 'list' },
    { name: 'tags', label: 'Tags', type: 'list' },
    { name: 'language', label: 'Language', type: 'text' },
    { name: 'sourceUrl', label: 'Source address', type: 'url' },
];

/** The row of an article: category names, not ids. */
function row(a: ArticleRecord, categoryNames: Map<string, string>): Record<string, unknown> {
    return {
        title: a.title,
        slug: a.slug,
        excerpt: a.excerpt,
        body: a.body,
        coverUrl: a.coverUrl,
        publishedAt: a.publishedAt,
        authors: a.authors,
        categories: a.categories.map((id) => categoryNames.get(id)).filter((n): n is string => !!n),
        tags: a.tags,
        language: a.language,
        sourceUrl: a.sourceUrl,
    };
}

export function createContentSiteSource(service: ContentService): ContentSiteSource {
    return {
        id: 'content',
        label: 'Content',
        collections: () => [{ id: 'articles', label: 'Articles', keyField: 'slug', fields: FIELDS.map((f) => ({ ...f })) }],
        async rows(collection, { limit }) {
            if (collection !== 'articles') return [];
            const [items, names] = await Promise.all([service.feedArticles({}, Math.max(1, limit)), service.categoryNames()]);
            return items.map((a) => row(a, names));
        },
        async get(collection, key) {
            if (collection !== 'articles') return null;
            try {
                const found = await service.publicArticleBySlug(key);
                // An old slug is not the article: it answers no row (404). The site serves a redirect from its own list first (a manual redirect from the old address works); nothing creates one automatically
                if ('redirect' in found) return null;
                return row(found.article, await service.categoryNames());
            } catch (err) {
                // Only "article not found" is a missing row; any other failure (the database is down) propagates, so the site answers 503 and never caches a 404 for it
                if (err instanceof ContentError && err.status === 404) return null;
                throw err;
            }
        },
    };
}
