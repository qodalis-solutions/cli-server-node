export { ICliCommandAuthor, CliCommandAuthor, DefaultLibraryAuthor } from './cli-command-author';
export { CliProcessCommand } from './cli-process-command';
export { splitShellWords, joinShellWords, getPositionals, getPositionalText, quoteShellWord } from './shell-words';
export { ICliCommandParameterDescriptor, CliCommandParameterDescriptor } from './cli-command-parameter-descriptor';
export { ICliCommandProcessor, CliCommandProcessor, CliCommandExample, commandMatches, hasOutputMethod } from './cli-command-processor';
export { ICliModule, CliModule } from './cli-module';
export { CliStructuredOutput, CliStructuredResponse, CliTablePage } from './cli-structured-response';
export * from './cli-output-blocks';
export * from './cli-output';
export { CliPageRequest, CliPaging, DEFAULT_TAKE, MAX_TAKE } from './cli-paging';
export {
    ICliJob,
    ICliJobExecutionContext,
    ICliJobLogger,
    CliJobOptions,
    JobOverlapPolicy,
    ICliJobStorageProvider,
    queryJobExecutions,
    summarizeJobExecutions,
    pruneJobExecutions,
    deleteJobExecution,
    JobExecutionQuery,
    JobExecutionListFn,
    matchesJobExecutionQuery,
    mergeJobExecutions,
    JobExecutionSummary,
    summarizeJobRuns,
    JobExecution,
    JobExecutionStatus,
    JobState,
    JobStatus,
    JobLogEntry,
    JobLogLevel,
    JobDuration,
    JobHistoryLimits,
    CliJobsHistoryOptions,
    CliJobHistoryOptions,
    JobHistoryRule,
    JobHistoryRetention,
    jobHistoryRuleFor,
    selectRunsBreakingRetention,
} from './jobs';
export {
    DataExplorerLanguage,
    DataExplorerDialect,
    DataExplorerOutputFormat,
    DataExplorerTemplate,
    DataExplorerParameterDescriptor,
    DataExplorerProviderOptions,
    DataExplorerExecutionContext,
    DataExplorerResult,
    DataExplorerExecuteRequest,
    DataExplorerSourceInfo,
    DataExplorerSchemaColumn,
    DataExplorerSchemaTable,
    DataExplorerSchemaResult,
    DataExplorerRateLimit,
    DataExplorerCaller,
    DataExplorerAuditEntry,
    DataExplorerErrorCode,
    DataExplorerMaskingMode,
    DataExplorerKind,
    DataExplorerTerms,
    DataExplorerCapabilities,
    DataExplorerObject,
    DataExplorerObjectsRequest,
    DataExplorerObjectsPage,
    DataExplorerField,
    DataExplorerIndex,
    DataExplorerReference,
    DataExplorerProperty,
    DataExplorerObjectDetails,
    DataExplorerResultSet,
    DataExplorerBrowseRequest,
    DataExplorerBrowseResult,
    DataExplorerPlanNode,
    DataExplorerPlan,
    DataExplorerOperationContext,
    isReadOnlySource,
} from './data-explorer-types';
export {
    MONGO_READ_OPERATIONS,
    MONGO_WRITE_OPERATIONS,
    MongoQuery,
    parseMongoQuery,
    parseRelaxedJson,
} from './data-explorer-mongo-query';
export { normalizeValue } from './data-explorer-values';
export { scrubSecrets } from './data-explorer-scrub';
export { DATA_EXPLORER_PARAMETER_TYPES, ExactNumeric, InvalidParameterError, exactNumericParameters, isParameterType } from './data-explorer-parameter-types';
export type { DataExplorerParameterType } from './data-explorer-parameter-types';
export {
    RELATIONS_DEFAULT_LIMIT,
    RELATIONS_MAX_LIMIT,
    RELATIONS_MAX_FIELDS,
    ACCESS_MAX_OBJECTS,
    DataExplorerRelationsRequest,
    DataExplorerRelationField,
    DataExplorerRelationObject,
    DataExplorerRelationEnd,
    DataExplorerRelation,
    DataExplorerRelationsResult,
    DataExplorerRelations,
    DataExplorerAccessLevel,
    DataExplorerAccessFlag,
    DataExplorerAccessSummary,
    DataExplorerAccessObject,
    DataExplorerAccessRequest,
    DataExplorerAccessAccount,
    DataExplorerAccessResult,
    DataExplorerAccess,
    referentialRuleOf,
    accessLevelsOf,
    attemptAccess,
} from './data-explorer-relations';
export { IDataExplorerProvider } from './data-explorer-provider';
export {
    DATA_EXPLORER_SERVICE,
    CliDataExplorerSource,
    CliDataExplorerRequest,
    ICliDataExplorerService,
} from './data-explorer-service';
export {
    SqlParameterStyle,
    BoundSqlQuery,
    MissingParameterError,
    hasParameters,
    bindNamedParameters,
    declaredNames,
    ignoredParameterMessages,
} from './sql-parameters';
export { ICliProcessorFilter } from './cli-processor-filter';
export { ICliStreamCommandProcessor, isStreamCapable } from './cli-stream-command-processor';
export {
    CliInstalledPlugin,
    CLI_INSTALLED_PLUGIN,
    installedPluginName,
    readInstalledPlugin,
    installedPluginOf,
} from './installed-plugin';
export { AuditEntry, AuditMetadata, AuditQueryOptions, AuditStatistics, ICliAuditStore, pruneAudit } from './audit';
export {
    CliEvent,
    CliEventAudience,
    CliEventHandler,
    CliEventBatchHandler,
    CliEventPublishOptions,
    CliEventDeclaration,
    ICliEventBus,
    CliEventBroadcastFn,
    CliEventPermissions,
    cliEventPatternMatches,
    toCliEventMessage,
    isCliEventBus,
    createCliEvent,
    cliEventLimitProblem,
    CLI_EVENT_LIMITS,
    cliEventBusWithSource,
    MAX_EVENT_HOPS,
    MAX_WIRE_DATA_BYTES,
    CliNormalizedDeclaration,
    CliEventPrincipal,
    CliEventAudienceSpec,
    isEventAudienceSpec,
    normalizeEventAudience,
    schemaProperties,
    schemaFromSample,
    CliEventSubscribeOptions,
    eventRoutingKey,
    eventBindingKey,
    eventToCloudEvent,
    cloudEventToEvent,
    NOT_A_CLOUD_EVENT,
    EVENT_GROUP_NAME,
    EVENT_RETRY_DELAYS_MS,
    DEFAULT_EVENT_ATTEMPTS,
    DEFAULT_EVENT_PARALLEL,
    DEFAULT_EVENT_BATCH,
    MAX_EVENT_BATCH,
    MAX_EVENT_PARALLEL,
    EVENT_HANDLER_TIMEOUT_MS,
    eventRetryDelay,
    CliEventGroup,
    CliEventGroupDeclaration,
    MIN_EVENT_RATE,
    MAX_EVENT_RATE,
    EventTokenBucket,
    EVENT_GROUP_DECLARATIONS,
    eventGroupDeclaration,
    CliEventGroupStats,
    CliEventTransportStats,
    CliEventDeadLetter,
    CliEventTransportHost,
    ICliEventTransport,
    EVENTS_RELAY_SERVICE,
    CliEventRelay,
    eventFields,
    EventFieldType,
    typedSchema,
    limitWireData,
    resolveEventAudience,
    audienceAllows,
    eventTriggers,
    triggerRequirement,
    checkEventTrigger,
    validateEventData,
    CliEventDataIssue,
    cliEventBusFromBroadcast,
    resolveCliEventBus,
    EVENTS_SUBSCRIBERS_SERVICE,
    EVENT_SUBSCRIBER_KINDS,
    queryEventSubscribers,
    eventSubscriberKey,
    type CliEventSubscriberKind,
    type CliEventSubscriber,
    type CliEventSubscriberDraft,
    type CliEventSubscriberEntry,
    type CliEventSubscribersProvider,
    type CliEventSubscribersRegistrar,
    type CliEventSubscriberOutcome,
    dedupeByKey,
    type CliEventSubscribersQuery,
} from './events';
export {
    CliConsoleExtension,
    CONSOLE_EXTENSION_GROUPS,
    validateConsoleExtension,
    CliDashboardExtension,
    DASHBOARD_EXTENSION_GROUPS,
    validateDashboardExtension,
} from './console-extension';
export {
    CliConsoleModulePage,
    CliConsoleModuleInfo,
    CONSOLE_MODULES_PREFIX,
    CONSOLE_MODULE_PACKAGE_PREFIX,
    LEGACY_CONSOLE_MODULE_PACKAGE_PREFIX,
    consoleModuleIdentity,
    consoleModulePackageNames,
    consoleModulePage,
    findConsoleModule,
    officialConsoleModuleId,
    resolveConsoleModulePage,
    CliDashboardModulePage,
    CliDashboardModuleInfo,
    DASHBOARD_MODULES_PREFIX,
    dashboardModuleIdentity,
    dashboardModulePage,
    findDashboardModule,
    resolveDashboardModulePage,
} from './console-module';
export {
    CONSOLE_INSTALL_PERMISSION,
    DASHBOARD_INSTALL_PERMISSION,
    canonicalCliPermission,
    equivalentCliPermissions,
    withCliPermissionAliases,
} from './permission-aliases';
export * from './table-names';
export * from './cache';
export { CliCaller, getCliCaller, isFlowCaller, markFlowCaller, runAsCliCaller } from './cli-caller';
export { getRequestOrigin, runWithRequestOrigin } from './request-origin';
export * from './config';
export {
    CLI_SERVER_RESTART_PERMISSION,
    CLI_SERVER_RESTART_REQUIRED_EVENT,
    CLI_SERVER_RESTARTING_EVENT,
    CLI_SERVER_RESTART_AUDIT_EVENT,
    CLI_SERVER_RESTART_CLOSE_CODE,
    CliServerRestartMode,
    CliServerSupervisor,
    CliRestartRequirementInput,
    CliRestartRequirement,
    CliServerRestartStatus,
    CliServerRestartRequest,
    CliServerRestartError,
    ICliServerRestart,
} from './restart';
export {
    CLI_SERVER_PLUGIN_KIND,
    CLI_SERVER_PLUGINS_DIR,
    CLI_SERVER_PLUGINS_FILE,
    CLI_PLUGINS_INSTALL_PERMISSION,
    CliServerPluginManifest,
    CliPluginLogger,
    CliPluginBuilder,
    CliPluginSettingsOptions,
    CliPluginContext,
    CliPluginOutbox,
    CliPluginSocket,
    CliPluginEntryResult,
    CliPluginEntry,
    CliPluginEntryInfo,
    CliPluginInfo,
    CLI_PLUGIN_LOAD_ORDER,
    ICliPluginServices,
    CliPluginConfigManifest,
    CliPluginConfigManifestEntry,
    cliPluginConfigManifest,
    CliServerPluginRecord,
    CliServerPluginStatus,
    CliServerPluginState,
    ICliServerPlugins,
} from './plugin-entry';
export * from './notifications';
export {
    CLI_PLUGIN_ID_PATTERN,
    isValidPluginId,
    CliPluginVersion,
    normalizePluginVersion,
    parsePluginVersion,
    comparePluginVersions,
    CliPluginVersionRange,
    parsePluginVersionRange,
    isValidPluginVersionRange,
    satisfiesPluginVersionRange,
    CliPluginRequirement,
    CliPluginDependencyDeclaration,
    CliPluginDependencies,
    normalizePluginDependencies,
    hasPluginDependencies,
    pluginDependencyFields,
    CliPluginDependencyEntry,
    pluginDependencyEntries,
    pluginIdOfPackage,
    CliPluginDependencyStatus,
    CliPluginDependencyState,
    CliPluginGraphNode,
    CliPluginGraphHost,
    CliPluginResolved,
    CliPluginResolution,
    pluginDependencyMessage,
    pluginDependencyProblems,
    blockingPluginDependencies,
    resolvePluginDependencies,
    pluginDependenciesAtLoad,
} from './plugin-dependencies';
export { PagingError, PageRequest, pagingOf, readPaging, pageOf, matchesText, sendPagingError } from './paging';
export * from './secrets';
export * from './secret-backends';
export * from './connections';
export * from './connection-errors';
export * from './data-explorer-sources';
export {
    CliAppInfo,
    CliAppOptions,
    CliServiceState,
    CliServiceHealthEntry,
    SERVICE_ERROR_MAX_LENGTH,
    ICliServiceHealth,
    HEALTH_SERVICE,
    CliPluginHealthHandle,
    registerPluginHealth,
    CliAttentionLevel,
    CliAttentionItem,
    CliAttentionItemInput,
    ICliAttentionProvider,
    CliAttentionResult,
    ICliAttentionService,
} from './server-health';
export * from './sql-lexer';
export { redisWords } from './redis-words';
export { REDACTED_URL, redactUrl, redactUrlsInText } from './redact-url';
export { cliEtag, cliWeakEtag, cliNotModified, cliSendCached, CliCacheControl, CliValidators, CliHttpRequestLike, CliHttpResponseLike, CliSendCachedOptions } from './http/cache';
export { cliResponseCache, cliResponseCacheKey, cliResponseNotStoredReason, cliResponseUncacheable, CliResponseCacheOptions, CliResponseCacheRequest, CliResponseCacheResponse } from './http/response-cache';
export { guardedFetch, isPublicAddress, GuardedBlockedError, GuardedFetchFn, GuardedOptions, GuardedResponse } from './http/guarded-fetch';
export { CliPluginCommandExecutor, COMMANDS_EXECUTOR_SERVICE, missingPermissions } from './commands/command-access';
export { CliActionError } from './actions/action-error';
export { runCommandAction, CommandActionDeps, CommandActionInput, CommandActionResult } from './actions/command-action';
export { runHttpAction, hostAllowed, HttpActionDeps, HttpActionInput, HttpActionResult, HTTP_ACTION_MAX_BODY_BYTES } from './actions/http-action';
export { FlowStepType, FlowStepContext, FlowStepResult, FlowSignalResult, FlowStepError, FlowContext, FlowJsonSchema, FlowParkedWait, FlowEventWaitSpec, FlowStepEvents, FlowEventTriggerSpec, FlowTriggerDecision } from './flows/flow-step';

