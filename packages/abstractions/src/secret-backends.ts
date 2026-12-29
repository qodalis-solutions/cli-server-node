/** External secret backends (spec 1b.8): a vault kept somewhere else, attached to a folder of the server's vault by a mount. */
import type { CliConfigSettingDefinition } from './config/stored-config-provider';
import type { CliConfigValue } from './config/config-types';
import type { CliSecretType } from './secrets';

/** The core service id of the mounts service. */
export const CLI_SECRET_MOUNTS_SERVICE = 'secrets.mounts';

/** What a backend can do. `list: false` is a backend that cannot enumerate (its mount then lists nothing). */
export interface CliSecretBackendCapabilities {
    /** `put` and `delete` exist (the mount still has to be configured writable). */
    write: boolean;
    /** `versions` and `getVersion` exist. */
    versions: boolean;
    list: boolean;
}

/** A secret a backend holds, as `list` or `get` answers: the content as the vault holds it (a `value` for `text`, `fields` for the other types). */
export interface CliSecretBackendItem {
    /** The backend's own name (a path with `/`, any characters); the mount maps it to a vault name. */
    name: string;
    type?: CliSecretType;
    value?: string;
    fields?: Record<string, unknown>;
    /** The backend's version of it. */
    version?: number;
    createdAt?: string;
    updatedAt?: string;
    expiresAt?: string;
    description?: string;
}

/** One version a backend keeps of a secret: never a value. */
export interface CliSecretBackendVersion {
    version: number;
    createdAt?: string;
    createdBy?: string;
    current?: boolean;
    deleted?: boolean;
}

/** What a backend's client answers to `health`. A message never holds a credential. */
export interface CliSecretBackendHealth {
    ok: boolean;
    message?: string;
    /** The backend's own version, when it tells. */
    serverVersion?: string;
}

/** A backend connected with the settings of one mount. Calls reject with an `Error` whose message holds no credential. */
export interface CliSecretBackendClient {
    health(): Promise<CliSecretBackendHealth>;
    /** Everything under `prefix` (`''`: everything), nested folders included, each with its content (the mount keeps them all in memory). */
    list(prefix: string): Promise<CliSecretBackendItem[]>;
    /** One secret, or undefined when the backend has none of that name. */
    get(name: string): Promise<CliSecretBackendItem | undefined>;
    put?(name: string, item: { type: CliSecretType; value?: string; fields?: Record<string, unknown> }): Promise<void>;
    delete?(name: string): Promise<boolean>;
    versions?(name: string): Promise<CliSecretBackendVersion[]>;
    getVersion?(name: string, version: number): Promise<CliSecretBackendItem | undefined>;
    /** Releases what the client holds (timers, sessions). */
    dispose?(): void | Promise<void>;
}

/** What a mount tells a backend when it connects. */
export interface CliSecretBackendContext {
    /** The mount's id. */
    mount: string;
    /** The mount may not write, whatever the backend can do. */
    readOnly: boolean;
    /** Calls longer than this fail (ms). */
    timeoutMs: number;
    logger: { debug(m: string): void; info(m: string): void; warn(m: string): void };
}

/** A kind of external vault (HashiCorp Vault, AWS Secrets Manager, Azure Key Vault): a form and a way to connect with what it holds. */
export interface ICliSecretBackend {
    id: string;
    title: string;
    description?: string;
    /** The form of a mount of this backend; a field of type `secret` is kept in the vault as a managed secret. */
    settings: CliConfigSettingDefinition[];
    capabilities: CliSecretBackendCapabilities;
    /** Connects with the settings (secrets resolved); does not call the backend yet. Throws on settings it cannot use. */
    connect(settings: Record<string, CliConfigValue>, context: CliSecretBackendContext): CliSecretBackendClient;
}

export type CliSecretMountOrigin = 'stored' | 'code' | 'plugin';
export const CLI_SECRET_MOUNT_STATES = ['pending', 'ok', 'stale', 'error'] as const;
/** `pending`: not read yet; `stale`: the last refresh failed and the last values are served; `error`: nothing is served. */
export type CliSecretMountState = (typeof CLI_SECRET_MOUNT_STATES)[number];

/** A mount as the store keeps it: the plain settings and, per secret field, whether it points at a shared secret (else it is the managed `mount:<id>:<key>`). */
export interface CliSecretMountRecord {
    /** The mount's id (letters, digits, `_`, `.`, `-`; the name of its managed secrets). */
    id: string;
    /** The folder of the vault the backend's secrets appear in (`vault/prod`). Mounts do not nest. */
    path: string;
    backend: string;
    description?: string;
    settings: Record<string, CliConfigValue>;
    secrets: Record<string, { secretRef?: string }>;
    /** How often the secrets are read again (default 300, at least 30). */
    refreshSeconds: number;
    /** After this long without a good refresh the values are no longer served (default 86400, at least 60). */
    maxStaleSeconds: number;
    /** Never write to the backend, even when it can. */
    readOnly: boolean;
    version: number;
    createdAt: string;
    updatedAt: string;
    lastTest?: { ok: boolean; at: string; message?: string };
}

/** The metadata the server keeps itself about a mounted secret (the dates and the description; never a value). Key: the vault name. */
export interface CliSecretMountMeta {
    description?: string;
    expiresAt?: string;
    rotateEveryDays?: number;
    onExpiry?: 'warn' | 'block';
    rotatedAt?: string;
}

/** Everything the mount store holds. */
export interface CliSecretMountDocument {
    items: CliSecretMountRecord[];
    meta: Record<string, CliSecretMountMeta>;
}

/** Where the mounts are kept: a JSON file in the data folder, or the server's shared settings store. A value from a backend is in neither. */
export interface ICliSecretMountStore {
    readonly shared: boolean;
    load(): Promise<CliSecretMountDocument>;
    putItem(record: CliSecretMountRecord, expectedVersion?: number): Promise<void>;
    deleteItem(id: string): Promise<boolean>;
    putMeta(name: string, meta: CliSecretMountMeta | null): Promise<void>;
}

/** Why a mount call failed (`code` is what the API answers with). */
export class CliSecretMountError extends Error {
    constructor(
        readonly code: 'invalid' | 'exists' | 'not_found' | 'read_only_origin' | 'version_conflict' | 'overlaps' | 'not_empty' | 'unavailable',
        message: string,
        readonly fields?: Record<string, string>,
    ) {
        super(message);
        this.name = 'CliSecretMountError';
    }
}

/** A mount as the API shows it: never a secret value. */
export interface CliSecretMountInfo {
    id: string;
    path: string;
    backend: string;
    backendTitle?: string;
    description?: string;
    origin: CliSecretMountOrigin;
    settings: Record<string, CliConfigValue>;
    secrets: Record<string, { isSet: boolean; secretRef?: string }>;
    refreshSeconds: number;
    maxStaleSeconds: number;
    /** What the mount allows: the backend can write and the mount is not read-only. */
    writable: boolean;
    readOnly: boolean;
    state: CliSecretMountState;
    /** The last good refresh. */
    lastRefreshAt?: string;
    /** The last try, good or not. */
    lastAttemptAt?: string;
    /** Why the last try failed (no credential in it). */
    lastError?: string;
    /** Secrets the mount holds / skipped (a name that does not map to a valid vault name, or a second one that maps to the same). */
    count: number;
    skipped: number;
    capabilities: CliSecretBackendCapabilities;
    version: number;
    createdAt: string;
    updatedAt: string;
    lastTest?: { ok: boolean; at: string; message?: string };
}
