import {
    DATA_EXPLORER_SERVICE,
    SITE_COLLECTION_ID_PATTERN,
    SITE_FIELD_NAME_PATTERN,
    SITE_KEY_PATTERN,
    SITE_SOURCES_PREFIX,
    SITE_SOURCE_ID_PATTERN,
    type DataExplorerCaller,
    type IQdDataExplorerService,
    type IQdPluginServices,
    type SiteCollection,
    type SiteDataSource,
    type SiteFieldType,
    type SiteRow,
} from '@qodalis/server-abstractions';
import type { SubmissionStatus } from './model';
import type { CollectionInfo } from '@qodalis/site-engine';
import type { FormField } from '@qodalis/site-engine';
import type { DatasetRecord, FormRecord, SiteRecord } from './model';
import type { SiteStore } from './store';

/** The built-in sources: a collection per data set, and a collection per form of the site that has public fields. External sources cannot use these ids. */
export const DATASETS_SOURCE = 'datasets';
export const FORMS_SOURCE = 'forms';
/** The statuses a public list shows for a form without moderation (everything but spam and rejected). */
export const PUBLIC_UNMODERATED: SubmissionStatus[] = ['new', 'read', 'approved', 'done'];

/** A collection a server offers, with where it comes from. */
export interface OfferedCollection {
    /** `<source>/<collection>`. */
    id: string;
    source: string;
    collection: string;
    label: string;
    keyField: string | null;
    fields: SiteCollection['fields'];
    /** The form of a form collection. */
    formId?: string;
}

/** A source failed, is gone, or the collection is not one the site may use: what a region shows as "unavailable" and an item page as 503. */
/** A key that may reach a source: `[A-Za-z0-9._~-]{1,200}`, and not made only of dots (`.` and `..` are path segments). */
/** Columns of a form's collection that are the submission's own. */
export const RESERVED_FORM_COLUMNS = ['id', 'createdAt'];

export function isSiteKey(key: string): boolean {
    return SITE_KEY_PATTERN.test(key) && !/^\.+$/.test(key);
}

export class SourceUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SourceUnavailableError';
    }
}

export interface SiteDataOptions {
    store: SiteStore;
    /** The sources other plugins share (`site.sources:<id>`), looked up on every use. */
    sources: () => SiteDataSource[];
    /** The data explorer service, when the server has one. */
    explorer: () => IQdDataExplorerService | undefined;
    maxRows: () => number;
    cacheSeconds: () => number;
    now: () => number;
    warn: (message: string) => void;
}

/** How a form field's type shows in a collection. */
const FORM_FIELD_TYPE: Record<FormField['type'], SiteFieldType> = { text: 'text', email: 'text', tel: 'text', url: 'url', number: 'number', date: 'date', textarea: 'longtext', select: 'text', checkbox: 'boolean' };

const TEXT_TYPES: SiteFieldType[] = ['text', 'longtext', 'markdown', 'url', 'image', 'date'];

/** A value of the type, or null when it does not fit (a source may be wrong: the site never trusts it). */
export function coerceValue(value: unknown, type: SiteFieldType, numericText = false): string | number | boolean | string[] | null {
    if (value === null || value === undefined) return null;
    if (TEXT_TYPES.includes(type)) return typeof value === 'string' ? value.replace(/\u0000/g, '') : null;
    // a form's values are text (a flow writes them as text): there a number field takes a numeric text (optional sign, digits, optional decimals), anything else is null; other sources must send numbers
    if (type === 'number') return typeof value === 'number' && Number.isFinite(value) ? value : numericText && typeof value === 'string' && /^[+-]?\d+(\.\d+)?$/.test(value) && Number.isFinite(Number(value)) ? Number(value) : null;
    if (type === 'boolean') return typeof value === 'boolean' ? value : null;
    if (type === 'list') return Array.isArray(value) && value.every((x) => typeof x === 'string') ? (value as string[]).map((x) => x.replace(/\u0000/g, '')) : null;
    return null;
}

