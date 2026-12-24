export { CliIdentityBuilder } from './builder';
export type { CliIdentityPluginResult } from './builder';
export { IdentityService, IDENTITY_PREFIX, INTENT_TTL_SECONDS, baseName, pickUserName, placeholderEmail } from './service';
export type { IdentityServiceOptions, IdentityLogger, ProviderView, LinkView } from './service';
export { InMemoryIdentityStore } from './memory-store';
export {
    IdentityProviderError,
    IdentityLinkConflictError,
    isLinkConflict,
    IDENTITY_ERROR_CODES,
    KNOWN_ICONS,
    PROVIDER_ID_PATTERN,
} from './model';
export type {
    ICliIdentityProvider,
    ICliIdentityStore,
    IdentityProfile,
    IdentityLink,
    IdentitySignUpHook,
    IdentityErrorCode,
    AuthorizeContext,
    ProfileContext,
} from './model';
export { DEFAULT_SETTINGS as IDENTITY_DEFAULT_SETTINGS, identitySettingDefinitions, createIdentitySettingsProvider, readIdentitySettings, IDENTITY_SETTINGS_ID } from './settings';
export type { IdentitySettings } from './settings';
export { COOKIE_NAME as IDENTITY_COOKIE_NAME, COOKIE_PATH as IDENTITY_COOKIE_PATH, deriveCookieKey, sealCookie, openCookie } from './cookie';
export type { AttemptCookie } from './cookie';
export { DEFAULT_RETURN_TO, validateReturnTo, withQuery, withToken, toAscii, normalizeOrigins, originOf } from './return-to';
export { identityInstalledPlugin } from './package-info';
/** The plugin's entry point (`builder.addPlugin(identityPluginEntry, options)`; what the marketplace loads). */
export * as identityPluginEntry from './plugin';
