/**
 * Config providers: the server's configuration, read and changed through providers that the
 * server, its plugins and the host application register. The same contract and JSON in the
 * Node, .NET and Python servers (qodalis-console#61).
 */
import type {
    QdConfigChoice,
    QdConfigChoicesDeclaration,
    QdConfigConnectionDeclaration,
    QdConfigItems,
    QdConfigVisibleWhen,
} from './config-choices';

/** The type of a setting; it decides the input the Console shows and how a value is validated. */
export type QdConfigEntryType = 'string' | 'number' | 'boolean' | 'string[]' | 'enum' | 'secret' | 'json' | 'duration' | 'url' | 'connection';

/** Every entry type, in the order of {@link QdConfigEntryType}. */
export const QD_CONFIG_ENTRY_TYPES: readonly QdConfigEntryType[] = ['string', 'number', 'boolean', 'string[]', 'enum', 'secret', 'json', 'duration', 'url', 'connection'];

/**
 * Where a setting's current value comes from: its `default`, a configuration `file`, an
 * `environment` variable, the `database`, a change made at `runtime` (kept in memory), or the
 * host's `code` (the options a plugin was added with: `builder.addPlugin(entry, options)`).
 */
export type QdConfigSource = 'default' | 'file' | 'environment' | 'database' | 'runtime' | 'code';

/**
 * Who decided a setting's current value, for the Console: the host's `code` (a plugin's code options, an
 * environment variable), a saved `setting` (config API, `config set`, the Console), or the `default`. A saved
 * setting wins over the code's value, which wins over the default.
 */
export type QdConfigOrigin = 'code' | 'setting' | 'default';

/** The origin of an entry that does not state one: from its `source`. */
export function qdConfigOriginOf(source: QdConfigSource | undefined): QdConfigOrigin {
    if (!source || source === 'default') return 'default';
    if (source === 'code' || source === 'environment') return 'code';
    return 'setting';
}

/**
 * What kind of store keeps the writable settings: in `memory` (lost on restart), a JSON `file`,
 * a `database`, `redis`, or a `custom` store.
 */
export type QdConfigStoreKind = 'memory' | 'file' | 'database' | 'redis' | 'custom';

/**
 * Where changes are saved: what a store says about itself (`IQdConfigStore.describe`), as each
 * stored provider's `store` and the top-level `defaultStore` of `GET /api/v1/qd/config`.
 * `detail` names the file (relative to the app), the database and table, or the Redis host and
 * key prefix, never credentials or a connection string.
 */
export interface QdConfigStoreDescription {
    kind: QdConfigStoreKind;
    /** `In memory`, `JSON file`, `Database`, ... */
    title: string;
    /** `qd-demo-config.json`, `PostgreSQL database qd, table QdConfig`, `cache:6379/0, prefix qd:config`; `''` when nothing to add. */
    detail: string;
    /** Changes are kept across restarts. */
    persistent: boolean;
}

/**
 * Where a provider's settings come from: `store` (changes are saved to its config store, the
 * provider view's `store`),
 * `runtime` (the running process), `options` (the options the server was created with),
 * `environment` (environment variables), `configuration` (the host's configuration, such as
 * .NET's IConfiguration) or `custom`.
 */
export type QdConfigStorageKind = 'store' | 'runtime' | 'options' | 'environment' | 'configuration' | 'custom';

/** Where a provider reads its settings from and saves changes to (`storage` of a provider view). */
export interface QdConfigProviderStorage {
    kind: QdConfigStorageKind;
    description: string;
    /** The origins in the order they apply (later ones override earlier ones): `Server options`, `appsettings.json`, ...; `[]` when none. */
    sources?: string[];
}

/** A setting's value: JSON (a `secret` is a string, a `duration` a string such as `30m`). */
export type QdConfigValue = string | number | boolean | string[] | null | unknown[] | { [key: string]: unknown };

/** Validation rules of a setting (checked by the server on every change). */
export interface QdConfigValidation {
    /** `number`/`duration` (milliseconds): the smallest value; `string`/`secret`/`url`: the shortest length; `string[]`: the fewest items. */
    min?: number;
    /** Same as `min`, the largest. */
    max?: number;
    /** A regular expression (JavaScript / .NET / Python compatible) the value must match; each item of a `string[]`. */
    pattern?: string;
    /** The allowed values of an `enum`, or of each item of a `string[]` / `string`. */
    options?: string[];
    /** The value may not be empty (`null`, `''` or `[]`). */
    required?: boolean;
}