/** The row with exactly the declared fields, each coerced. */
export function coerceRow(raw: unknown, fields: SiteCollection['fields'], numericText = false): SiteRow {
    const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const row: SiteRow = {};
    for (const f of fields) row[f.name] = Object.prototype.hasOwnProperty.call(source, f.name) ? coerceValue(source[f.name], f.type, numericText) : null;
    return row;
}

/** What SQL drivers hand back (bigint, Date, 0/1, numeric text) as the JSON types a data set's fields name: only for data sets, whose columns an administrator maps. */
function fromSql(value: unknown, type: SiteFieldType): unknown {
    if (value === null || value === undefined) return null;
    if (typeof value === 'bigint') return Number(value);
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (type === 'number' && typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value);
    if (type === 'boolean' && (value === 0 || value === 1)) return value === 1;
    if (type === 'boolean' && typeof value === 'string' && ['true', 'false'].includes(value.toLowerCase())) return value.toLowerCase() === 'true';
    if (TEXT_TYPES.includes(type) && (typeof value === 'number' || typeof value === 'boolean')) return String(value);
    if (type === 'list' && typeof value === 'string') return value.split(',').map((x) => x.trim()).filter(Boolean);
    return value;
}

interface CacheEntry<T> {
    at: number;
    value: T;
}

/**
 * Dynamic data of the sites: what the server offers (built-in data sets and form collections, sources other plugins share), what a site may use
 * (its `dataCollections` and its own forms), and the rows, kept `dataCacheSeconds` per process and dropped on `site:data-changed` and on this plugin's own writes.
 */
export class SiteData {
    private readonly rowCache = new Map<string, CacheEntry<SiteRow[]>>();
    private readonly sourceCache = new Map<string, CacheEntry<SiteCollection[]>>();
    /** Fetches under way, one per collection: requests that find the entry expired wait for the same promise. */
    private readonly inflight = new Map<string, Promise<SiteRow[]>>();
    /** One row by key (a miss too), at most {@link SiteData.MAX_ITEMS} entries, oldest out first. */
    private readonly itemCache = new Map<string, CacheEntry<SiteRow | null>>();
    /** What each site may use: the allow-list and what is offered, kept `dataCacheSeconds`. */
    private readonly allowedCache = new Map<string, CacheEntry<Map<string, OfferedCollection>> & { signature: string }>();
    /** Bumped by every drop of the cache: a fetch that started before a drop does not store its result as fresh. */
    private epoch = 0;
    /** Counts every drop of the cache (any scope): what is worked out across several awaits (the allowed map, a source's listing) is stored only if no drop happened meanwhile. */
    private drops = 0;
    private readonly listing = new Map<string, Promise<SiteCollection[]>>();
    private readonly generations = new Map<string, number>();
    private readonly warned = new Map<string, number>();
    static readonly MAX_ITEMS = 2000;

    constructor(private readonly options: SiteDataOptions) {}

    /** Drops what is cached: everything, or only the entries of a source (and collection). A fetch under way is not joined by later requests and does not store its rows. */
    invalidate(source?: string, collection?: string): void {
        this.drops++;
        this.allowedCache.clear();
        if (!source) {
            this.epoch++;
            this.rowCache.clear();
            this.sourceCache.clear();
            this.inflight.clear();
            this.listing.clear();
            this.itemCache.clear();
            return;
        }
        const matches = (key: string) => (collection ? key === `${source}/${collection}` : key.startsWith(`${source}/`));
        for (const map of [this.rowCache, this.inflight, this.itemCache] as Array<Map<string, unknown>>) for (const key of [...map.keys()]) if (matches(key.split('\u0000')[0])) map.delete(key);
        // a fetch under way is told apart by its generation: it does not store what it fetched before the drop
        const gen = collection ? `${source}/${collection}` : `${source}/`;
        this.generations.set(gen, (this.generations.get(gen) ?? 0) + 1);
        this.sourceCache.delete(source);
        this.listing.delete(source);
    }

