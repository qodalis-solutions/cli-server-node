/**
 * The entry point of the secrets-aws plugin (`qodalis.entry`, `builder.addPlugin`): registers the backend `aws-secrets-manager` so a mount
 * (`secrets mount-add <folder> --backend aws-secrets-manager`, the Console's Secrets page or `builder.addSecretMount`) can attach AWS Secrets Manager to a folder of the vault.
 * The plugin has no settings of its own: the form of a mount is the backend's `settings`.
 */
import type { CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import { awsSecretsBackend } from './aws';

export const plugin: CliPluginEntryInfo = { id: 'secrets-aws', package: '@qodalis/cli-server-plugin-secrets-aws', title: 'Secrets: AWS Secrets Manager', icon: '☁️' };

/** After the core (the vault exists before plugins load). */
export const order = 75;

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const add = context.builder.addSecretBackend;
    if (!add) throw new Error('this server has no secret backends: upgrade the server before adding secrets-aws');
    add.call(context.builder, awsSecretsBackend());
    return undefined;
}
