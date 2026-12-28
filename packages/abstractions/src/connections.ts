/** Connections: named, typed ways to reach an outside system (a database, Redis, a broker), kept once and picked by name. */
import type { CliConfigValue } from './config/config-types';
import type { CliConfigSettingDefinition } from './config/stored-config-provider';

/** The core service id of the connections service. */
export const CLI_CONNECTIONS_SERVICE = 'connections';
/** The event that tells the other copies of a server a connection changed (`{ name, change, origin }`, never a value). */
export const CLI_CONNECTIONS_CHANGED_EVENT = 'connections:changed';
/** The managed secret that holds a secret field of a connection: `connection:<name>:<key>`. */
export function connectionSecretName(connection: string, key: string): string {
    return `connection:${connection}:${key}`;
}

/** A type: a form (its fields), the kind of system it reaches and a way to build the driver's connection string. */
export interface CliConnectionTypeDescriptor {
    id: string;
    title: string;
    /** `sql`, `redis`, `mongodb`, ... (a new string for a new kind). One default per kind. */
    kind: string;
    /** For `sql`: the dialect the `databases` plugin opens it with. */
    dialect?: string;
    /** The form; a field of type `secret` is kept in the vault. */
    fields: CliConfigSettingDefinition[];
    /** The connection string the server's own drivers take, from the settings with defaults and secrets resolved; undefined: none can be composed. */
    compose?(settings: Record<string, CliConfigValue>, context?: { dataDir?: string }): string | undefined;
    defaultPort?: number;
    /**
     * Rewrites the fields a person or an old setting submits before they are checked and stored (a patch: only the keys sent). A URL field that holds
     * `user:password@` gets them moved to the type's own fields, so a credential is never kept in a plain field.
     */
    normalize?(patch: Record<string, CliConfigValue | { secretRef: string }>): Record<string, CliConfigValue | { secretRef: string }>;
}

export type CliConnectionOrigin = 'stored' | 'code' | 'plugin';

/** A connection as the API shows it: never a secret value. */
export interface CliConnectionRecord {
    name: string;
    type: string;
    kind: string;
    description?: string;
    /** The plain fields, with the type's defaults filled in. */
    settings: Record<string, CliConfigValue>;
    /** Every secret field of the type: whether it holds a value and, when it points at a shared secret, which. */
    secrets: Record<string, { isSet: boolean; secretRef?: string }>;
    isDefault: boolean;
    origin: CliConnectionOrigin;
    /** Registered as a live object (no fields, no connection string). */
    opaque?: boolean;
    /** Grows with every change. */
    version: number;
    createdAt: string;
    updatedAt: string;
    lastTest?: { ok: boolean; at: string; message?: string };
}

/** What a consumer opens: secrets resolved, the connection string composed. */
export interface CliResolvedConnection {
    name: string;
    type: string;
    kind: string;
    settings: Record<string, CliConfigValue>;
    connectionString?: string;
    opaque?: boolean;
}

export interface CliConnectionTestResult {
    ok: boolean;
    /** `reachable`: only the host answered (no tester for the type). */
    level?: 'reachable';
    message?: string;
    serverVersion?: string;
    latencyMs: number;
}

/** Tries a connection with the driver; the core adds `latencyMs` when the tester leaves it out. */
export type CliConnectionTester = (connection: CliResolvedConnection) => Promise<Omit<CliConnectionTestResult, 'latencyMs'> & { latencyMs?: number }>;

export interface CliConnectionInput {
    name: string;
    type: string;
    description?: string;
    /** A secret field takes text, `{ secretRef }` (a shared secret) or null (cleared). */
    settings: Record<string, CliConfigValue | { secretRef: string } | null>;
    default?: boolean;
}

/** Where a connection is used. */
export interface CliConnectionUse {
    kind: 'setting' | 'source' | 'plugin';
    provider?: string;
    section?: string;
    key?: string;
    source?: string;
    plugin?: string;
    requiresRestart?: boolean;
    /** The setting is empty and only falls back to this connection as the default of its kind: it does not name it, so it never blocks deleting the connection. */
    implicit?: true;
}

export type CliConnectionChange = 'created' | 'updated' | 'deleted' | 'default';

