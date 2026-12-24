/**
 * The entry point of the identity-github plugin (`qodalis.entry`, `builder.addPlugin`): "Continue with GitHub" for the
 * identity plugin. It registers the GitHub provider on the shared `identity` service. Settings: provider `identity-github`
 * (`clientId`, `clientSecret`, `enabled`, `allowedOrganizations`); `baseUrl`, `apiUrl`, `scopes` and `timeoutMs` are code options.
 */
import type { CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import type { CliIdentityPluginResult } from '@qodalis/cli-server-plugin-identity';
import { GITHUB_SETTINGS_ID, gitHubIdentityProvider, gitHubSettingDefinitions } from './github';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: CliPluginEntryInfo = {
    id: 'identity-github',
    package: '@qodalis/cli-server-plugin-identity-github',
    title: 'Identity: GitHub',
    icon: '🐙',
    requires: { identity: '*' },
};

/** After the identity plugin (72), whose service it registers on. */
export const order = 73;

/** Its settings (code options of the same keys are their defaults). */
export const settings = gitHubSettingDefinitions();

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const identity = context.services.get<CliIdentityPluginResult>('identity');
    if (!identity) throw new Error('the identity plugin is not loaded: add it before identity-github');
    const provider = await context.settings({ id: GITHUB_SETTINGS_ID, title: 'Identity: GitHub', description: 'Sign in with GitHub', settings });
    const o = context.options;
    identity.addProvider(
        gitHubIdentityProvider({
            settings: provider,
            ...(typeof o.baseUrl === 'string' ? { baseUrl: o.baseUrl } : {}),
            ...(typeof o.apiUrl === 'string' ? { apiUrl: o.apiUrl } : {}),
            ...(Array.isArray(o.scopes) ? { scopes: o.scopes as string[] } : {}),
            ...(typeof o.timeoutMs === 'number' ? { timeoutMs: o.timeoutMs } : {}),
        }),
    );
    return undefined;
}
