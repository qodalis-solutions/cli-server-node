import type { QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import type { MessagingService } from '@qodalis/server-plugin-messaging';
import { smtpProviderType } from './provider';

export const plugin: QdPluginEntryInfo = { id: 'messaging-smtp', package: '@qodalis/server-plugin-messaging-smtp', title: 'Messaging: SMTP', icon: '✉️' };

/** After the messaging plugin (55). */
export const order = 60;

/** Adds the `smtp` provider type to the messaging plugin: providers of this type are then created in the Console or in code. */
export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const messaging = context.services.get<MessagingService>('messaging');
    if (!messaging) throw new Error('the messaging plugin is not loaded: add it (builder.addPlugin) before messaging-smtp');
    messaging.registerProviderType(smtpProviderType);
}
