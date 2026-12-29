export { QdUsersBuilder, generatePassword } from './qd-users-builder';
export { UsersServerAuth, EXTERNAL_REQUEST, toQdUserCaller, GUARD_ONLY_NEEDS_NO_QD_ROUTES, ON_REFUSED } from './server-auth';
export type { UsersServerAuthContext, UsersServerAttachment } from './server-auth';
export { RequestAuthenticator } from './middleware/auth-middleware';
export { hashToken, isOriginAllowed, isSameOrigin, requestOrigin, RateLimiter, clientIp } from './security';
export type { UsersPluginResult } from './qd-users-builder';
export type {
    UsersModuleOptions,
    AuthAdapter,
    ExternalAuthResult,
    UsersBroadcastFn,
    User,
    CreateUserDto,
    UpdateUserDto,
    Credentials,
    Session,
    SessionMetadata,
    SessionView,
    SignInPolicy,
    SignInRefusal,
    SessionPayload,
    LoginResult,
    AuditEntry,
    AuditQueryOptions,
    Group,
    UserCounts,
    UsersStats,
    CreateGroupDto,
    UpdateGroupDto,
    ApiToken,
    ApiTokenAudience,
    ApiTokenView,
    ApiTokenUsage,
    ApiTokenUsageDay,
    TokenUsageProvider,
    QdUserCaller,
    ApiTokenCreateOptions,
    CreatedApiToken,
    CreateApiTokenResult,
    QdPermission,
    UsersPermissionCatalog,
} from './models';
export type { IQdUserStore, IQdSessionStore, IQdCredentialStore, IQdAuditStore, IQdGroupStore, IQdApiTokenStore } from './stores/interfaces';
export { pruneAudit } from './stores/interfaces';
export { usersInstalledPlugin } from './package-info';
export type { QdInstalledPlugin } from './package-info';
export { InMemoryApiTokenStore } from './stores/in-memory-api-token-store';
export { InMemoryUserStore, type InMemoryUserStoreOptions } from './stores/in-memory-user-store';
export { InMemorySessionStore } from './stores/in-memory-session-store';
export { InMemoryCredentialStore } from './stores/in-memory-credential-store';
// The audit log moved to @qodalis/server-plugin-audit; re-exported for existing imports.
export { InMemoryAuditStore, QdAuditBuilder } from '@qodalis/server-plugin-audit';
export type { QdAuditPluginResult } from '@qodalis/server-plugin-audit';
export { InMemoryGroupStore } from './stores/in-memory-group-store';
export {
    AuthService,
    toUserJson,
    isApiToken,
    tokenAudience,
    API_TOKEN_PREFIX,
    MAX_API_TOKENS_PER_USER,
    HOST_TOKENS_CREATED_BY_HOST,
    INVALID_AUDIENCE,
    HOST_TOKENS_NEED_PERMISSIONS,
    NOT_A_HOST_PERMISSION,
    EXPIRY_CONFLICT,
    HOST_TOKENS_CANNOT_USE_QD_ROUTES,
    HOST_TOKEN_REQUIRED,
    isHostToken,
    hostTokenRefused,
} from './services/auth-service';
export { ApiTokenManager } from './services/api-token-manager';
export type { AuthContext, AuthServiceOptions, UsersSessionEvent } from './services/auth-service';
export { DirectoryService, EMAIL_RE } from './services/directory-service';
export type { Caller as DirectoryCaller } from './services/directory-service';
export { hashPassword, verifyPasswordHash, PBKDF2_ITERATIONS } from './services/password-hasher';
export {
    permissionMatches,
    hasPermission,
    mergePermissions,
    UsersPermissions,
    ADMIN_GROUP,
    USERS_GROUP,
    inGroup,
    USERS_PERMISSION_ENTRIES,
    LocalPermissionCatalog,
} from './permissions';
export { createPermissionsController } from './controllers/permissions-controller';
export { HttpError } from './errors';
export {
    ACCOUNT_CONSOLE_MODULE,
    TOKENS_CONSOLE_MODULE,
    USERS_CONSOLE_MODULE,
    tokensConsolePage,
    usersConsolePages,
} from './console-page';
export { createUsersConfigProvider, UsersConfigFacts } from './users-config-provider';
/** The plugin's entry point (`builder.addPlugin(usersPluginEntry, options)`; what the marketplace loads). */
export * as usersPluginEntry from './plugin';
