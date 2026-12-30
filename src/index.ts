// Abstractions
export {
    ICliCommandAuthor,
    CliCommandAuthor,
    DefaultLibraryAuthor,
    CliProcessCommand,
    splitShellWords,
    joinShellWords,
    getPositionals,
    getPositionalText,
    quoteShellWord,
    ICliCommandParameterDescriptor,
    CliCommandParameterDescriptor,
    ICliCommandProcessor,
    CliCommandProcessor,
    ICliModule,
    CliModule,
    ICliProcessorFilter,
    QdTablePage,
    QdPageRequest,
    QdPaging,
    DEFAULT_TAKE,
    MAX_TAKE,
} from './abstractions';

// Models
export {
    CliServerOutput,
    CliServerResponse,
    CliServerCommandDescriptor,
    CliServerCommandParameterDescriptorDto,
    CliServerCommandExampleDto,
} from './models';

// Services
export {
    ICliCommandRegistry,
    CliCommandRegistry,
    ICliResponseBuilder,
    CliResponseBuilder,
    ICliCommandExecutorService,
    CliCommandExecutorService,
    CliCommandExecutorOptions,
    CliCommandUsageStats,
    CliCommandUsage,
    CliCommandUsageStatsResponse,
    CliOutputLimits,
    DEFAULT_MAX_TABLE_ROWS,
    QdEventSocketManager,
    QdShellSessionManager,
    QdShellSessionInfo,
    QdLogSocketManager,
    QdShellOptions,
    QdShellEnvOptions,
    QdShellAuthMode,
    QdShellAuthorizeContext,
    ShellCloseCodes,
} from './services';

// Server events
export { QdEventBus, publishCommandExecuted } from './services';
export { CliPluginCommandExecutorService, parseRawCommand } from './services/cli-plugin-command-executor';
export { QdEventCatalog, EVENTS_CATALOG_SERVICE } from './events/qd-event-catalog';
export { QdEventSubscribersRegistry } from './events/qd-event-subscribers';
export { MemoryEventTransport } from './events/memory-event-transport';
export { CustomEventTypes } from './events/custom-event-types';
export { withFileStorageEvents } from './filesystem/file-storage-events';
export {
    QdEvent,
    QdEventAudience,
    QdEventHandler,
    QdEventPublishOptions,
    QdEventDeclaration,
    QdEventAudienceSpec,
    QdEventSubscribeOptions,
    QdEventGroup,
    QdEventGroupStats,
    QdEventDeadLetter,
    QdEventTransportHost,
    QdEventTransportStats,
    IQdEventTransport,
    eventFields,
    IQdEventBus,
    QdEventBroadcastFn,
    QdEventPermissions,
    qdEventPatternMatches,
    toQdEventMessage,
    qdEventBusFromBroadcast,
    qdEventBusWithSource,
    resolveQdEventBus,
} from '@qodalis/server-abstractions';

// Server auth (implemented by the users plugin)
export {
    QdServerAuthContext,
    QdServerAuthError,
    QdServerAuditEntry,
    QdServerSessionEvent,
    QdServerRuntimeOptions,
    IQdServerAuth,
    QdServerPermissions,
    authHasPermission,
    HOST_TOKENS_CANNOT_USE_QD_ROUTES,
    isOriginAllowed,
    isSameOrigin,
    requestOrigin,
    clientAddress,
    trustedProxyHops,
    createServerAuthGate,
    ServerAuthGateOptions,
    requiredServerPermissions,
    authorizeWsUpgrade,
    rejectUpgrade,
    hostTokenRefusal,
    isQdRoute,
    isUnderPrefix,
    ANONYMOUS_ADMIN_PERMISSIONS,
    anonymousAdminRefusal,
} from './auth';

// Tool service (in process)
export { createQdTools, QD_TOOLS_SERVICE, QdToolNotFoundError, QdTools, QdToolInfo, QdToolClass, QdToolOrigin } from './tools/qd-tools';

// MCP endpoint
export {
    QdMcpOptions,
    MCP_PROTOCOL_VERSIONS,
    MCP_SERVER_NAME,
    MCP_SERVER_VERSION,
    createMcpController,
    createMcpPreGate,
    resolveMcpOptions,
    collectMcpTools,
    collectMcpToolEntries,
    isMcpToolAllowed,
    McpTool,
    McpToolProvider,
    McpToolResult,
    McpToolCallContext,
    McpToolAnnotations,
    McpInputSchema,
    McpPropertySchema,
    mcpObjectSchema,
    mcpError,
    mcpJson,
    validateMcpArguments,
    renderOutputsAsText,
    describePage,
    CommandsMcpToolProvider,
    ServerMcpToolProvider,
    FilesystemMcpToolProvider,
    DataExplorerMcpToolProvider,
    JobsMcpToolProvider,
    ConfigMcpToolProvider,
    mcpToolName,
} from './mcp';

