import {
    IDataExplorerProvider,
    DataExplorerCaller,
    DataExplorerProviderOptions,
    DataExplorerSchemaResult,
    DataExplorerSourceInfo,
    DataExplorerSourceOrigin,
} from '@qodalis/cli-server-abstractions';
import { createHash } from 'crypto';
import { CliRefreshGate, type ICliCache } from '@qodalis/cli-server-abstractions';
import { MASKING_MODES, canExport, canUseSource, filterSchema, isReadOnly, maskingMode } from './data-explorer-policy';
import { capabilitiesOf, DataExplorerCapabilityExtras, kindOf, termsOf } from './data-explorer-capabilities';
import { rowLimitOf } from './data-explorer-sets';

/** Seconds a source's schema is kept. */
export const SCHEMA_CACHE_SECONDS = 600;

/** A registered data explorer provider paired with its configuration. */
export interface DataExplorerRegistryEntry {
    provider: IDataExplorerProvider;
    options: DataExplorerProviderOptions;
    /** Where the source comes from (default `code`). */
    origin?: DataExplorerSourceOrigin;
    /** The source type that opens it, for a stored source or one of a provider plugin. */
    type?: string;
    /** The connection it reads, for a stored source. */
    connection?: string;
}

/** What a registry entry says besides its provider and options. */
export type DataExplorerRegistryMeta = Pick<DataExplorerRegistryEntry, 'origin' | 'type' | 'connection'>;

/** Registry mapping data source names to their providers and configuration. */
export class DataExplorerRegistry {
    private readonly _providers = new Map<string, DataExplorerRegistryEntry>();
    /** The server's cache (the namespace `data-explorer`): a source's schema is kept in it for {@link SCHEMA_CACHE_SECONDS}. */
    schemaCache?: ICliCache;
    private readonly refreshGate = new CliRefreshGate();

    /** Register a provider under the name specified in its options. */
    register(provider: IDataExplorerProvider, options: DataExplorerProviderOptions, meta: DataExplorerRegistryMeta = {}): void {
        // A mode that is none of the three is a configuration error (it would silently run as `strict`)
        if (options.masking !== undefined && !(MASKING_MODES as readonly unknown[]).includes(options.masking)) {
            throw new Error(`Data explorer source '${options.name}': masking must be one of ${MASKING_MODES.join(', ')} (got ${JSON.stringify(options.masking)})`);
        }
        this._providers.set(options.name, { provider, options, ...meta });
    }

    /** Adds a source at run time; throws when the name is taken. */
    add(provider: IDataExplorerProvider, options: DataExplorerProviderOptions, meta: DataExplorerRegistryMeta = {}): void {
        if (this._providers.has(options.name)) throw new Error(`Data explorer source '${options.name}' exists already`);
        this.register(provider, options, meta);
    }

    /** Swaps the source of that name for a new provider and options (added when absent); the old entry is returned and the schema kept for the name is dropped. */
    replace(provider: IDataExplorerProvider, options: DataExplorerProviderOptions, meta: DataExplorerRegistryMeta = {}): DataExplorerRegistryEntry | undefined {
        const previous = this._providers.get(options.name);
        this.register(provider, options, meta);
        if (previous) this.dropSchema(options.name);
        return previous;
    }

    /** Removes a source; returns its entry (the caller disposes the provider) or undefined. The schema kept for the name is dropped. */
    remove(name: string): DataExplorerRegistryEntry | undefined {
        const previous = this._providers.get(name);
        if (!previous) return undefined;
        this._providers.delete(name);
        this.dropSchema(name);
        return previous;
    }

    /** Says where a registered source comes from (a plugin that registered it from its own settings). */
    setOrigin(name: string, origin: DataExplorerSourceOrigin): void {
        const entry = this._providers.get(name);
        if (entry) entry.origin = origin;
    }

    /** Every entry, in registration order. */
    entries(): DataExplorerRegistryEntry[] {
        return [...this._providers.values()];
    }

    private dropSchema(name: string): void {
        void Promise.resolve(this.schemaCache?.deleteByPrefix(`schema:${encodeURIComponent(name)}:`)).catch(() => undefined);
    }

    /** The names of every registered source. */
    names(): string[] {
        return [...this._providers.keys()];
    }

    /** Look up a provider entry by source name. */
    get(name: string): DataExplorerRegistryEntry | undefined {
        return this._providers.get(name);
    }

    /**
     * The source's schema as its callers see it (allowed objects only, without dropped columns); undefined when the
     * provider has no schema. Errors of the provider are thrown. It comes from the cache when one holds it
     * (key `data-explorer:schema:<source>`, 600 seconds; one introspection at a time per source); `refresh` reads the
     * source again and replaces it. Without a cache each call introspects.
     */
    async schemaOf(entry: DataExplorerRegistryEntry, refresh = false): Promise<DataExplorerSchemaResult | undefined> {
        if (!entry.provider.getSchemaAsync) return undefined;
        const read = async () => filterSchema(await entry.provider.getSchemaAsync!(entry.options), entry.options);
        const cache = this.schemaCache;
        if (!cache) return read();
        // The key has a hash of what filters the schema (allowed objects, dropped columns and the masking mode that switches them off, the language): hiding a table changes the key, so a kept schema of the
        // old options is never served (and in Redis it does not survive a restart that changed them)
        const filter = createHash('sha256').update(JSON.stringify([entry.options.allowedObjects ?? [], entry.options.dropColumns ?? [], entry.options.masking ?? null, entry.options.language ?? null])).digest('base64url').slice(0, 16);
        const key = `schema:${encodeURIComponent(entry.options.name)}:${filter}`;
        // `refresh` is honoured at most once every 10 seconds for each source
        if (refresh && this.refreshGate.allow(`schema:${entry.options.name}`)) await cache.deleteByPrefix(`schema:${encodeURIComponent(entry.options.name)}:`);
        return cache.getOrCreate(key, read, { ttl: SCHEMA_CACHE_SECONDS });
    }

    /**
     * Summary information of the sources `caller` may use (every source without a caller).
     * @param extras - What the server knows about saved queries (the executor does not hold the store); none by default.
     */
    getSources(
        caller?: DataExplorerCaller,
        extras: DataExplorerCapabilityExtras = { savedQueries: false, manageSavedQueries: false },
    ): DataExplorerSourceInfo[] {
        return Array.from(this._providers.values())
            .filter(({ options }) => canUseSource(options, caller))
            .map(({ provider, options, type, origin }) => ({
            name: options.name,
            description: options.description,
            language: options.language,
            ...(options.dialect ? { dialect: options.dialect } : {}),
            defaultOutputFormat: options.defaultOutputFormat,
            templates: options.templates ?? [],
            parameters: options.parameters ?? [],
            readOnly: isReadOnly(options),
            canExport: canExport(options, caller),
            kind: kindOf(options),
            terms: termsOf(options),
            capabilities: capabilitiesOf({ provider, options }, caller, extras),
            maxRows: rowLimitOf(options),
            // The mode that applies, only for a source that has rules
            ...(options.maskColumns?.length || options.dropColumns?.length ? { masking: maskingMode(options) } : {}),
            ...(type ? { type } : {}),
            origin: origin ?? 'code',
        }));
    }

    /** Number of registered data sources. */
    get size(): number {
        return this._providers.size;
    }
}