export {
    WATCH_DEBOUNCE_MS as DEFINITION_WATCH_DEBOUNCE_MS,
    SOURCE_ID_PATTERN as DEFINITION_SOURCE_ID_PATTERN,
    DefinitionSourceError,
    DefinitionReloadError,
    DefinitionSourceNotFoundError,
    DefinitionSourceSync,
    sanitizeSourceId,
    globRegExp,
    filesSource,
    directorySource,
    packageSource,
} from './definitions/definition-sources';
export type {
    DefinitionMode,
    DefinitionLoadContext,
    DefinitionSource,
    DefinitionSourceState,
    DefinitionResolveResult,
    DefinitionSourceSyncOptions,
    DefinitionDiff,
    ResolvedDefinition,
    FileItem,
    FileSourceOptions,
    DirectorySourceOptions,
    PackageSourceOptions,
} from './definitions/definition-sources';

export {
    YamlTreeReader,
    resolvePlain,
    needsQuotes,
    doubleQuoted,
    isControl,
    camelToSnake,
    snakeToCamel,
    byCodeUnits,
    emitYamlMap,
    emitYamlSeq,
    yamlScalarText,
    writeYamlDocuments,
} from './definitions/definition-yaml';
export type { YamlProblem, YamlPos, YamlLib, YamlOrdered, PlainValue } from './definitions/definition-yaml';