// Config providers
export {
    QdConfigRegistry,
    QdConfigService,
    QdConfigServiceOptions,
    QdConfigAuditSink,
    QdConfigAuditChange,
    CliConfigCommandProcessor,
    QdServerConfigProvider,
    QdHostConfigProvider,
    QdHostEnvironmentOptions,
    QdHostOption,
    isSecretEnvironmentVariable,
    createCorsConfigProvider,
    createMcpConfigProvider,
    createFilesystemConfigProvider,
    QdCorsMode,
    DEFAULT_CONFIG_PROVIDER_ORDER,
} from './config';
export {
    QdConfigEntryType,
    QdConfigSource,
    QdConfigValue,
    QdConfigValidation,
    QdConfigEntry,
    QdConfigSection,
    QdConfigContext,
    IQdConfigProvider,
    IQdConfigWriter,
    QdConfigErrors,
    QdConfigUpdateResult,
    QdConfigEntryView,
    QdConfigSectionView,
    QdConfigProviderView,
    QdConfigUpdateRequest,
    QdConfigUpdateResponse,
    QdConfigError,
    QdConfigStoreUnavailableError,
    QdConfigConflictError,
    QdConfigValidationError,
    QdConfigPermissions,
    QD_CONFIG_CHANGED_EVENT,
    QD_CONFIG_AUDIT_EVENT,
    IQdConfigService,
    IQdConfigStore,
    QdConfigStoredSection,
    InMemoryConfigStore,
    JsonFileConfigStore,
    JsonFileConfigStoreOptions,
    QdConfigStoreKind,
    QdConfigStoreDescription,
    QdConfigStorageKind,
    QdConfigProviderStorage,
    QdConfigListView,
    describeQdConfigStore,
    describeQdConfigStoreLine,
    describeQdConfigStoreName,
    QdStoredConfigProvider,
    QdStoredConfigProviderOptions,
    QdConfigSettingDefinition,
    QdConfigSectionDefinition,
    createCustomConfigProvider,
    qdConfigContext,
} from '@qodalis/server-abstractions';

// Output v2: typed blocks, the output object of `handleOutputAsync`, prompts, the downgrade to v1
export {
    CliOutputTone,
    CliOutputIconName,
    CliOutputSpan,
    CliOutputColumn,
    CliOutputColumnType,
    CliOutputCellValue,
    CliOutputLinkValue,
    CliOutputKeyValueEntry,
    CliOutputTreeNode,
    CliOutputBadge,
    CliOutputBarItem,
    CliOutputAction,
    CliOutputCalloutTone,
    CliOutputBlock,
    CliOutputTextBlock,
    CliOutputTableBlock,
    CliOutputProgressBlock,
    CLI_OUTPUT_VERSION,
    formatCell,
    downgradeOutput,
    downgradeSequence,
    collectOutputBlocks,
    CliOutputV1Filter,
    renderOutputText,
    describeTablePage,
    ICliOutput,
    ICliOutputProgress,
    CliOutput,
    CliOutputOptions,
    CliOutputTableOptions,
    CliOutputKeyValueInput,
    CliCollectingOutput,
    CliStreamingOutput,
    CliPromptKind,
    CliPromptOption,
    CliPromptRequest,
    CliPromptAnswer,
    CliPromptAsker,
    CliPromptUnavailableError,
    QdSessionUnavailableError,
    runCliOutputMethod,
    hasOutputMethod,
    col,
    span,
    icon,
    columnKey,
} from '@qodalis/server-abstractions';
export { CliPromptStreams, CliPromptStream, DEFAULT_PROMPT_TIMEOUT_SECONDS } from './services/cli-prompt-streams';

// Controllers
export { createQdController, QdControllerOptions } from './controllers/qd-controller';
export { createQdVersionController } from './controllers/qd-version-controller';
export { createFilesystemRouter } from './controllers/filesystem-controller';

// Extensions
export { QdBuilder } from './extensions';

// Permission catalog
export {
    QdPermission,
    QdPermissionInput,
    QdPermissionSurface,
    QdPermissionCatalog,
    CORE_PERMISSIONS,
} from './permissions/qd-permission-catalog';

