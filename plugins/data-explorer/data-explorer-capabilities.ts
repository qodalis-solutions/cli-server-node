import {
    DataExplorerCaller,
    DataExplorerCapabilities,
    DataExplorerKind,
    DataExplorerLanguage,
    DataExplorerProviderOptions,
    DataExplorerTerms,
} from '@qodalis/cli-server-abstractions';
import type { DataExplorerRegistryEntry } from './data-explorer-registry';
import { canExport } from './data-explorer-policy';

/** What a source is, when its options do not say: derived from the language. */
export function kindOf(options: Pick<DataExplorerProviderOptions, 'kind' | 'language'>): DataExplorerKind {
    if (options.kind) return options.kind;
    switch (options.language) {
        case DataExplorerLanguage.Sql:
            return 'relational';
        case DataExplorerLanguage.Json:
        case DataExplorerLanguage.Shell:
            return 'document';
        case DataExplorerLanguage.Redis:
            return 'keyvalue';
        case DataExplorerLanguage.Elasticsearch:
            return 'search';
        default:
            return 'other';
    }
}

/** The words a source uses for its things, when its options do not say: derived from its kind. */
export function termsOf(options: Pick<DataExplorerProviderOptions, 'kind' | 'language' | 'terms' | 'dialect'>): DataExplorerTerms {
    if (options.terms) return options.terms;
    switch (kindOf(options)) {
        case 'relational':
            // PostgreSQL and SQL Server have schemas inside a database; MySQL and SQLite do not
            return options.dialect === 'postgres' || options.dialect === 'mssql'
                ? { object: 'table', field: 'column', namespace: 'schema' }
                : { object: 'table', field: 'column' };
        case 'document':
            return { object: 'collection', field: 'field' };
        case 'keyvalue':
            return { object: 'key', field: 'field' };
        case 'search':
            return { object: 'index', field: 'field' };
        default:
            return { object: 'object', field: 'field' };
    }
}

/** What the server knows about saved queries, which the executor does not hold. */
export interface DataExplorerCapabilityExtras {
    /** The server has the saved query store. */
    savedQueries: boolean;
    /** The caller may write shared saved queries. */
    manageSavedQueries: boolean;
}

/**
 * What a source can do for a caller. Each optional provider member that exists switches its capability on; the
 * provider's own `capabilities` adds what the members cannot say (the browse mode, whether it sorts, how it cancels).
 */
export function capabilitiesOf(
    entry: Pick<DataExplorerRegistryEntry, 'provider' | 'options'>,
    caller: DataExplorerCaller | undefined,
    extras: DataExplorerCapabilityExtras,
): DataExplorerCapabilities {
    const { provider, options } = entry;
    const declared = provider.capabilities ?? {};
    const hasBrowse = typeof provider.browseObjectAsync === 'function';
    return {
        objects: !!provider.listObjectsAsync || !!provider.getSchemaAsync,
        describe: !!provider.describeObjectAsync || !!provider.getSchemaAsync,
        browse: hasBrowse ? (declared.browse === undefined ? 'page' : declared.browse) : false,
        browseSort: hasBrowse && declared.browseSort === true,
        count: !!provider.countObjectAsync,
        explain: !!provider.explainAsync,
        cancel: declared.cancel ?? 'request',
        multipleResults: !!provider.executeBatchAsync,
        parameters: declared.parameters ?? options.language === DataExplorerLanguage.Sql,
        export: canExport(options, caller),
        savedQueries: extras.savedQueries,
        manageSavedQueries: extras.manageSavedQueries,
        relations: typeof provider.listRelationsAsync === 'function' && options.relations !== false,
        access: typeof provider.describeAccessAsync === 'function' && options.access !== false,
    };
}
