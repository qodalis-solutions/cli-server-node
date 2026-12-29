/**
 * The entry point of the identity plugin (`qodalis.entry`, `builder.addPlugin`): sign-in, sign-up and linking with
 * external providers, on top of the users plugin. The plugin ships no provider: each one is its own plugin
 * (`identity-github`) and registers itself on the shared `identity` service, so the order of the entries is
 * users, identity, then the providers. The links are kept in memory, or in the store `users-postgres` shares
 * (`identity.store`). Settings: provider `identity` (sign-up, groups, link by email, email domains, password form);
 * `publicUrl`, `secret`, `allowedReturnOrigins`, `onSignUp`, `store` and `providers` are code options (the first three
 * also the environment: `QD_IDENTITY_PUBLIC_URL`, `QD_IDENTITY_SECRET`, `QD_IDENTITY_RETURN_ORIGINS`, comma separated).
 */
import type { QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import type { UsersPluginResult } from '@qodalis/server-plugin-users';
import { QdIdentityBuilder } from './builder';
import type { IQdIdentityProvider, IQdIdentityStore, IdentitySignUpHook } from './model';
import { identitySettingDefinitions } from './settings';

/** The plugin, for `builder.addPlugin(entry, options)` (the marketplace's record says it for an installed copy). */
export const plugin: QdPluginEntryInfo = {
    id: 'identity',
    package: '@qodalis/server-plugin-identity',
    title: 'Identity',
    icon: '🪪',
    requires: { users: '*' },
    provides: ['identity'],
};

/** After the users plugin and its stores, before the provider plugins (73). */
export const order = 72;

/** The service the identity plugin is shared as (a provider plugin calls `addProvider` on it). */
export const IDENTITY_SERVICE = 'identity';
/** A store `users-postgres` shares (an `IQdIdentityStore`); the identity plugin takes it. */
export const IDENTITY_STORE_SERVICE = 'identity.store';

/** Its settings (code options of the same keys are their defaults). */
export const settings = identitySettingDefinitions();

const list = (value: string | undefined) => (value ?? '').split(',').map((v) => v.trim()).filter(Boolean);

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const users = context.services.get<UsersPluginResult>('users');
    if (!users) throw new Error('the users plugin is not loaded: add it before identity');
    const provider = await context.settings({ id: 'identity', title: 'Identity', description: 'Sign-in with external providers: sign-up, linking and the password form', settings });
    const opt = context.options;
    const builder = new QdIdentityBuilder().useSettingsProvider(provider).useEventBus(context.eventBus).setLogger({ warn: (m) => context.logger.warn(m), error: (m) => context.logger.error(m) });
    const publicUrl = (typeof opt.publicUrl === 'string' && opt.publicUrl) || process.env.QD_IDENTITY_PUBLIC_URL;
    if (publicUrl) builder.setPublicUrl(publicUrl);
    const secret = (typeof opt.secret === 'string' && opt.secret) || process.env.QD_IDENTITY_SECRET;
    if (secret) builder.setSecret(secret);
    builder.allowReturnOrigins(...(Array.isArray(opt.allowedReturnOrigins) ? (opt.allowedReturnOrigins as string[]) : list(process.env.QD_IDENTITY_RETURN_ORIGINS)));
    if (typeof opt.onSignUp === 'function') builder.onSignUp(opt.onSignUp as IdentitySignUpHook);
    const store = (opt.store as IQdIdentityStore | undefined) ?? context.services.get<IQdIdentityStore>(IDENTITY_STORE_SERVICE);
    if (store) builder.setStore(store);
    for (const p of (opt.providers as IQdIdentityProvider[] | undefined) ?? []) builder.addProvider(p);
    const result = builder.build(users);
    if (typeof context.provide === 'function') context.provide(IDENTITY_SERVICE, result);
    else context.services.set(IDENTITY_SERVICE, result);
    (context.restart as { onShutdown?(name: string, fn: () => unknown): void }).onShutdown?.('identity', () => result.dispose());
    return result;
}