    private version(key: string): string {
        const source = key.slice(0, key.indexOf('/') + 1);
        return `${this.epoch}:${this.generations.get(key) ?? 0}:${this.generations.get(source) ?? 0}`;
    }

    /** A failure of a source is logged, at most once a minute for each collection; the visitor never sees it. */
    private warnOnce(key: string, message: string): void {
        const now = this.options.now();
        const last = this.warned.get(key);
        if (last !== undefined && now - last < 60_000) return;
        if (this.warned.size > 1000) this.warned.clear();
        this.warned.set(key, now);
        this.options.warn(message);
    }

    private fresh<T>(entry: CacheEntry<T> | undefined): entry is CacheEntry<T> {
        const seconds = this.options.cacheSeconds();
        return !!entry && seconds > 0 && this.options.now() - entry.at < seconds * 1000;
    }

    /** The collections of an external source, each valid one; a source that fails or answers nonsense offers none. */
    private externalCollections(source: SiteDataSource): Promise<SiteCollection[]> {
        const cached = this.sourceCache.get(source.id);
        if (this.fresh(cached)) return Promise.resolve(cached.value);
        // one listing call per source at a time; a drop while it runs removes it from the map and its answer is not kept
        const running = this.listing.get(source.id);
        if (running) return running;
        const drops = this.drops;
        const promise = (async () => {
            let list: SiteCollection[] = [];
            try {
                const raw = await source.collections();
                list = (Array.isArray(raw) ? raw : []).filter((c) => c && SITE_COLLECTION_ID_PATTERN.test(String(c.id)) && Array.isArray(c.fields)).map((c) => cleanCollection(c));
            } catch (err) {
                this.warnOnce(`${source.id}/`, `site: the data source ${source.id} failed to list its collections: ${err instanceof Error ? err.message : String(err)}`);
            }
            if (drops === this.drops) this.sourceCache.set(source.id, { at: this.options.now(), value: list });
            return list;
        })().finally(() => {
            if (this.listing.get(source.id) === promise) this.listing.delete(source.id);
        });
        this.listing.set(source.id, promise);
        return promise;
    }

    private externalSources(): SiteDataSource[] {
        const seen = new Set<string>([DATASETS_SOURCE, FORMS_SOURCE]);
        const out: SiteDataSource[] = [];
        for (const s of this.options.sources()) {
            if (!s || typeof s.id !== 'string' || !SITE_SOURCE_ID_PATTERN.test(s.id) || seen.has(s.id) || typeof s.collections !== 'function' || typeof s.rows !== 'function') continue;
            seen.add(s.id);
            out.push(s);
        }
        return out;
    }

    /** The collection of a data set. */
    static datasetCollection(d: DatasetRecord): OfferedCollection {
        return { id: `${DATASETS_SOURCE}/${d.id}`, source: DATASETS_SOURCE, collection: d.id, label: d.name, keyField: d.keyField, fields: d.fields.map((f) => ({ name: f.name, label: f.label || f.name, type: f.type })) };
    }

    /** The collection of a form with public fields: those fields and `createdAt`; the key is the submission's `id`. */
    static formCollection(form: FormRecord): OfferedCollection | undefined {
        // `id` and `createdAt` are the submission's own and never public fields of the form (the save refuses them; one stored before the rule is ignored)
        const fields = form.publicFields.filter((n) => !RESERVED_FORM_COLUMNS.includes(n)).map((name) => form.fields.find((f) => f.name === name)).filter((f): f is FormField => !!f);
        if (!fields.length) return undefined;
        return {
            id: `${FORMS_SOURCE}/${form.id.toLowerCase()}`,
            source: FORMS_SOURCE,
            collection: form.id.toLowerCase(),
            label: form.name,
            keyField: 'id',
            fields: [
                ...fields.map((f) => ({ name: f.name, label: f.label, type: FORM_FIELD_TYPE[f.type] })),
                { name: 'id', label: 'Id', type: 'text' as SiteFieldType },
                { name: 'createdAt', label: 'Created', type: 'date' as SiteFieldType },
            ],
            formId: form.id,
        };
    }

