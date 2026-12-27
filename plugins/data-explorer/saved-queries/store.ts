/**
 * The saved queries of the data explorer and the store that keeps them. The store holds records; the service
 * (`service.ts`) decides who may see and change what. A store gets the caller's precomputed visibility with every
 * list, so a database store can filter and page in SQL.
 */

/** A saved query as the API answers it. */
export interface SavedQuery {
    id: string;
    name: string;
    description: string;
    /** The source it is for, or null for any source of its `language`. */
    source: string | null;
    language: string;
    query: string;
    parameters?: Record<string, unknown>;
    shared: boolean;
    ownerId: string;
    ownerName: string;
    /** ISO 8601. */
    createdAt: string;
    /** ISO 8601. */
    updatedAt: string;
    /** Starts at 1 and grows by 1 with every update. */
    version: number;
}

/** What a person writes: the fields of a saved query they can change. */
export interface SavedQueryInput {
    name: string;
    description: string;
    source: string | null;
    language: string;
    query: string;
    parameters?: Record<string, unknown>;
    shared: boolean;
}

/** Who owns a query. */
export interface SavedQueryOwner {
    id: string;
    name: string;
}

/** Which queries a caller may see (computed by the service from the caller's permissions and the sources). */
export interface SavedQueryVisibility {
    /** The caller; their own queries are always visible. */
    userId: string;
    /** The caller holds `data:manage` (or the server is open). */
    manage: boolean;
    /** Names of the sources the caller may use. */
    sources: string[];
    /** Names of every registered source (a shared query of another source is an orphan). */
    knownSources: string[];
    /** Languages of the sources the caller may use. */
    languages: string[];
}

export type SavedQueryScope = 'mine' | 'shared' | 'all';

/** A list request: the visibility plus the client's narrowing and paging. */
export interface SavedQueryFilter extends SavedQueryVisibility {
    /** Only queries for this source plus the any-source ones of `sourceLanguage`. */
    source?: string;
    sourceLanguage?: string;
    /** Case-insensitive substring of the name or description. */
    q?: string;
    scope: SavedQueryScope;
    /** 1-based. */
    page: number;
    size: number;
}

export type SavedQueryUpdate = { ok: true; query: SavedQuery } | { ok: false; reason: 'missing' } | { ok: false; reason: 'conflict'; current: SavedQuery };

/** Where saved queries are kept: memory, a JSON file or a database. */
export interface DataExplorerSavedQueryStore {
    readonly kind: 'memory' | 'json' | 'database';
    /** Resolves once the store is usable (the file is read, the table exists). */
    readonly ready: Promise<void>;
    /** The queries the filter lets through, ordered by name (case-insensitive), then `updatedAt` descending, one page. */
    list(filter: SavedQueryFilter): Promise<{ items: SavedQuery[]; total: number }>;
    /** The stored record, whoever may see it (the service decides). */
    get(id: string): Promise<SavedQuery | undefined>;
    /** Stores a new query: a new id, version 1, both times now. */
    create(input: SavedQueryInput, owner: SavedQueryOwner): Promise<SavedQuery>;
    /**
     * Replaces the input's fields when the stored version is `expectedVersion` (atomic: of two updates with the same
     * version exactly one wins). The owner and creation time stay; the version grows by 1.
     */
    update(id: string, input: SavedQueryInput, expectedVersion: number): Promise<SavedQueryUpdate>;
    /** True when the query existed. */
    delete(id: string): Promise<boolean>;
    /** How many queries the owner has. */
    countByOwner(ownerId: string): Promise<number>;
}

/** Whether a shared query is visible to the caller by its source or language. */
export function sharedVisible(record: Pick<SavedQuery, 'shared' | 'source' | 'language'>, v: SavedQueryVisibility): boolean {
    if (!record.shared) return false;
    if (record.source === null) return v.languages.includes(record.language);
    return v.sources.includes(record.source) || (v.manage && !v.knownSources.includes(record.source));
}

/** Whether the caller may see the query at all. */
export function visibleTo(record: SavedQuery, v: SavedQueryVisibility): boolean {
    return record.ownerId === v.userId || sharedVisible(record, v);
}

/** Whether a record passes a list filter (the rule the database store writes in SQL). */
export function matchesFilter(record: SavedQuery, f: SavedQueryFilter): boolean {
    const own = record.ownerId === f.userId;
    if (f.scope === 'mine' ? !own : f.scope === 'shared' ? !(record.shared && (own || sharedVisible(record, f))) : !(own || sharedVisible(record, f))) return false;
    if (f.source !== undefined && !(record.source === f.source || (record.source === null && f.sourceLanguage !== undefined && record.language === f.sourceLanguage))) return false;
    if (f.q) {
        const needle = f.q.toLowerCase();
        if (!record.name.toLowerCase().includes(needle) && !record.description.toLowerCase().includes(needle)) return false;
    }
    return true;
}

/** The list order: name (case-insensitive), then the last change first, then the id (a stable tie break). */
export function compareQueries(a: SavedQuery, b: SavedQuery): number {
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    if (an !== bn) return an < bn ? -1 : 1;
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** A copy a caller may keep (stores never hand out their own objects). */
export function copyQuery(q: SavedQuery): SavedQuery {
    return { ...q, ...(q.parameters ? { parameters: JSON.parse(JSON.stringify(q.parameters)) as Record<string, unknown> } : {}) };
}