export type { FlowGuardCaller, FlowGuardFlow, FlowGuardIssue, FlowGuards, FlowsWaitsPort } from './flows/flow-guards';

// What the flows and tasks plugins know of each other (My work providers, flow names)
export type { MyWorkItem, MyWorkUser, MyWorkProvider, MyWorkPriority, TasksMyWorkPort, FlowsNamesPort } from './tasks/tasks-contract';

// Expression language (shared by the flows and jobs plugins)
export {
    FlowExpressionError,
    MAX_EXPRESSION_LENGTH,
    MAX_EXPRESSION_DEPTH,
    parseExpression,
    checkExpression,
    isTruthy,
    compactJson,
    toText,
    evaluate,
    parseTemplate,
    checkTemplate,
    renderTemplate,
    renderConfig,
    expressionRoots,
    expressionCacheStats,
    clearExpressionCaches,
    isBareSecretReference,
    renderCommandTemplate,
    readsSecrets,
    secretNameRead,
    SECRET_EXPRESSION_MESSAGE,
} from './expressions/expression';
export type { FlowExpressionErrorCode, FlowExpressionNode, FlowEvalOptions, FlowTemplatePart, FlowTemplate } from './expressions/expression';

// Parameters (custom action inputs, flow params, job params)
export {
    PARAMETER_TYPES,
    PARAMETER_NAME_PATTERN,
    MAX_PARAMETERS,
    ParameterValuesError,
    validateParameters,
    canonicalizeParameters,
    parametersToSchema,
    checkParameterValues,
} from './definitions/parameters';
export type { ParameterDefinition, ParameterChoices, ParameterType, ParameterIssue } from './definitions/parameters';

// The shared check of a job's and an action's `run` (command, http, flow)
export { RUN_KIND_TYPES, RUN_HTTP_METHODS, MAX_RUN_COMMANDS, validateRunKind } from './definitions/run-kinds';
export type { RunKindIssue } from './definitions/run-kinds';

// Actors: who may act (flow tasks, who may start a flow)
export { actorsEmpty, actorsMatch, actorKeys, validateActors } from './definitions/actors';
export type { FlowActors, FlowActorCandidate, ActorIssue } from './definitions/actors';
export * from './events/cli-scheduled-event';
