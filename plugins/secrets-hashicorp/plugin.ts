/**
 * The entry point of the secrets-hashicorp plugin (`qodalis.entry`, `builder.addPlugin`): registers the backend `hashicorp-vault` so a mount
 * (`secrets mount-add vault/prod --backend hashicorp-vault`, the Console's Secrets page or `builder.addSecretMount`) can attach a Vault KV
 * engine to a folder of the vault. The plugin has no settings of its own: the form of a mount is the backend's `settings`.
 */
import type { CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import { hashicorpVaultBackend } from './hashicorp';

export const plugin: CliPluginEntryInfo = { id: 'secrets-hashicorp', package: '@qodalis/cli-server-plugin-secrets-hashicorp', title: 'Secrets: HashiCorp Vault', icon: '🔐' };

/** After the core (the vault exists before plugins load). */
export const order = 74;

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const add = context.builder.addSecretBackend;
    if (!add) throw new Error('this server has no secret backends: upgrade the server before adding secrets-hashicorp');
    add.call(context.builder, hashicorpVaultBackend());
    return undefined;
}
