/**
 * The entry point of the secrets-azure plugin (`qodalis.entry`, `builder.addPlugin`): registers the backend `azure-key-vault` so a mount
 * (`secrets mount-add <folder> --backend azure-key-vault`, the Console's Secrets page or `builder.addSecretMount`) can attach an Azure Key Vault to a folder of the vault.
 * The plugin has no settings of its own: the form of a mount is the backend's `settings`.
 */
import type { QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import { azureKeyVaultBackend } from './azure';

export const plugin: QdPluginEntryInfo = { id: 'secrets-azure', package: '@qodalis/server-plugin-secrets-azure', title: 'Secrets: Azure Key Vault', icon: '🔑' };

/** After the core (the vault exists before plugins load). */
export const order = 76;

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const add = context.builder.addSecretBackend;
    if (!add) throw new Error('this server has no secret backends: upgrade the server before adding secrets-azure');
    add.call(context.builder, azureKeyVaultBackend());
    return undefined;
}
