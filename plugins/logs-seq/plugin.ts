/**
 * The entry point of the logs-seq plugin (`qodalis.entry`, `builder.addPlugin`): the server's console output is shipped to Seq, and (with `readHistory`) the
 * Console's Logs page and `admin logs` read their history from there through the plugin service `logs.store`. The Seq URL, API key (a secret), service
 * name and minimum level are settings read while the server starts; without a URL the plugin is `needs-configuration` and does nothing (nothing is
 * intercepted). It works without the admin plugin (a worker that only writes: `readHistory` off). A graceful shutdown sends what is queued.
 */
import { Router } from 'express';
import {
    LOGS_STORE_SERVICE,
    QD_LOG_LEVELS,
    type QdConfigSettingDefinition,
    type QdPluginContext,
    type QdPluginEntryInfo,
    type QdPluginEntryResult,
} from '@qodalis/server-abstractions';
import { logsSeqInstalledPlugin } from './package-info';
import { startSeqLogs } from './seq-logs';

export const plugin: QdPluginEntryInfo = { id: 'logs-seq', package: '@qodalis/server-plugin-logs-seq', title: 'Logs on Seq', icon: '📜' };

/** The default load order, as the .NET plugin. */
export const order = 50;

export const settings: QdConfigSettingDefinition[] = [
    { key: 'serverUrl', label: 'Seq URL', description: 'e.g. http://seq:5341', type: 'string', required: true, default: '', requiresRestart: true, validation: { pattern: '^(|https?://\\S+)$' } },
    { key: 'apiKey', label: 'API key', description: 'Kept as a secret, never returned', type: 'secret', requiresRestart: true },
    { key: 'serviceName', label: 'Service name', description: "Empty: the application's name", type: 'string', default: '', requiresRestart: true },
    { key: 'minimumLevel', label: 'Minimum level', type: 'enum', default: 'INFO', requiresRestart: true, validation: { options: [...QD_LOG_LEVELS] } },
    { key: 'readHistory', label: 'Read history', description: "The Console's Logs page reads Seq", type: 'boolean', default: true, requiresRestart: true },
];

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    const provider = await context.settings({ title: 'Logs on Seq', description: "The server's logs shipped to Seq", settings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const serverUrl = text('serverUrl');
    if (!serverUrl) {
        context.logger.warn('logs-seq: no Seq URL (the setting serverUrl): the logs are not shipped');
        return context.needsConfiguration(provider.missingRequired());
    }
    const number = (key: string): number | undefined => (typeof context.options[key] === 'number' ? (context.options[key] as number) : undefined);
    const handle = startSeqLogs({
        serverUrl,
        apiKey: text('apiKey'),
        serviceName: text('serviceName'),
        minimumLevel: text('minimumLevel'),
        readHistory: provider.value('settings', 'readHistory') !== false,
        queueLimit: number('queueLimit'),
        batchSize: number('batchSize'),
        flushIntervalMs: number('flushIntervalMs'),
        requestTimeoutMs: number('requestTimeoutMs'),
        fetch: typeof context.options.fetch === 'function' ? (context.options.fetch as typeof fetch) : undefined,
    });
    // The admin plugin looks the store up at each request, so it does not matter which of the two loads first
    if (handle.store) {
        if (context.provide) context.provide(LOGS_STORE_SERVICE, handle.store);
        else context.services.set(LOGS_STORE_SERVICE, handle.store);
    }
    // A result without routes: the server calls `dispose` on its graceful shutdown, which takes the console wrappers off and sends what is queued
    return { prefix: '/logs-seq', router: Router(), dispose: () => handle.stop(), installedPlugin: logsSeqInstalledPlugin } as unknown as QdPluginEntryResult;
}
