import type { DataExplorerCaller } from '@qodalis/cli-server-abstractions';
import { visibleTo } from './store';
import type { DataExplorerSavedQueryStore, SavedQuery, SavedQueryFilter, SavedQueryInput, SavedQueryScope, SavedQueryVisibility } from './store';

/** The permission that shares, changes and deletes shared saved queries. */
export const DATA_MANAGE_PERMISSION = 'data:manage';

/** Limits against abuse and oversized records. */
export const SAVED_QUERY_LIMITS = {
    maxPerOwner: 500,
    nameMax: 120,
    descriptionMax: 500,
    queryMax: 100_000,
    parametersMax: 20_000,
} as const;

/** What the service learns about the sources: every registered one, and which of them the caller may use. */
export interface SavedQuerySourceView {
    name: string;
    language: string;
    /** The caller may use the source (its `requiredPermissions`). */
    usable: boolean;
}

/** An entry for the server's audit log (event `data_saved_query`); it never holds the query text. */
export interface SavedQueryAuditEntry {
    event: 'data_saved_query';
    userId: string;
    userName: string;
    metadata: { id: string; name: string; shared: boolean; action: 'create' | 'update' | 'delete' };
}

export interface SavedQueryServiceOptions {
    store: DataExplorerSavedQueryStore;
    /** Every registered source, each marked usable or not for the caller. */
    sources: (caller: DataExplorerCaller | undefined) => SavedQuerySourceView[];
    /** Where audit entries go, read on every write; absent: none. */
    audit?: () => ((entry: SavedQueryAuditEntry) => Promise<void>) | undefined;
}

/** A refusal the routes answer with `status` (`{ error, errorCode? }`; a conflict also carries the current query). */
export class SavedQueryError extends Error {
    /** Always set: the one the failure names, else the one its status stands for (400 `invalid_argument`, 403 `forbidden`, 404 `not_found`, 409 `conflict`). */
    readonly errorCode: string;
    constructor(
        readonly status: 400 | 403 | 404 | 409,
        message: string,
        errorCode?: string,
        readonly current?: SavedQuery,
    ) {
        super(message);
        this.errorCode = errorCode ?? (status === 400 ? 'invalid_argument' : status === 403 ? 'forbidden' : status === 404 ? 'not_found' : 'conflict');
    }
}

const notFound = () => new SavedQueryError(404, 'Unknown saved query.');
const forbidden = (what: string) => new SavedQueryError(403, `forbidden: ${what} needs permission ${DATA_MANAGE_PERMISSION}`, 'forbidden');
const bad = (message: string) => new SavedQueryError(400, message);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Whether the caller holds `data:manage` (everyone on an open server). */
export function canManageSavedQueries(caller: DataExplorerCaller | undefined): boolean {
    return !caller?.hasPermission || caller.hasPermission(DATA_MANAGE_PERMISSION);
}

/** The owner id of a caller; an open server has none. */
export const ANONYMOUS_OWNER = 'anonymous';

/** A client's list request, already read from the query string. */
export interface SavedQueryListRequest {
    source?: string;
    q?: string;
    scope: SavedQueryScope;
    page: number;
    size: number;
}

/**
 * The rules of saved queries, apart from HTTP: who sees which query, who may write, validation and versions. The store
 * only holds the records.
 */
export class SavedQueryService {
    constructor(private readonly options: SavedQueryServiceOptions) {}

    get store(): DataExplorerSavedQueryStore {
        return this.options.store;
    }

    private visibility(caller: DataExplorerCaller | undefined, views: SavedQuerySourceView[]): SavedQueryVisibility {
        const usable = views.filter((s) => s.usable);
        return {
            userId: caller?.userId ?? ANONYMOUS_OWNER,
            manage: canManageSavedQueries(caller),
            sources: usable.map((s) => s.name),
            knownSources: views.map((s) => s.name),
            languages: [...new Set(usable.map((s) => s.language))],
        };
    }

    async list(caller: DataExplorerCaller | undefined, request: SavedQueryListRequest): Promise<{ items: SavedQuery[]; total: number }> {
        const views = this.options.sources(caller);
        const narrowed = request.source !== undefined ? views.find((s) => s.name === request.source) : undefined;
        const filter: SavedQueryFilter = {
            ...this.visibility(caller, views),
            ...(request.source !== undefined ? { source: request.source, ...(narrowed ? { sourceLanguage: narrowed.language } : {}) } : {}),
            ...(request.q ? { q: request.q.trim() } : {}),
            scope: request.scope,
            page: request.page,
            size: request.size,
        };
        return this.store.list(filter);
    }

    /** The query when the caller may see it; else 404 (never 403: a hidden query does not exist for the caller). */
    private async visible(caller: DataExplorerCaller | undefined, id: string): Promise<{ record: SavedQuery; views: SavedQuerySourceView[] }> {
        const record = await this.store.get(id);
        const views = this.options.sources(caller);
        if (!record || !visibleTo(record, this.visibility(caller, views))) throw notFound();
        return { record, views };
    }

    async get(caller: DataExplorerCaller | undefined, id: string): Promise<SavedQuery> {
        return (await this.visible(caller, id)).record;
    }

