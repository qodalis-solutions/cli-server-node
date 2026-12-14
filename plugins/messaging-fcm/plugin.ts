import type { CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import type { MessagingService } from '@qodalis/cli-server-plugin-messaging';
import { fcmProviderType } from './provider';

export const plugin: CliPluginEntryInfo = { id: 'messaging-fcm', package: '@qodalis/cli-server-plugin-messaging-fcm', title: 'Messaging: FCM', icon: '✉️' };

/** After the messaging plugin (55). */
export const order = 60;

/** Adds the `fcm` provider type to the messaging plugin: providers of this type are then created in the Console or in code. */
export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const messaging = context.services.get<MessagingService>('messaging');
    if (!messaging) throw new Error('the messaging plugin is not loaded: add it (builder.addPlugin) before messaging-fcm');
    messaging.registerProviderType(fcmProviderType);
}