/**
 * One setting, as a provider describes it. The server fills the defaults (`label` = `key`,
 * `description` = `''`, `source` = `default`, `mutable` / `requiresRestart` / `sensitive` = false)
 * and never returns the value or default of a `sensitive` entry (every `secret` is sensitive):
 * it answers `value: null` and `isSet`.
 */
export interface QdConfigEntry {
    key: string;
    label?: string;
    description?: string;
    type: QdConfigEntryType;
    /** The current value. Providers may leave a secret's value out and set `isSet` instead. */
    value?: QdConfigValue;
    /** The value the setting has when nothing sets it (`null` when none). */
    default?: QdConfigValue;
    source?: QdConfigSource;
    /** Who decided the value (default: from `source`, {@link qdConfigOriginOf}). */
    origin?: QdConfigOrigin;
    /** The setting can be changed (`PATCH`, `config set`, `config_set`). */
    mutable?: boolean;
    /** A change takes effect only after the server restarts. */
    requiresRestart?: boolean;
    /** The value is never returned (always true for a `secret`). */
    sensitive?: boolean;
    /** For a sensitive entry whose `value` the provider leaves out: whether one is set. */
    isSet?: boolean;
    validation?: QdConfigValidation;
    /** A plugin needs a value to run (without one it loads as `needs-configuration`). */
    required?: boolean;
    /** A hint for a richer input: `tags`, `cron`, `code`, `origins`, `textarea`, ... */
    editor?: string;
    /** A secret setting that points at a shared secret of the vault (`secret://<name>`): its name. Never set for a managed one. */
    secretRef?: string;
    /** Form hints, carried as declared (a setting that declares none returns none of these keys). */
    choices?: QdConfigChoicesDeclaration;
    connection?: QdConfigConnectionDeclaration;
    placeholder?: string;
    unit?: string;
    group?: string;
    advanced?: boolean;
    visibleWhen?: QdConfigVisibleWhen;
    items?: QdConfigItems;
}

/** What a secret setting is written with to point it at a shared secret of the vault: `{ "secretRef": "<name>" }`. */
export interface QdConfigSecretRefValue {
    secretRef: string;
}

/** The setting that reads a secret; `probe` asks only whether the reference resolves (a status check, not a use). */
export interface QdConfigSecretContext {
    provider: string;
    section: string;
    key: string;
    probe?: boolean;
}

/**
 * How a stored provider keeps its `secret` settings in the vault (the server sets it once the vault exists, see
 * `QdStoredConfigProvider.setSecretResolver`): the config store holds `secret://<name>`, never the value.
 */
export interface QdConfigSecretResolver {
    /**
     * The value a stored string stands for: a reference gives the secret's value (undefined when missing or unreadable), anything else itself.
     * `setting` says which setting reads it, so the vault counts the use as `setting:<provider>/<section>/<key>` and applies access rules to it;
     * a resolver written for the old signature ignores it.
     */
    resolve(stored: string, setting?: QdConfigSecretContext): string | undefined;
    /**
     * What the config store keeps for a write: a literal goes into the vault as the managed secret `config:<provider>:<section>:<key>` (the
     * reference to it is returned; the literal itself where the vault cannot take it), `{ secretRef }` gives the reference to that shared
     * secret, `null` or `''` deletes the managed secret and gives `null` / `''`.
     */
    store(provider: string, section: string, key: string, value: string | QdConfigSecretRefValue | null): Promise<string | null>;
    /**
     * The reason a setting may not point at this secret (missing, unreadable, managed, owned by a plugin), or undefined. With the context of the person who saves
     * it, they must also be allowed to use the secret, and anyone who is not an administrator is told one message for every refusal.
     */
    check(name: string, context?: QdConfigContext): string | undefined;
}

