export { DataExplorerRegistry } from './data-explorer-registry';
export type { DataExplorerRegistryEntry } from './data-explorer-registry';
export { DataExplorerExecutor, AUDIT_QUERY_MAX_LENGTH, MAX_NAME_FIXES } from './data-explorer-executor';
export type { DataExplorerAuditSink, DataExplorerExecutorOptions, DataExplorerRunOptions } from './data-explorer-executor';
export { DataExplorerService } from './data-explorer-service';
export type { DataExplorerServiceHost } from './data-explorer-service';
export { createDataExplorerController } from './data-explorer-controller';
export type { DataExplorerControllerOptions } from './data-explorer-controller';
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
    queryObjects,
    sqlObjects,
    isObjectAllowed,
    objectsError,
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
