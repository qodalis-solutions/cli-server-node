import type { QdPluginContext, QdPluginEntryInfo, QdPluginEntryResult } from '@qodalis/server-abstractions';
import type { MessagingService } from '@qodalis/server-plugin-messaging';
import { resendProviderType } from './provider';

export const plugin: QdPluginEntryInfo = { id: 'messaging-resend', package: '@qodalis/server-plugin-messaging-resend', title: 'Messaging: Resend', icon: '✉️' };

/** After the messaging plugin (55). */
export const order = 60;

/** Adds the `resend` provider type to the messaging plugin: providers of this type are then created in the Console or in code. */
export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const messaging = context.services.get<MessagingService>('messaging');
    if (!messaging) throw new Error('the messaging plugin is not loaded: add it (builder.addPlugin) before messaging-resend');
    messaging.registerProviderType(resendProviderType);
}