/** A group of settings of a provider, changed together (one version). */
export interface QdConfigSection {
    /** Unique within the provider: letters, digits, `_` and `-`. */
    id: string;
    title?: string;
    description?: string;
    entries: QdConfigEntry[];
    /** The section's version (an opaque string): a change made against an older one gets 409. Writable sections only. */
    version?: string;
    /** Keys not in `entries` may be added (and removed with `null`): a free key/value section such as `custom`. */
    allowCustomKeys?: boolean;
}

/** Who reads or changes the configuration, and what they may do. */
export interface QdConfigContext {
    /** The signed-in caller; undefined on a server without authentication. */
    caller?: { userId?: string; userName?: string; permissions?: readonly string[]; groups?: readonly string[]; tokenId?: string };
    /** True when the caller holds the permission (always true on a server without authentication). */
    hasPermission(permission: string): boolean;
    /** Where the request comes from: the HTTP API, the terminal (`config` command) or MCP. */
    via?: 'api' | 'terminal' | 'mcp';
}

/**
 * A config provider: a named group of sections. Read-only unless it also implements
 * {@link IQdConfigWriter}. Registered with `builder.addConfigProvider(...)`, through a module's
 * `configProviders`, or by a plugin result's `configProviders` (`mountPlugin`).
 */
export interface IQdConfigProvider {
    /** Unique: lower-case letters, digits, `_` and `-` (`cors`, `my-app`). */
    readonly id: string;
    /**
     * Other ids that find the provider:
     * config requests, `config get|set|reset`, MCP and the host's store set for an old id resolve to it. Views and
     * events carry `id`.
     */
    readonly aliases?: readonly string[];
    readonly title: string;
    readonly description?: string;
    /** Sort order of the providers (ascending, then by id); default 100. */
    readonly order?: number;
    /** A permission needed, besides `config:read` / `config:write`, to see or change this provider. */
    readonly requiredPermission?: string;
    /**
     * Where its settings come from. Without it a writer is described as `custom` "Saved by the
     * provider", a read-only provider as `custom` "Read by the provider".
     */
    readonly storage?: QdConfigProviderStorage;
    getSections(context: QdConfigContext): QdConfigSection[] | Promise<QdConfigSection[]>;
}

/** Per-key errors: the key's message (`{ "maxAge": "must be at least 1m" }`). */
export type QdConfigErrors = Record<string, string>;

/** What a writer's `update` did. */
export interface QdConfigUpdateResult {
    /** The keys changed (or reset), in the order given. */
    applied: string[];
    /** True when one of them takes effect only after a restart. */
    requiresRestart: boolean;
    /** The section's new version. */
    version: string;
}

/**
 * The write side of a provider. The server checks the permissions, that each key exists and is
 * mutable, and its type and validation rules before calling `validate`, then `update`.
 * A `null` value resets the setting to its default (a secret: clears it).
 */
export interface IQdConfigWriter {
    /** Further checks (e.g. between keys); per-key errors, empty when valid. */
    validate(sectionId: string, changes: Record<string, QdConfigValue>, context: QdConfigContext): QdConfigErrors | Promise<QdConfigErrors>;
    /**
     * Applies the changes. Throws {@link QdConfigConflictError} when `expectedVersion` is given
     * and is not the section's current version, {@link QdConfigValidationError} for late errors.
     */
    update(
        sectionId: string,
        changes: Record<string, QdConfigValue>,
        expectedVersion: string | undefined,
        context: QdConfigContext,
    ): Promise<QdConfigUpdateResult>;
}

/** True for a provider that can also write ({@link IQdConfigWriter}). */
export function isQdConfigWriter(provider: unknown): provider is IQdConfigProvider & IQdConfigWriter {
    const p = provider as Partial<IQdConfigWriter> | undefined;
    return !!p && typeof p.validate === 'function' && typeof p.update === 'function';
}

/** The section changed since `expectedVersion` (HTTP 409). */
export class QdConfigConflictError extends Error {
    constructor(readonly currentVersion: string) {
        super('version conflict');
        this.name = 'QdConfigConflictError';
    }
}

/** Per-key validation errors found while updating (HTTP 400). */
export class QdConfigValidationError extends Error {
    constructor(readonly errors: QdConfigErrors) {
        super('validation failed');
        this.name = 'QdConfigValidationError';
    }
}