export interface ICliConnections {
    types(): CliConnectionTypeDescriptor[];
    list(filter?: { page?: number; size?: number; q?: string; kind?: string; type?: string }): { items: CliConnectionRecord[]; total: number };
    get(name: string): CliConnectionRecord | undefined;
    defaultOf(kind: string): CliConnectionRecord | undefined;
    /** Synchronous. `''` or undefined: the default of the kind; `none`: nothing. */
    resolve(name?: string, options?: { kind?: string; types?: string[] }): CliResolvedConnection | undefined;
    create(input: CliConnectionInput): Promise<CliConnectionRecord>;
    update(name: string, input: Pick<CliConnectionInput, 'description' | 'settings'>, expectedVersion: number): Promise<{ record: CliConnectionRecord; restartNeeded: CliConnectionUse[] }>;
    delete(name: string, options?: { force?: boolean }): Promise<boolean>;
    setDefault(name: string): Promise<void>;
    test(target: string | { type: string; settings: CliConnectionInput['settings']; name?: string }): Promise<CliConnectionTestResult>;
    usedBy(name: string): CliConnectionUse[];
    addUsageProvider(provider: (name: string) => CliConnectionUse[]): () => void;
    /** A connection a host or plugin declares in code: kept in memory only, never written to the store. */
    registerExternal(record: {
        name: string;
        type: string;
        kind: string;
        origin: 'code' | 'plugin';
        opaque?: boolean;
        settings?: Record<string, CliConfigValue | { secretRef: string }>;
        default?: boolean;
        description?: string;
    }): void;
    onChange(listener: (name: string, change: CliConnectionChange) => void): () => void;
}

/** What a plugin gets: reads of the connections, and its own `connection` settings resolved. */
export interface CliPluginConnections extends Pick<ICliConnections, 'resolve' | 'get' | 'defaultOf' | 'onChange' | 'list' | 'registerExternal'> {
    /** The connection the plugin's `connection` setting names (the default of its kind when empty); undefined for none or an unknown setting. */
    forSetting(key: string, section?: string): CliResolvedConnection | undefined;
}

/** A connection as the store keeps it: the plain fields and, per secret field, whether it points at a shared secret (else it is the managed `connection:<name>:<key>`). */
export interface CliStoredConnection {
    name: string;
    type: string;
    kind: string;
    description?: string;
    settings: Record<string, CliConfigValue>;
    secrets: Record<string, { secretRef?: string }>;
    version: number;
    createdAt: string;
    updatedAt: string;
    lastTest?: { ok: boolean; at: string; message?: string };
}

/** Everything the store holds. */
export interface CliConnectionDocument {
    items: CliStoredConnection[];
    /** Kind to the name of its default stored connection. */
    defaults: Record<string, string>;
    /** Ids of the plugins whose settings were converted to connections. */
    upgraded: string[];
}

/** Where the records are kept (section 0 of the design: a JSON file, or the server's shared settings store). */
export interface ICliConnectionStore {
    /** True when several copies of a server see the same records. */
    readonly shared: boolean;
    load(): Promise<CliConnectionDocument>;
    /** `expectedVersion`: the version the stored record must have now (0: it must not exist); else {@link CliConnectionError} `version_conflict`. */
    putItem(record: CliStoredConnection, expectedVersion?: number): Promise<void>;
    deleteItem(name: string): Promise<boolean>;
    putDefaults(defaults: Record<string, string>): Promise<void>;
    putUpgraded(upgraded: string[]): Promise<void>;
}

/** Why a connections call failed (`code` is what the API answers with). */
export class CliConnectionError extends Error {
    constructor(
        readonly code: 'invalid' | 'exists' | 'not_found' | 'in_use' | 'read_only_origin' | 'default_in_code' | 'version_conflict',
        message: string,
        readonly extra: { fields?: Record<string, string>; usedBy?: CliConnectionUse[] } = {},
    ) {
        super(message);
        this.name = 'CliConnectionError';
    }
    get fields(): Record<string, string> | undefined {
        return this.extra.fields;
    }
    get usedBy(): CliConnectionUse[] | undefined {
        return this.extra.usedBy;
    }
}
