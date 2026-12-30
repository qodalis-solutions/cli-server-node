import {
    DATA_EXPLORER_SERVICE,
    SITE_COLLECTION_ID_PATTERN,
    SITE_FIELD_NAME_PATTERN,
    SITE_KEY_PATTERN,
    SITE_SOURCES_PREFIX,
    SITE_SOURCE_ID_PATTERN,
    type IQdDataExplorerService,
    type IQdPluginServices,
    type SiteCollection,
    type SiteDataSource,
    type SiteFieldType,
    type SiteRow,
} from '@qodalis/server-abstractions';
import type { CollectionInfo } from '@qodalis/site-engine';
import type { FormField } from '@qodalis/site-engine';
import type { DatasetRecord, FormRecord, SiteRecord } from './model';
import type { SiteStore } from './store';

/** The built-in sources: a collection per data set, and a collection per form of the site that has public fields. External sources cannot use these ids. */
export const DATASETS_SOURCE = 'datasets';
export const FORMS_SOURCE = 'forms';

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
export function coerceValue(value: unknown, type: SiteFieldType): string | number | boolean | string[] | null {
    if (value === null || value === undefined) return null;
    if (TEXT_TYPES.includes(type)) return typeof value === 'string' ? value.replace(/\u0000/g, '') : null;
    if (type === 'number') return typeof value === 'number' && Number.isFinite(value) ? value : null;
    if (type === 'boolean') return typeof value === 'boolean' ? value : null;
    if (type === 'list') return Array.isArray(value) && value.every((x) => typeof x === 'string') ? (value as string[]).map((x) => x.replace(/\u0000/g, '')) : null;
    return null;
}