// Jobs plugin (re-export for backward compatibility)
export {
    QdJobsBuilder,
    QdJobScheduler,
    QdJobExecutionContext,
    QdJobLogger,
    InMemoryJobStorageProvider,
    JobDto,
    JobError,
    parseInterval,
    createQdJobsController,
} from '@qodalis/server-plugin-jobs';

// Filesystem (legacy)
export { FileSystemOptions, FileSystemApiOptions, DEFAULT_MAX_UPLOAD_BYTES, FileSystemPathValidator } from './filesystem';

// Filesystem plugin
export {
    IFileStorageProvider,
    FileEntry,
    FileStat,
    InMemoryFileStorageProvider,
    OsFileStorageProvider,
    OsProviderOptions,
    FileSystemModule,
    FileNotFoundError,
    PermissionDeniedError,
    FileExistsError,
    NotADirectoryError,
    IsADirectoryError,
} from '@qodalis/server-plugin-filesystem';

// Filesystem JSON provider
export { JsonFileStorageProvider, JsonFileProviderOptions } from '@qodalis/server-plugin-filesystem-json';

// Filesystem SQLite provider
export { SqliteFileStorageProvider, SqliteProviderOptions } from '@qodalis/server-plugin-filesystem-sqlite';

// Filesystem S3 provider
export { S3FileStorageProvider, S3ProviderOptions } from '@qodalis/server-plugin-filesystem-s3';

// Processors
export { CliHttpCommandProcessor } from './processors/cli-http-command-processor';

// Utilities
export { Logger, createLogger } from './utils/logger';

// Server factory
export { getQdCaller, runAsQdCaller } from './auth/qd-caller';
export { createQdServer, QdServerOptions, QdServerResult, QdServerMcp, MountablePlugin } from './create-qd-server';
export {
    ServerErrorPagesService,
    ErrorPageStatus,
    ERROR_PAGE_STATUSES,
    ERROR_PAGE_MAX_BYTES,
    ERROR_PAGE_CSP,
    ERROR_PAGE_LANGUAGES,
    defaultErrorPage,
    fillErrorPage,
    errorPageRefusal,
    pickLanguage,
    wantsHtmlPage,
} from './error-pages/error-pages';

// Restart: the pending list, the modes and the graceful shutdown
export {
    QdServerRestart,
    QdServerRestartOptions,
    QdServerRestartContext,
    QdServerRestartRuntime,
    QdServerRestartServices,
    DEFAULT_RESTART_EXIT_CODE,
    DEFAULT_RESTART_DRAIN_TIMEOUT_MS,
    RESTART_NOT_SUPPORTED,
    detectSupervisor,
    createRestartController,
} from './restart';
export {
    QD_SERVER_RESTART_PERMISSION,
    QD_SERVER_RESTART_REQUIRED_EVENT,
    QD_SERVER_RESTARTING_EVENT,
    QD_SERVER_RESTART_AUDIT_EVENT,
    QD_SERVER_RESTART_CLOSE_CODE,
    QdServerRestartMode,
    QdServerSupervisor,
    QdRestartRequirement,
    QdRestartRequirementInput,
    QdServerRestartStatus,
    QdServerRestartRequest,
    QdServerRestartError,
    IQdServerRestart,
} from '@qodalis/server-abstractions';
// Server plugins installed at runtime (from the marketplace): the loader and the entry point contract
export {
    QdServerPlugins,
    QdServerPluginsOptions,
    QdServerPluginsHost,
    DEFAULT_DATA_DIR,
    QD_DATA_DIR_ENV,
    resolveDataDir,
    SHARED_PACKAGES,
    isValidServerPluginName,
    isValidServerPluginPackage,
    isValidServerPluginVersion,
    serverPluginEntryPath,
    serverPluginManifestOf,
} from './server-plugins';
export {
    QD_SERVER_PLUGIN_KIND,
    QD_SERVER_PLUGINS_DIR,
    QD_SERVER_PLUGINS_FILE,
    QD_PLUGINS_INSTALL_PERMISSION,
    QdServerPluginManifest,
    QdPluginLogger,
    QdPluginBuilder,
    QdPluginSettingsOptions,
    QdPluginContext,
    QdPluginEntryResult,
    QdPluginEntry,
    QdServerPluginRecord,
    QdServerPluginStatus,
    QdServerPluginState,
    IQdServerPlugins,
} from '@qodalis/server-abstractions';
export * from './notifications';
export * from './health';
