/** Data explorer sources managed at run time: a source type (what a provider plugin brings), a source record (what a person or the upgrade step stores) and where the records are kept. */
import type { CliConfigSettingDefinition } from './config/stored-config-provider';
import type { CliPluginContext } from './plugin-entry';
import type { CliConnectionTester, CliResolvedConnection } from './connections';
import { connectionTarget, describeConnectionError, preflightConnection } from './connection-errors';
import type { IDataExplorerProvider } from './data-explorer-provider';
import type {
    DataExplorerDialect,
    DataExplorerKind,
    DataExplorerLanguage,
    DataExplorerMaskingMode,
    DataExplorerOutputFormat,
    DataExplorerTemplate,
    DataExplorerTerms,
} from './data-explorer-types';

/** The core service id under which the stored sources are shared (the upgrade step of a provider plugin converts its old source through it). */
export const DATA_EXPLORER_SOURCES_SERVICE = 'data-explorer.sources';

/** Where a source comes from: made in the Console or the `data` command, declared in code, or registered by a plugin from its own settings. */
export type DataExplorerSourceOrigin = 'stored' | 'code' | 'plugin';

/** What a provider plugin registers: a way to open a source on a connection of one of `connectionTypes`. */
export interface DataExplorerSourceType {
    /** The id (`postgres`, `mongodb`). */
    type: string;
    title: string;
    /** The connection types this type can open. */
    connectionTypes: string[];
    language: DataExplorerLanguage;
    dialect?: DataExplorerDialect;
    kind?: DataExplorerKind;
    defaultOutputFormat: DataExplorerOutputFormat;
    terms?: DataExplorerTerms;
    templates?: DataExplorerTemplate[];
    /** The type's own settings for the source form (the same definitions plugin settings use). */
    settings?: CliConfigSettingDefinition[];
    /** Builds the provider for a source on its connection (it opens nothing until it is used). */
    create(connection: CliResolvedConnection, source: DataExplorerSourceRecord): IDataExplorerProvider;
    /** The provider's cheapest check that the source answers (it may tell the server's version); without it the provider's schema is read. Throws when it fails. */
    check?(provider: IDataExplorerProvider): Promise<void | { serverVersion?: string }>;
}

/** A stored source: it points at a connection by name and never holds a credential. */
export interface DataExplorerSourceRecord {
    name: string;
    description?: string;
    type: string;
    connection: string;
    readOnly: boolean;
    timeoutMs: number;
    maxRows: number;
    masking?: DataExplorerMaskingMode;
    maskColumns?: string[];
    dropColumns?: string[];
    allowedObjects?: string[];
    requiredPermissions?: string[];
    exportPermissions?: string[];
    audit?: boolean;
    origin: DataExplorerSourceOrigin;
    version: number;
    createdAt: string;
    updatedAt: string;
}

/** A source as the admin API lists it: the record, whether it is open and why not. */
export interface DataExplorerSourceState extends DataExplorerSourceRecord {
    state: 'ready' | 'error';
    /** Why the source is not ready (never a connection string or a password). */
    message?: string;
}

/** Where the source records are kept (a JSON file, or the server's shared settings store). */
export interface DataExplorerSourceStore {
    /** True when several copies of a server see the same records. */
    readonly shared: boolean;
    list(): Promise<DataExplorerSourceRecord[]>;
    get(name: string): Promise<DataExplorerSourceRecord | undefined>;
    /** `expectedVersion`: the version the stored record must have now (0: it must not exist), else the store throws a `version_conflict` {@link DataExplorerSourceError}. */
    put(record: DataExplorerSourceRecord, expectedVersion?: number): Promise<void>;
    delete(name: string): Promise<boolean>;
}

/** Why a sources call failed (`code` is what the admin API answers with). */
export class DataExplorerSourceError extends Error {
    constructor(
        readonly code: 'invalid' | 'exists' | 'not_found' | 'read_only_origin' | 'version_conflict',
        message: string,
        readonly fields?: Record<string, string>,
    ) {
        super(message);
        this.name = 'DataExplorerSourceError';
    }
}

/**
 * Runs one read-only query on a provider and returns the first cell as text (the version a check reads); throws the provider's own error. For a
 * source type's `check`: `SELECT version()` for a SQL provider.
 */
