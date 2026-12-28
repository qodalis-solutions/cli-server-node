export { DataExplorerRegistry } from './data-explorer-registry';
export type { DataExplorerRegistryEntry } from './data-explorer-registry';
export { DataExplorerExecutor, AUDIT_QUERY_MAX_LENGTH, MAX_NAME_FIXES } from './data-explorer-executor';
export type { DataExplorerAuditSink, DataExplorerExecutorOptions, DataExplorerRunOptions } from './data-explorer-executor';
export { DataExplorerRunningRequests, ownerOf } from './data-explorer-running';
export type { DataExplorerRunningTicket } from './data-explorer-running';
export { capabilitiesOf, kindOf, termsOf } from './data-explorer-capabilities';
export type { DataExplorerCapabilityExtras } from './data-explorer-capabilities';
export { DataExplorerOperations, OperationGuard, MAX_STATEMENTS, MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE, DEFAULT_EXPORT_MAX_ROWS, ACCESS_CACHE_MS, canSeeGrants } from './data-explorer-operations';
export type {
    DataExplorerAccessCall,
    DataExplorerRelationsCall,
    DataExplorerBrowseAnswer,
    DataExplorerBrowseCall,
    DataExplorerCountResult,
    DataExplorerExplainRequest,
    DataExplorerExportRequest,
    DataExplorerExportResult,
    DataExplorerOperationFailure,
    DataExplorerOperationResult,
} from './data-explorer-operations';
export { statementRefusal } from './data-explorer-policy-ops';
export { DEFAULT_MAX_ROWS, UNLIMITED_ROWS, rowLimitOf } from './data-explorer-sets';
export { DataExplorerService } from './data-explorer-service';
export type { DataExplorerServiceHost } from './data-explorer-service';
export { DataExplorerFacade, DATA_EXPLORER_FACADE_SERVICE, EXPORT_DEFAULT_ROWS, EXPORT_MAX_ROWS, wire } from './data-explorer-facade';
export type { DataAnswer, DataCall, DataExplorerFacadeOptions } from './data-explorer-facade';
export { createDataExplorerController } from './data-explorer-controller';
export type { DataExplorerControllerOptions } from './data-explorer-controller';
export {
    BadRequest,
    MAX_BROWSE_PAGE_SIZE,
    MAX_CURSOR_LENGTH,
    MAX_OBJECTS_PAGE_SIZE,
    MAX_RELATIONS_LIMIT,
    MAX_REQUEST_ID_LENGTH,
    optionalInteger,
    optionalParameters,
    optionalParameterTypes,
    optionalRequestId,
    optionalString,
    requireString,
} from './data-explorer-controller';
export { DATA_EXPLORER_EXPORT_FORMATS, writeExport } from './data-explorer-export';
export type { DataExplorerExportFormat } from './data-explorer-export';
export { createSavedQueriesRouter, sourceViews } from './saved-queries/controller';
export type { SavedQueriesRouterOptions } from './saved-queries/controller';
export { SavedQueryService, SavedQueryError, SAVED_QUERY_LIMITS, DATA_MANAGE_PERMISSION, ANONYMOUS_OWNER, canManageSavedQueries } from './saved-queries/service';
export type { SavedQueryAuditEntry, SavedQueryListRequest, SavedQueryServiceOptions, SavedQuerySourceView } from './saved-queries/service';
export type {
    DataExplorerSavedQueryStore,
    SavedQuery,
    SavedQueryFilter,
    SavedQueryInput,
    SavedQueryOwner,
    SavedQueryScope,
    SavedQueryUpdate,
    SavedQueryVisibility,
} from './saved-queries/store';
export { MemorySavedQueryStore } from './saved-queries/memory-store';
export { JsonSavedQueryStore } from './saved-queries/json-store';
export type { JsonSavedQueryStoreOptions } from './saved-queries/json-store';
export { DataExplorerBuilder } from './data-explorer-builder';
export type { DataExplorerProviderFactory } from './data-explorer-builder';
export {
    isReadOnly,
    globToRegExp,
    matchesAny,
    missingPermissions,
    canUseSource,
    canExport,
    readOnlyError,
    outsideAccessError,
    queryTextFunctionError,
    queryObjects,
    sqlObjects,
    isObjectAllowed,
    objectAllowed,
    objectsError,
    mongoQueryCollections,
    MONGO_SERVER_SCRIPT_OPERATORS,
    SQL_QUERY_TEXT_FUNCTIONS_POSTGRES,
    SQL_DBLINK_FUNCTIONS,
    SQL_QUERY_TEXT_FUNCTIONS_MSSQL,
    SQL_QUERY_TEXT_PROCEDURES_MSSQL,
    SQL_OUTSIDE_FUNCTIONS_POSTGRES,
    SQL_OUTSIDE_FUNCTIONS_MYSQL,
    SQL_OUTSIDE_FUNCTIONS_SQLITE,
    SQL_SIDE_EFFECT_FUNCTIONS,
    splitSqlStatements,
    sqlReadingFor,
    statementKind,
    writeEstimateQuery,
    maskedColumnError,
    maskedResultError,
    applyColumnPolicy,
    filterSchema,
    nameCaseHint,
    fixNameCase,
    ansiQuoteName,
    filterListing,
    DataExplorerRateLimiter,
    MASK,
} from './data-explorer-policy';
export {
    DATA_EXPLORER_CONSOLE_MODULE,
    dataExplorerConsolePage,
    DATA_EXPLORER_DASHBOARD_MODULE,
    dataExplorerDashboardPage,
} from './console-page';
/** The plugin's entry point (`builder.addPlugin(dataExplorerPluginEntry, options)`; what the marketplace loads). */
export * as dataExplorerPluginEntry from './plugin';
export { DataExplorerSourceManager, DATA_EXPLORER_SOURCE_NAME, SOURCE_DEFAULTS } from './sources/manager';
export type { DataExplorerSourceInput, DataExplorerSourceManagerOptions, DataExplorerSourcePolicy as DataExplorerManagerPolicy } from './sources/manager';
export { createSourcesAdminRouter, DATA_ADMIN_PERMISSION } from './sources/controller';
export type { DataExplorerSourcesRouterOptions } from './sources/controller';
export { JsonFileDataExplorerSourceStore } from './sources/json-store';
export { ConfigStoreDataExplorerSourceStore } from './sources/config-store';