/** The permissions of config providers. */
export const QdConfigPermissions = {
    /** See the providers, their sections and settings (secrets stay hidden). */
    Read: 'config:read',
    /** Change settings. */
    Write: 'config:write',
} as const;

/** The event published after every change (audience `config:read`). */
export const QD_CONFIG_CHANGED_EVENT = 'config:changed';

/** The audit event written for every change. */
export const QD_CONFIG_AUDIT_EVENT = 'config.update';

/** How a masked secret appears in audit entries. */
export const QD_CONFIG_SECRET_MASK = '***';

/** Provider ids: `cors`, `my-app`. */
export const QD_CONFIG_PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Section ids and setting keys: letters, digits, `_`, `-` and `.` (`allowedOrigins`, `rate.limit`). */
export const QD_CONFIG_KEY = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

// ---------------------------------------------------------------- the JSON the server returns

/** An entry as the API returns it: every field present (`validation`, `editor`, `isSet` when relevant). */
export interface QdConfigEntryView {
    key: string;
    label: string;
    description: string;
    type: QdConfigEntryType;
    /** `null` for a sensitive entry. */
    value: QdConfigValue;
    /** `null` for a sensitive entry. */
    default: QdConfigValue;
    source: QdConfigSource;
    /** `code`, `setting` or `default`: who decided the value (a secret's too, its value never returned). */
    origin: QdConfigOrigin;
    mutable: boolean;
    requiresRestart: boolean;
    sensitive: boolean;
    /** Sensitive entries only. */
    isSet?: boolean;
    validation?: QdConfigValidation;
    /** Present (true) when a plugin needs a value to run. */
    required?: boolean;
    editor?: string;
    /** A secret setting that points at a shared secret: its name. */
    secretRef?: string;
    /** A `connection` setting: what its value stands for now (`null`: no connection, or none known). */
    resolved?: { name: string; type: string; isDefault: boolean } | null;
    /** Form hints, carried as declared (a setting that declares none returns none of these keys). */
    choices?: QdConfigChoicesDeclaration;
    connection?: QdConfigConnectionDeclaration;
    placeholder?: string;
    unit?: string;
    group?: string;
    advanced?: boolean;
    visibleWhen?: QdConfigVisibleWhen;
    items?: QdConfigItems;
}

/** A section as the API returns it. */
export interface QdConfigSectionView {
    id: string;
    title: string;
    description: string;
    /** True when an entry is mutable or keys may be added. */
    mutable: boolean;
    /** The version to send back with a change; `null` for a read-only section. */
    version: string | null;
    allowCustomKeys: boolean;
    entries: QdConfigEntryView[];
}

/** A provider as the API returns it (`GET /api/v1/qd/config[/{provider}]`). */
export interface QdConfigProviderView {
    id: string;
    title: string;
    description: string;
    order: number;
    /** True when the provider implements the writer and the caller may change settings. */
    writable: boolean;
    /** Where its settings come from (`sources` always present). */
    storage: Required<QdConfigProviderStorage>;
    /**
     * The store its changes are saved to (providers whose storage is `store`: every
     * `QdStoredConfigProvider`); each provider may have its own. Absent for other providers.
     */
    store?: QdConfigStoreDescription;
    sections: QdConfigSectionView[];
}

/**
 * The body of `GET /api/v1/qd/config`: the store providers use unless they have their own
 * (`defaultStore`), and the providers, each stored one with its `store`.
 */
export interface QdConfigListView {
    defaultStore: QdConfigStoreDescription;
    providers: QdConfigProviderView[];
}

/** The body of `PATCH /api/v1/qd/config/{provider}/{section}`. */
export interface QdConfigUpdateRequest {
    /** Key to new value; `null` resets to the default (clears a secret). */
    changes: Record<string, QdConfigValue>;
    /** The section's version the change is based on; a stale one gets 409. Optional: without it the change always applies. */
    version?: string;
}

/** The answer to a successful change. */
export interface QdConfigUpdateResponse extends QdConfigUpdateResult {
    provider: string;
    /** The section as it is now. */
    section: QdConfigSectionView;
}

/**
 * A refused read or change, as the API answers it: `status` is the HTTP status and the body is
 * `{ error, errors?, version? }` (`errors`: per-key messages on 400; `version`: the current
 * version on 409).
 */
