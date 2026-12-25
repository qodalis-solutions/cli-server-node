/**
 * Server health: the app's own info, the outside services it depends on and the items that need
 * attention. The same JSON contract on the .NET, Node and Python servers (camelCase).
 */

/** `GET /api/v1/qcli/status` -> `app`: what the host says about itself (null when not set) and when the process started. */
export interface CliAppInfo {
    name: string | null;
    version: string | null;
    /** ISO 8601, when the app was built. */
    builtAt: string | null;
    /** ISO 8601, the process start (the same value as the status' `startedAt`). */
    startedAt: string;
}

/** The host's option: `createCliServer({ app: { name, version, builtAt } })`. Environment fallbacks: `QCLI_APP_VERSION`, `QCLI_APP_BUILT_AT`. */
export interface CliAppOptions {
    name?: string;
    version?: string;
    /** ISO 8601 text or a Date. */
    builtAt?: string | Date;
}

/** The state of an outside service: `failing` when the last report was a failure, `unknown` before any report. */
export type CliServiceState = 'ok' | 'failing' | 'unknown';

/** One outside service as `GET /api/v1/qcli/status/services` lists it. */
export interface CliServiceHealthEntry {
    id: string;
    name: string;
    description: string | null;
    state: CliServiceState;
    /** ISO 8601. */
    lastOkAt: string | null;
    /** ISO 8601. */
    lastFailureAt: string | null;
    /** The last failure's error, cut to 500 characters. */
    lastError: string | null;
    failuresInRow: number;
    /** ISO 8601: when the entry entered its current state (registered, for `unknown`). */
    since: string;
    /** Reports in the last 24 hours (hourly buckets). */
    checks24h: number;
    failures24h: number;
}

/** The longest `lastError`. */
export const SERVICE_ERROR_MAX_LENGTH = 500;

/** The registry of the outside services the host depends on (mail, Telegram, push, stores, ...): in memory, per process. */
export interface ICliServiceHealth {
    /** Declares a service; optional, reporting an unknown id registers it with name = id. Registering again updates name and description. */
    register(id: string, name: string, description?: string): void;
    reportOk(id: string): void;
    reportFailure(id: string, error: unknown): void;
    /** The services, failing first, then by name. */
    list(): CliServiceHealthEntry[];
    get(id: string): CliServiceHealthEntry | undefined;
}

/** How serious an item is. */
export type CliAttentionLevel = 'error' | 'warning';

/** One thing that needs attention (`GET /api/v1/qcli/attention`). */
export interface CliAttentionItem {
    /** Stable between calls. */
    id: string;
    level: CliAttentionLevel;
    title: string;
    detail?: string;
    count?: number;
    /** ISO 8601. */
    time?: string;
    /** A link the client may open: a Console path starting with `/`, or an absolute URL. */
    path?: string;
    /** The contributor's name; filled with the provider's `name` when the item leaves it out. */
    source: string;
}

/** An item as a provider returns it (`source` optional). */
export type CliAttentionItemInput = Omit<CliAttentionItem, 'source'> & { source?: string };

/** A contributor of "needs attention" items; plugins register theirs with `attention.register(provider)`. */
export interface ICliAttentionProvider {
    /** The contributor's name, the `source` of its items (`jobs`, `services`, ...). */
    readonly name: string;
    getAsync(signal?: AbortSignal): Promise<ReadonlyArray<CliAttentionItemInput>> | ReadonlyArray<CliAttentionItemInput>;
}

/** The answer of `GET /api/v1/qcli/attention`. */
export interface CliAttentionResult {
    items: CliAttentionItem[];
    /** ISO 8601. */
    generatedAt: string;
}

/** Collects the items of every registered contributor. */
export interface ICliAttentionService {
    register(provider: ICliAttentionProvider): void;
    /** The items now (cached for 30 seconds per process; `force` skips the cache). */
    collectAsync(force?: boolean): Promise<CliAttentionResult>;
}
