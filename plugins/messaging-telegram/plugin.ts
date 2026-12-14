import type { CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import type { MessagingService } from '@qodalis/cli-server-plugin-messaging';
import { telegramProviderType } from './provider';

export const plugin: CliPluginEntryInfo = { id: 'messaging-telegram', package: '@qodalis/cli-server-plugin-messaging-telegram', title: 'Messaging: Telegram', icon: '✉️' };

/** After the messaging plugin (55). */
export const order = 60;

/** Adds the `telegram` provider type to the messaging plugin: providers of this type are then created in the Console or in code. */
export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const messaging = context.services.get<MessagingService>('messaging');
    if (!messaging) throw new Error('the messaging plugin is not loaded: add it (builder.addPlugin) before messaging-telegram');
    messaging.registerProviderType(telegramProviderType);
}