    /** Everything the server offers a site: data sets (when the data explorer is there), external sources, and the forms of the site. */
    async offered(siteId: string): Promise<OfferedCollection[]> {
        const out: OfferedCollection[] = [];
        if (this.options.explorer()) for (const d of await this.options.store.allDatasets()) out.push(SiteData.datasetCollection(d));
        for (const source of this.externalSources()) {
            for (const c of await this.externalCollections(source)) {
                out.push({ id: `${source.id}/${c.id}`, source: source.id, collection: c.id, label: c.label || c.id, keyField: c.keyField ?? null, fields: c.fields });
            }
        }
        for (const form of await this.options.store.listForms(siteId)) {
            const c = SiteData.formCollection(form);
            if (c) out.push(c);
        }
        return out;
    }

    /**
     * What a site may use now: its allow-list intersected with what is offered, plus its own form collections. Kept `dataCacheSeconds` per site (and dropped by every
     * drop of the data cache and by a change of the site's list, which is part of the key), so a request works it out once, not once per collection.
     */
    async allowed(site: SiteRecord): Promise<Map<string, OfferedCollection>> {
        const signature = `${this.options.explorer() ? 1 : 0}|${site.dataCollections.join(',')}`;
        const cached = this.allowedCache.get(site.id);
        if (cached && cached.signature === signature && this.fresh(cached)) return cached.value;
        const drops = this.drops;
        const list = new Set(site.dataCollections);
        const map = new Map<string, OfferedCollection>();
        for (const c of await this.offered(site.id)) if (c.source === FORMS_SOURCE || list.has(c.id)) map.set(c.id, c);
        if (drops === this.drops && this.options.cacheSeconds() > 0) this.allowedCache.set(site.id, { at: this.options.now(), value: map, signature });
        return map;
    }

    /** The collection as the engine's bundle and validation know it. */
    static info(c: OfferedCollection): CollectionInfo {
        return { label: c.label, keyField: c.keyField, fields: c.fields.map((f) => ({ name: f.name, label: f.label, type: f.type })) };
    }