export class QdConfigError extends Error {
    constructor(
        readonly status: 400 | 403 | 404 | 409 | 503,
        message: string,
        readonly errors?: QdConfigErrors,
        readonly version?: string,
        /** A stable machine-readable code (`store_unavailable`), next to the message. */
        readonly code?: string,
    ) {
        super(message);
        this.name = 'QdConfigError';
    }

    toJSON(): { error: string; code?: string; errors?: QdConfigErrors; version?: string } {
        return {
            error: this.message,
            ...(this.code ? { code: this.code } : {}),
            ...(this.errors ? { errors: this.errors } : {}),
            ...(this.version !== undefined ? { version: this.version } : {}),
        };
    }
}

/** The store behind a provider cannot be reached (a Redis or a database that is down or does not answer in time): the API answers 503 `{ error, code: 'store_unavailable' }`, not a server error (contract 40). */
export class QdConfigStoreUnavailableError extends QdConfigError {
    constructor(message: string) {
        super(503, message, undefined, undefined, 'store_unavailable');
        this.name = 'QdConfigError';
    }
}

/** True for a {@link QdConfigError} (duck-typed: plugins may hold another copy of this package). */
export function isQdConfigError(err: unknown): err is QdConfigError {
    const e = err as Partial<QdConfigError> | undefined;
    return !!e && e.name === 'QdConfigError' && typeof e.status === 'number' && typeof e.toJSON === 'function';
}

/**
 * The server's configuration service (`builder.config` of the Node server): the providers,
 * filtered by permission, with secrets masked; changes validated, audited and published.
 * The admin plugin serves it over HTTP; the `config` command and the MCP tools use it too.
 */
export interface IQdConfigService {
    /** The providers the caller may see (`config:read` and each one's `requiredPermission`), sorted. Throws 403 without `config:read`. */
    list(context: QdConfigContext): Promise<QdConfigProviderView[]>;
    /** The store providers use unless they have their own (its own description). */
    describeDefaultStore(): QdConfigStoreDescription;
    /** One provider. Throws {@link QdConfigError} 403 / 404. */
    get(providerId: string, context: QdConfigContext): Promise<QdConfigProviderView>;
    /** Changes a section. Throws {@link QdConfigError} 400 / 403 / 404 / 409, or 503 `store_unavailable` when the store cannot be reached. */
    update(providerId: string, sectionId: string, request: QdConfigUpdateRequest, context: QdConfigContext): Promise<QdConfigUpdateResponse>;
    /** The options of a choice provider for the caller (`config:read`): at most 200, filtered by `q`, with how many matched. Throws {@link QdConfigError} 403 / 404 `unknown_choice_provider`. */
    choices?(providerId: string, request: { q?: string; params: Record<string, string> }, context: QdConfigContext): Promise<{ items: QdConfigChoice[]; total: number }>;
}

/**
 * `resource:action` permission matching: a `*` as the last segment matches that level and
 * everything below (`*`, `config:*`); a `*` elsewhere matches one segment. Case-insensitive.
 */
export function qdPermissionMatches(granted: string, required: string): boolean {
    const g = granted.trim().toLowerCase().split(':');
    const r = required.trim().toLowerCase().split(':');
    for (let i = 0; i < g.length; i++) {
        if (g[i] === '*' && i === g.length - 1) return true;
        if (i >= r.length || (g[i] !== '*' && g[i] !== r[i])) return false;
    }
    return g.length === r.length;
}

/** True when one of `granted` matches `required` ({@link qdPermissionMatches}). */
export function hasQdPermission(granted: readonly string[] | undefined, required: string): boolean {
    return !!granted?.some((p) => typeof p === 'string' && qdPermissionMatches(p, required));
}

/**
 * The context of a caller with these permissions; without a caller (a server without
 * authentication) every permission is granted.
 */
export function qdConfigContext(
    caller: { userId?: string; userName?: string; permissions?: readonly string[] } | undefined,
    via?: QdConfigContext['via'],
): QdConfigContext {
    return {
        ...(caller ? { caller } : {}),
        ...(via ? { via } : {}),
        hasPermission: (permission) => !caller || hasQdPermission(caller.permissions, permission),
    };
}