    async create(caller: DataExplorerCaller | undefined, body: unknown): Promise<SavedQuery> {
        const views = this.options.sources(caller);
        const input = this.readInput(body, views, undefined);
        if (input.shared && !canManageSavedQueries(caller)) throw forbidden('sharing a saved query');
        const owner = { id: caller?.userId ?? ANONYMOUS_OWNER, name: caller?.userName ?? '' };
        if ((await this.store.countByOwner(owner.id)) >= SAVED_QUERY_LIMITS.maxPerOwner) {
            throw bad(`You can keep at most ${SAVED_QUERY_LIMITS.maxPerOwner} saved queries; delete some first.`);
        }
        const created = await this.store.create(input, owner);
        this.audit(caller, created, 'create');
        return created;
    }

    async update(caller: DataExplorerCaller | undefined, id: string, body: unknown): Promise<SavedQuery> {
        const { record, views } = await this.visible(caller, id);
        const manage = canManageSavedQueries(caller);
        // A private query is its owner's (it is visible to nobody else); a shared one is changed by managers only
        if (record.shared && !manage) throw forbidden('changing a shared saved query');
        if (!isRecord(body)) throw bad('The request body must be a JSON object.');
        const input = this.readInput(body, views, record);
        if (input.shared !== record.shared && !manage) throw forbidden('sharing or unsharing a saved query');
        const version = body.version;
        if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) throw bad('"version" is required and must be a whole number from 1.');
        const result = await this.store.update(id, input, version);
        if (!result.ok) {
            if (result.reason === 'missing') throw notFound();
            // The current state goes back only if the caller may still see it (it may have been made private since)
            if (!visibleTo(result.current, this.visibility(caller, views))) throw notFound();
            throw new SavedQueryError(409, 'The saved query was changed by someone else.', 'version_conflict', result.current);
        }
        this.audit(caller, result.query, 'update');
        return result.query;
    }

    async remove(caller: DataExplorerCaller | undefined, id: string): Promise<void> {
        const { record } = await this.visible(caller, id);
        if (record.shared && !canManageSavedQueries(caller)) throw forbidden('deleting a shared saved query');
        if (!(await this.store.delete(id))) throw notFound();
        this.audit(caller, record, 'delete');
    }

    /**
     * The fields of a create or an update body, checked. `current` is the stored query on an update: a source it
     * already has and that no longer exists stays as it is, so a manager can still edit the orphan.
     */
    private readInput(body: unknown, views: SavedQuerySourceView[], current: SavedQuery | undefined): SavedQueryInput {
        if (!isRecord(body)) throw bad('The request body must be a JSON object.');
        const L = SAVED_QUERY_LIMITS;

        if (typeof body.name !== 'string') throw bad('"name" is required.');
        const name = body.name.trim();
        if (name.length < 1 || name.length > L.nameMax) throw bad(`"name" must be 1 to ${L.nameMax} characters.`);

        let description = '';
        if (body.description !== undefined && body.description !== null) {
            if (typeof body.description !== 'string') throw bad('"description" must be a string.');
            if (body.description.length > L.descriptionMax) throw bad(`"description" must be at most ${L.descriptionMax} characters.`);
            description = body.description;
        }

        if (typeof body.query !== 'string' || body.query.trim() === '') throw bad('"query" is required.');
        if (body.query.length > L.queryMax) throw bad(`"query" must be at most ${L.queryMax} characters.`);

        let parameters: Record<string, unknown> | undefined;
        if (body.parameters !== undefined && body.parameters !== null) {
            if (!isRecord(body.parameters)) throw bad('"parameters" must be an object.');
            if (JSON.stringify(body.parameters).length > L.parametersMax) throw bad(`"parameters" must be at most ${L.parametersMax} characters of JSON.`);
            parameters = body.parameters;
        }

        let shared = current?.shared ?? false;
        if (body.shared !== undefined && body.shared !== null) {
            if (typeof body.shared !== 'boolean') throw bad('"shared" must be true or false.');
            shared = body.shared;
        }

        if (body.source !== undefined && body.source !== null && typeof body.source !== 'string') throw bad('"source" must be a source name or null.');
        const sourceName = typeof body.source === 'string' && body.source !== '' ? body.source : null;
        let source: string | null = sourceName;
        let language: string;
        if (sourceName !== null) {
            const view = views.find((s) => s.name === sourceName);
            if (view?.usable) language = view.language;
            else if (!view && current && current.source === sourceName) language = current.language;
            else throw bad(`"source" is not a source you may use: ${sourceName}.`);
        } else {
            source = null;
            if (typeof body.language !== 'string' || body.language === '') throw bad('"language" is required when "source" is null.');
            if (!views.some((s) => s.language === body.language)) throw bad(`"language" must be the language of one of the server's sources: ${[...new Set(views.map((s) => s.language))].join(', ') || 'none'}.`);
            language = body.language;
        }

        return { name, description, source, language, query: body.query, ...(parameters ? { parameters } : {}), shared };
    }

    /** Writes the audit entry (never awaited, never throws, never holds the query text). */
    private audit(caller: DataExplorerCaller | undefined, query: SavedQuery, action: 'create' | 'update' | 'delete'): void {
        const sink = this.options.audit?.();
        if (!sink) return;
        try {
            sink({
                event: 'data_saved_query',
                userId: caller?.userId ?? '',
                userName: caller?.userName ?? 'anonymous',
                metadata: { id: query.id, name: query.name, shared: query.shared, action },
            }).catch(() => undefined);
        } catch {
            // an audit sink that throws does not fail the write
        }
    }
}