    /** `{ "<source>/<collection>": info }` of what the site may use, in a stable order. */
    async bundleCollections(site: SiteRecord): Promise<Record<string, CollectionInfo>> {
        const out: Record<string, CollectionInfo> = {};
        for (const c of [...(await this.allowed(site)).values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) out[c.id] = SiteData.info(c);
        return out;
    }

    /** The rows of an allowed collection, coerced, at most `limit` (default and cap: `dataMaxRows`). `allowed` is what the request already worked out. Throws {@link SourceUnavailableError}. */
    async rows(site: SiteRecord, collectionId: string, limit?: number, allowed?: Map<string, OfferedCollection>, caller?: DataExplorerCaller): Promise<{ rows: SiteRow[]; collection: OfferedCollection }> {
        const collection = (allowed ?? (await this.allowed(site))).get(collectionId);
        if (!collection) throw new SourceUnavailableError(`the site may not use ${collectionId}`);
        const cap = Math.max(1, this.options.maxRows());
        // A person looking at a data set (a preview in the editor) runs the statement as that person, outside the shared cache: their rate limit and their audit entry, and the rows only if they may query the source
        if (caller && collection.source === DATASETS_SOURCE) return { rows: (await this.datasetRows(collection, limit === undefined ? cap : Math.min(cap, limit), caller)) as SiteRow[], collection };
        const rows = await this.fetchRows(collection, cap);
        return { rows: limit === undefined ? rows : rows.slice(0, limit), collection };
    }

    /** One fetch per collection at a time: the others wait for it. Rows are stored only when no drop happened while they were fetched. */
    private fetchRows(c: OfferedCollection, cap: number): Promise<SiteRow[]> {
        const cached = this.rowCache.get(c.id);
        if (this.fresh(cached)) return Promise.resolve(cached.value);
        const running = this.inflight.get(c.id);
        if (running) return running;
        const version = this.version(c.id);
        const promise = (async () => {
            let raw: unknown[];
            try {
                raw = await this.fetchRaw(c, cap);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                this.warnOnce(c.id, `site: the collection ${c.id} is unavailable: ${message}`);
                if (err instanceof SourceUnavailableError) throw err;
                throw new SourceUnavailableError(`${c.id}: ${message}`);
            }
            const rows = raw.slice(0, cap).map((r) => coerceRow(r, c.fields, c.source === FORMS_SOURCE));
            if (this.version(c.id) === version) this.rowCache.set(c.id, { at: this.options.now(), value: rows });
            return rows;
        })().finally(() => {
            if (this.inflight.get(c.id) === promise) this.inflight.delete(c.id);
        });
        this.inflight.set(c.id, promise);
        return promise;
    }

    private async fetchRaw(c: OfferedCollection, cap: number): Promise<unknown[]> {
        if (c.source === DATASETS_SOURCE) return this.datasetRows(c, cap);
        if (c.source === FORMS_SOURCE) {
            // moderation on (the default): approved ones only; off: every one that is not spam or rejected
            const form = await this.options.store.getForm(c.formId!);
            const { items } = await this.options.store.listSubmissions(c.formId!, form && form.moderation === false ? PUBLIC_UNMODERATED : 'approved', 0, cap);
            return items.map((s) => ({ ...s.data, id: s.id, createdAt: s.createdAt }));
        }
        const source = this.externalSources().find((s) => s.id === c.source);
        if (!source) throw new SourceUnavailableError(`the source ${c.source} is not there`);
        return source.rows(c.collection, { limit: cap });
    }

    private async datasetRows(c: OfferedCollection, cap: number, caller?: DataExplorerCaller): Promise<unknown[]> {
        const explorer = this.options.explorer();
        if (!explorer) throw new SourceUnavailableError('the data explorer is not there');
        const dataset = await this.options.store.getDataset(c.collection);
        if (!dataset) throw new SourceUnavailableError('the data set is gone');
        // Trusted code unless a person asked for a preview (`caller`); the explorer's own limits, masking and allowed objects apply, and it only ever reads
        const result = await explorer.execute({ source: dataset.source, query: dataset.query, maxRows: cap, origin: 'site', ...(caller ? { caller } : {}) });
        if (!result.success) throw new SourceUnavailableError(result.error ?? 'the query failed');
        return mapResultRows(result.columns, result.rows).map((r) => {
            const row: Record<string, unknown> = {};
            for (const f of c.fields) row[f.name] = fromSql(r[f.name], f.type);
            return row;
        });
    }

    /** One row by key: the source's `get`, else the row whose key field matches. Null: no such row. Kept like rows (a miss too). */
    async row(site: SiteRecord, collectionId: string, key: string, allowed?: Map<string, OfferedCollection>): Promise<SiteRow | null> {
        const collection = (allowed ?? (await this.allowed(site))).get(collectionId);
        if (!collection) throw new SourceUnavailableError(`the site may not use ${collectionId}`);
        if (!collection.keyField || !isSiteKey(key)) return null;
        const cacheKey = `${collectionId}\u0000${key}`;
        const cached = this.itemCache.get(cacheKey);
        if (this.fresh(cached)) return cached.value;
        const version = this.version(collectionId);
        let row: SiteRow | null;
        try {
            row = await this.lookup(collection, key);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.warnOnce(collectionId, `site: the collection ${collectionId} is unavailable: ${message}`);
            if (err instanceof SourceUnavailableError) throw err;
            throw new SourceUnavailableError(`${collectionId}: ${message}`);
        }
        if (this.version(collectionId) === version && this.options.cacheSeconds() > 0) {
            if (this.itemCache.size >= SiteData.MAX_ITEMS) this.itemCache.delete(this.itemCache.keys().next().value!);
            this.itemCache.set(cacheKey, { at: this.options.now(), value: row });
        }
        return row;
    }

    private async lookup(collection: OfferedCollection, key: string): Promise<SiteRow | null> {
        if (collection.source !== DATASETS_SOURCE && collection.source !== FORMS_SOURCE) {
            const source = this.externalSources().find((s) => s.id === collection.source);
            if (source?.get) {
                const raw = await source.get(collection.collection, key);
                return raw ? coerceRow(raw, collection.fields) : null;
            }
        }
        if (collection.source === FORMS_SOURCE) {
            const s = await this.options.store.getSubmission(key);
            const form = s ? await this.options.store.getForm(s.formId) : undefined;
            if (!s || s.formId !== collection.formId || !(form && form.moderation === false ? PUBLIC_UNMODERATED.includes(s.status) : s.status === 'approved')) return null;
            return coerceRow({ ...s.data, id: s.id, createdAt: s.createdAt }, collection.fields, true);
        }
        const rows = await this.fetchRows(collection, Math.max(1, this.options.maxRows()));
        return rows.find((r) => String(r[collection.keyField!] ?? '') === key) ?? null;
    }

    /** Runs a statement for the data set test: the columns and the first rows. Throws SourceUnavailableError. */
    async testQuery(source: string, query: string, take: number, caller?: DataExplorerCaller): Promise<{ columns: string[]; rows: Array<Record<string, unknown>> }> {
        const explorer = this.options.explorer();
        if (!explorer) throw new SourceUnavailableError('the data explorer is not there');
        const result = await explorer.execute({ source, query, maxRows: take, origin: 'site', ...(caller ? { caller } : {}) });
        if (!result.success) throw new SourceUnavailableError(result.error ?? 'the query failed');
        const rows = mapResultRows(result.columns, result.rows).slice(0, take);
        const columns = result.columns ?? (rows[0] ? Object.keys(rows[0]) : []);
        return { columns, rows: rows.map((r) => Object.fromEntries(columns.map((c) => [c, jsonSafe(r[c])]))) };
    }
}

function jsonSafe(value: unknown): unknown {
    if (typeof value === 'bigint') return Number(value);
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (value && typeof value === 'object') return JSON.stringify(value);
    return value ?? null;
}

function mapResultRows(columns: string[] | null, rows: unknown[][] | Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    return (rows as unknown[]).map((r) => (Array.isArray(r) ? Object.fromEntries((columns ?? []).map((c, i) => [c, r[i]])) : ((r ?? {}) as Record<string, unknown>)));
}

function cleanCollection(c: SiteCollection): SiteCollection {
    const fields = c.fields.filter((f) => f && SITE_FIELD_NAME_PATTERN.test(String(f.name)) && typeof f.type === 'string').slice(0, 64).map((f) => ({ name: f.name, label: String(f.label ?? f.name), type: f.type }));
    const keyField = typeof c.keyField === 'string' && fields.some((f) => f.name === c.keyField) ? c.keyField : undefined;
    return { id: c.id, label: String(c.label ?? c.id), ...(keyField ? { keyField } : {}), fields };
}

/** A function that finds the sources other plugins share on `services`. */
export function sourcesOf(services: IQdPluginServices | undefined): () => SiteDataSource[] {
    return () => (services?.names ? services.names(SITE_SOURCES_PREFIX).map((n) => services.get<SiteDataSource>(n)).filter((s): s is SiteDataSource => !!s && typeof s === 'object') : []);
}

export function explorerOf(services: IQdPluginServices | undefined): () => IQdDataExplorerService | undefined {
    return () => services?.get<IQdDataExplorerService>(DATA_EXPLORER_SERVICE);
}