/** The row with exactly the declared fields, each coerced. */
export function coerceRow(raw: unknown, fields: SiteCollection['fields']): SiteRow {
    const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const row: SiteRow = {};
    for (const f of fields) row[f.name] = Object.prototype.hasOwnProperty.call(source, f.name) ? coerceValue(source[f.name], f.type) : null;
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

    constructor(private readonly options: SiteDataOptions) {}

    /** Drops what is cached: everything, or only the entries of a source (and collection). */
    invalidate(source?: string, collection?: string): void {
        if (!source) {
            this.rowCache.clear();
            this.sourceCache.clear();
            return;
        }
        for (const key of [...this.rowCache.keys()]) if (key === `${source}/${collection}` || (!collection && key.startsWith(`${source}/`))) this.rowCache.delete(key);
        this.sourceCache.delete(source);
    }

    private fresh<T>(entry: CacheEntry<T> | undefined): entry is CacheEntry<T> {
        const seconds = this.options.cacheSeconds();
        return !!entry && seconds > 0 && this.options.now() - entry.at < seconds * 1000;
    }

    /** The collections of an external source, each valid one; a source that fails or answers nonsense offers none. */
    private async externalCollections(source: SiteDataSource): Promise<SiteCollection[]> {
        const cached = this.sourceCache.get(source.id);
        if (this.fresh(cached)) return cached.value;
        let list: SiteCollection[] = [];
        try {
            const raw = await source.collections();
            list = (Array.isArray(raw) ? raw : []).filter((c) => c && SITE_COLLECTION_ID_PATTERN.test(String(c.id)) && Array.isArray(c.fields)).map((c) => cleanCollection(c));
        } catch (err) {
            this.options.warn(`site: the data source ${source.id} failed to list its collections: ${err instanceof Error ? err.message : String(err)}`);
        }
        this.sourceCache.set(source.id, { at: this.options.now(), value: list });
        return list;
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
        const fields = form.publicFields.map((name) => form.fields.find((f) => f.name === name)).filter((f): f is FormField => !!f);
        if (!form.publicFields.length || !fields.length) return undefined;
        const taken = new Set(fields.map((f) => f.name));
        const extra = ['id', 'createdAt'].filter((n) => !taken.has(n));
        return {
            id: `${FORMS_SOURCE}/${form.id.toLowerCase()}`,
            source: FORMS_SOURCE,
            collection: form.id.toLowerCase(),
            label: form.name,
            keyField: taken.has('id') ? null : 'id',
            fields: [
                ...fields.map((f) => ({ name: f.name, label: f.label, type: FORM_FIELD_TYPE[f.type] })),
                ...extra.map((n) => ({ name: n, label: n === 'id' ? 'Id' : 'Created', type: (n === 'id' ? 'text' : 'date') as SiteFieldType })),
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

    /** What a site may use now: its allow-list intersected with what is offered, plus its own form collections. */
    async allowed(site: SiteRecord): Promise<Map<string, OfferedCollection>> {
        const list = new Set(site.dataCollections);
        const map = new Map<string, OfferedCollection>();
        for (const c of await this.offered(site.id)) if (c.source === FORMS_SOURCE || list.has(c.id)) map.set(c.id, c);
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

    /** The rows of an allowed collection, coerced, at most `limit` (default and cap: `dataMaxRows`). Throws {@link SourceUnavailableError}. */
    async rows(site: SiteRecord, collectionId: string, limit?: number): Promise<{ rows: SiteRow[]; collection: OfferedCollection }> {
        const collection = (await this.allowed(site)).get(collectionId);
        if (!collection) throw new SourceUnavailableError(`the site may not use ${collectionId}`);
        const cap = Math.max(1, this.options.maxRows());
        const rows = await this.fetchRows(collection, cap);
        return { rows: limit === undefined ? rows : rows.slice(0, limit), collection };
    }

    private async fetchRows(c: OfferedCollection, cap: number): Promise<SiteRow[]> {
        const cached = this.rowCache.get(c.id);
        if (this.fresh(cached)) return cached.value;
        let raw: unknown[];
        try {
            raw = await this.fetchRaw(c, cap);
        } catch (err) {
            if (err instanceof SourceUnavailableError) throw err;
            throw new SourceUnavailableError(`${c.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
        const rows = raw.slice(0, cap).map((r) => coerceRow(r, c.fields));
        this.rowCache.set(c.id, { at: this.options.now(), value: rows });
        return rows;
    }

    private async fetchRaw(c: OfferedCollection, cap: number): Promise<unknown[]> {
        if (c.source === DATASETS_SOURCE) return this.datasetRows(c, cap);
        if (c.source === FORMS_SOURCE) {
            const { items } = await this.options.store.listSubmissions(c.formId!, 'approved', 0, cap);
            return items.map((s) => ({ ...s.data, id: s.id, createdAt: s.createdAt }));
        }
        const source = this.externalSources().find((s) => s.id === c.source);
        if (!source) throw new SourceUnavailableError(`the source ${c.source} is not there`);
        return source.rows(c.collection, { limit: cap });
    }

    private async datasetRows(c: OfferedCollection, cap: number): Promise<unknown[]> {
        const explorer = this.options.explorer();
        if (!explorer) throw new SourceUnavailableError('the data explorer is not there');
        const dataset = await this.options.store.getDataset(c.collection);
        if (!dataset) throw new SourceUnavailableError('the data set is gone');
        // Trusted code, no caller; the explorer's own limits, masking and allowed objects apply, and it only ever reads
        const result = await explorer.execute({ source: dataset.source, query: dataset.query, maxRows: cap, origin: 'site' });
        if (!result.success) throw new SourceUnavailableError(result.error ?? 'the query failed');
        return mapResultRows(result.columns, result.rows).map((r) => {
            const row: Record<string, unknown> = {};
            for (const f of c.fields) row[f.name] = fromSql(r[f.name], f.type);
            return row;
        });
    }

    /** One row by key: the source's `get`, else the row whose key field matches. Null: no such row. */
    async row(site: SiteRecord, collectionId: string, key: string): Promise<SiteRow | null> {
        const collection = (await this.allowed(site)).get(collectionId);
        if (!collection) throw new SourceUnavailableError(`the site may not use ${collectionId}`);
        if (!collection.keyField || !SITE_KEY_PATTERN.test(key)) return null;
        if (collection.source !== DATASETS_SOURCE && collection.source !== FORMS_SOURCE) {
            const source = this.externalSources().find((s) => s.id === collection.source);
            if (source?.get) {
                try {
                    const raw = await source.get(collection.collection, key);
                    return raw ? coerceRow(raw, collection.fields) : null;
                } catch (err) {
                    throw new SourceUnavailableError(`${collectionId}: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        }
        if (collection.source === FORMS_SOURCE) {
            const s = await this.options.store.getSubmission(key);
            if (!s || s.formId !== collection.formId || s.status !== 'approved') return null;
            return coerceRow({ ...s.data, id: s.id, createdAt: s.createdAt }, collection.fields);
        }
        const rows = await this.fetchRows(collection, Math.max(1, this.options.maxRows()));
        return rows.find((r) => String(r[collection.keyField!] ?? '') === key) ?? null;
    }

    /** Runs a statement for the data set test: the columns and the first rows. Throws SourceUnavailableError. */
    async testQuery(source: string, query: string, take: number): Promise<{ columns: string[]; rows: Array<Record<string, unknown>> }> {
        const explorer = this.options.explorer();
        if (!explorer) throw new SourceUnavailableError('the data explorer is not there');
        const result = await explorer.execute({ source, query, maxRows: take, origin: 'site' });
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
