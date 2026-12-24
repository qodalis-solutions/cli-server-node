export {
    gitHubIdentityProvider,
    gitHubSettingDefinitions,
    createGitHubSettingsProvider,
    GITHUB_PROVIDER_ID,
    GITHUB_SETTINGS_ID,
    DEFAULT_GITHUB_SCOPES,
} from './github';
export type { GitHubIdentityOptions } from './github';
/** The plugin's entry point (`builder.addPlugin(gitHubIdentityPluginEntry)`; what the marketplace loads). */
export * as gitHubIdentityPluginEntry from './plugin';