export async function probeDataExplorerProvider(provider: IDataExplorerProvider, type: Pick<DataExplorerSourceType, 'language' | 'defaultOutputFormat'>, query: string): Promise<string | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
        const result = await provider.executeAsync({
            query,
            parameters: {},
            options: { name: 'probe', description: 'probe', language: type.language, defaultOutputFormat: type.defaultOutputFormat, readOnly: true, timeout: 10_000, maxRows: 1 },
            signal: controller.signal,
            maxRows: 1,
        });
        if (!result.success) throw new Error(result.error || 'the query failed');
        const first = Array.isArray(result.rows[0]) ? (result.rows[0] as unknown[])[0] : result.rows[0] ? Object.values(result.rows[0] as Record<string, unknown>)[0] : undefined;
        return first === undefined || first === null ? undefined : String(first).split('\n')[0].trim().slice(0, 200);
    } finally {
        clearTimeout(timer);
    }
}

/** Reads the first page of the provider's objects (one is enough): the cheapest check for a provider without a query language to ping with. */
export async function probeDataExplorerObjects(provider: IDataExplorerProvider, type: Pick<DataExplorerSourceType, 'language' | 'defaultOutputFormat'>): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
        const options = { name: 'probe', description: 'probe', language: type.language, defaultOutputFormat: type.defaultOutputFormat, readOnly: true, timeout: 10_000, maxRows: 1 };
        if (provider.listObjectsAsync) await provider.listObjectsAsync({ page: 1, size: 1 }, { options, signal: controller.signal, maxRows: 1 } as never);
        else await provider.getSchemaAsync?.(options);
    } finally {
        clearTimeout(timer);
    }
}

/** What tries a connection of a source type's connection types: opens the type's provider on it, runs its check and closes it. */
export function dataExplorerConnectionTester(type: DataExplorerSourceType): CliConnectionTester {
    return async (connection) => {
        const now = new Date().toISOString();
        const probe: DataExplorerSourceRecord = { name: 'test', type: type.type, connection: connection.name, readOnly: true, timeoutMs: 10_000, maxRows: 1, origin: 'stored', version: 1, createdAt: now, updatedAt: now };
        let provider: IDataExplorerProvider | undefined;
        try {
            provider = type.create(connection, probe);
            const checked = type.check ? await type.check(provider) : await probeDataExplorerObjects(provider, type);
            const serverVersion = checked && typeof checked === 'object' ? checked.serverVersion : undefined;
            return { ok: true, ...(serverVersion ? { serverVersion } : {}) };
        } catch (err) {
            // The provider's own error can be empty (a refused connection to localhost): when the host does not answer, say that
            return { ok: false, message: (await preflightConnection(connection)) ?? describeConnectionError(err, connectionTarget(connection), 10) };
        } finally {
            try {
                await provider?.disposeAsync?.();
            } catch {
                // the result is what counts
            }
        }
    };
}

/**
 * Serves the one source an older version of a provider plugin described by code options (`builder.addPlugin(entry, { connectionString, name, readOnly })`):
 * the upgrade step made the connection string a connection of origin `code`, and this registers the source on it under its old name, as the plugin did
 * before (listed read-only, with a deprecation warning from the step). Does nothing without such options. Returns the source's name.
 */
export function registerCodeOptionsSource(context: CliPluginContext, type: DataExplorerSourceType, defaults: { name: string; description: string }): string | undefined {
    const connections = context.connections;
    if (!connections) return undefined;
    // The description the upgrade step gives the code connection it makes from these options
    const marker = `From the ${context.pluginId} plugin's code options`;
    const found = type.connectionTypes.flatMap((t) => connections.list({ type: t }).items).find((c) => c.origin === 'code' && c.description === marker);
    const resolved = found ? connections.resolve(found.name) : undefined;
    if (!found || !resolved) return undefined;
    const o = context.options as Record<string, unknown>;
    const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
    const name = text(o.name) || defaults.name;
    const now = new Date().toISOString();
    const timeoutMs = Number(o.timeoutMs ?? 30000) || 30000;
    const maxRows = Number(o.maxRows ?? 1000) || 1000;
    const readOnly = o.readOnly !== false;
    const provider = type.create(resolved, { name, type: type.type, connection: found.name, readOnly, timeoutMs, maxRows, origin: 'code', version: 1, createdAt: now, updatedAt: now });
    context.builder.addDataExplorerProvider(provider, {
        name,
        origin: 'code',
        description: text(o.description) || defaults.description,
        language: type.language,
        ...(type.dialect ? { dialect: type.dialect } : {}),
        defaultOutputFormat: type.defaultOutputFormat,
        ...(type.kind ? { kind: type.kind } : {}),
        readOnly,
        timeout: timeoutMs,
        maxRows,
    });
    return name;
}
