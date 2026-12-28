import {
    DataExplorerBrowseRequest,
    DataExplorerBrowseResult,
    DataExplorerCapabilities,
    DataExplorerExecutionContext,
    DataExplorerObject,
    DataExplorerObjectDetails,
    DataExplorerObjectsPage,
    DataExplorerObjectsRequest,
    DataExplorerOperationContext,
    DataExplorerPlan,
    DataExplorerProviderOptions,
    DataExplorerResult,
    DataExplorerResultSet,
    DataExplorerSchemaResult,
} from './data-explorer-types';
import { DataExplorerAccessRequest, DataExplorerAccessResult, DataExplorerRelationsRequest, DataExplorerRelationsResult } from './data-explorer-relations';

/** Provider that executes queries against a specific data source (e.g. SQL database, MongoDB). */
export interface IDataExplorerProvider {
    /**
     * The provider can only read, whatever the query (e.g. a read-only API), so the server
     * skips its read-only query checks for read-only sources.
     */
    readOnlyQueries?: boolean;
    /**
     * A table or column name quoted for this source's SQL, used when the server fixes the case of a
     * name a query wrote without quotes (`DataExplorerProviderOptions.fixNameCase`). Default: double
     * quotes (ANSI).
     * @param name - The name as the schema spells it.
     */
    quoteName?(name: string): string;
    /**
     * Closes what the provider holds open (pools, clients, worker threads). Called when the source is changed or removed
     * and when the server shuts down; a later call may open them again.
     */
    disposeAsync?(): Promise<void>;
    /**
     * Executes a query against the data source.
     * @param context - Execution context containing the query, parameters, and options.
     * @returns Query results including rows, columns, and execution metadata. A statement that answers several result
     * sets (several recordsets of one batch, hits and aggregations) returns them in `results`: the server keeps
     * them, and the top-level fields mirror the first. Without `results`, the top-level fields are the one set.
     */
    executeAsync(context: DataExplorerExecutionContext): Promise<DataExplorerResult>;
    /**
     * Retrieves schema information (tables, columns) from the data source.
     * @param options - Provider options identifying the data source.
     * @returns Schema metadata for the data source.
     */
    getSchemaAsync?(options: DataExplorerProviderOptions): Promise<DataExplorerSchemaResult>;
    /**
     * What the provider can do beyond what the server derives from the members it implements
     * (e.g. `cancel: 'database'` when the running query is stopped on the database).
     */
    capabilities?: Partial<DataExplorerCapabilities>;
    /**
     * Lists the source's objects, one page. Without it the server lists them from `getSchemaAsync`.
     * @param request - Namespace, search text and paging.
     * @param context - Options, abort signal and the row limit.
     */
    listObjectsAsync?(
        request: DataExplorerObjectsRequest,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectsPage, 'source'>>;
    /**
     * Finds one object by its exact name without listing the source (for a source with too many objects to list,
     * such as Redis keys). The server prefers it to `listObjectsAsync` when it resolves the name a client sent, and
     * checks `allowedObjects` on the result itself. Return undefined when the source has no such object; the
     * returned object's `name` must be the name asked for.
     * @param name - The object name a client sent, as is (never trusted: do not splice it into a query).
     * @param context - Options, abort signal and the row limit.
     */
    resolveObjectAsync?(name: string, context: DataExplorerOperationContext): Promise<DataExplorerObject | undefined>;
    /**
     * Describes one object the source lists (fields, indexes, references, properties).
     * @param object - An object `listObjectsAsync` or the schema returned.
     * @param context - Options, abort signal and the row limit.
     */
    describeObjectAsync?(
        object: DataExplorerObject,
        context: DataExplorerOperationContext,
    ): Promise<Omit<DataExplorerObjectDetails, 'source' | 'object' | 'sample'>>;
    /**
     * Reads a page of an object's rows. The provider quotes names itself; `fields` are the names
     * `describe` lists, or undefined for all.
     * @param object - An object the source lists.
     * @param request - Paging and sort.
     * @param fields - The fields to read, or undefined for all.
     * @param context - Options, abort signal and the row limit.
     */
    browseObjectAsync?(
        object: DataExplorerObject,
        request: DataExplorerBrowseRequest,
        fields: string[] | undefined,
        context: DataExplorerOperationContext,
    ): Promise<DataExplorerBrowseResult>;
    /**
     * Counts the rows of an object.
     * @param object - An object the source lists.
     * @param context - Options, abort signal and the row limit.
     * @returns The count, and whether it is an estimate.
     */
    countObjectAsync?(
        object: DataExplorerObject,
        context: DataExplorerOperationContext,
    ): Promise<{ count: number; estimated: boolean }>;
    /**
     * Explains a query without running it.
     * @param context - The query to explain.
     */
    explainAsync?(context: DataExplorerExecutionContext): Promise<Omit<DataExplorerPlan, 'source'>>;
    /**
     * Runs several statements of a script, one result set each, in order, stopping at the first failure. To report a
     * failure, throw an error whose `results` property holds the result sets of the statements that completed
     * (`Object.assign(new Error(message), { results })`); the server answers them with the error.
     * @param context - Execution context (its query is the whole script).
     * @param statements - The statements, already split and checked by the server.
     */
    executeBatchAsync?(context: DataExplorerExecutionContext, statements: string[]): Promise<DataExplorerResultSet[]>;
    /**
     * Streams the rows of a query for an export, in chunks, instead of one capped result.
     * @param context - Execution context; `maxRows` is the export limit.
     * @param onRows - Called with each chunk of rows.
     */
    exportRowsAsync?(
        context: DataExplorerExecutionContext,
        onRows: (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]) => Promise<void>,
    ): Promise<void>;
    /**
     * Lists the source's objects with their fields and the foreign keys among them, with one catalog query for each
     * kind of thing (never one per object). The server filters the answer by `allowedObjects`, masked and dropped
     * columns, applies the object and field limits and sets `truncated`. Without it the source has no diagram: the
     * server does not describe every object instead.
     * @param request - Namespace and search text.
     * @param context - Options, abort signal and the row limit.
     * @returns Objects named as `listObjectsAsync` names them, and the relations among them (both ends listed).
     */
    listRelationsAsync?(request: DataExplorerRelationsRequest, context: DataExplorerOperationContext): Promise<DataExplorerRelationsResult>;
    /**
     * Reports who the source connects as and what that account may do. A failing catalog call becomes `unknown` and a
     * note, never a thrown error. The server hides `grants` and `roles` from callers without `data:manage`, filters and
     * pages the objects, and caches the answer for 60 seconds.
     * @param request - The objects to report privileges for.
     * @param context - Options, abort signal and the row limit.
     */
    describeAccessAsync?(request: DataExplorerAccessRequest, context: DataExplorerOperationContext): Promise<DataExplorerAccessResult>;
}
