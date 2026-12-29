/**
 * The entry point of the messaging plugin (`qodalis.entry`, `builder.addPlugin`): `ICliMessaging.send` with queued, retried
 * delivery and failover, templates, the delivery log, suppressions and provider webhooks, with the Console's Messaging page,
 * the `messaging` commands, MCP tools and the admin API (`/api/v1/qcli/messaging`). With a `database` setting it keeps the
 * data in that database of the databases plugin (`QcliMessage*` tables); without one, in memory. Other plugins use it as
 * `context.services.get('messaging')` (an `ICliMessaging`); provider packages register their provider types on it.
 */
import { addConfigHints, type CliConfigSettingDefinition, type CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import type { CliDatabases } from '@qodalis/cli-server-plugin-databases';
import { CliMessagingBuilder, type MessagingJobScheduler } from './builder';

export const plugin: CliPluginEntryInfo = { id: 'messaging', package: '@qodalis/cli-server-plugin-messaging', title: 'Messaging', icon: '✉️' };

/** After the databases plugin and the jobs plugin whose database and scheduler it uses, before the provider packages. */
export const order = 55;

export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'database',
        label: 'Database',
        description: 'The database that keeps the messages; empty: the default SQL connection; None: in memory (lost on a restart)',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (in memory)', legacy: { emptyMeans: 'none' } },
        requiresRestart: true,
    },
    { key: 'secret', label: 'Secret', description: 'Encrypts stored provider secrets and signs unsubscribe links; keep it the same across restarts', type: 'secret', default: '', validation: { max: 200 } },
    { key: 'publicUrl', label: 'Public URL', description: 'https://api.example.com: the unsubscribe links of marketing email start with it', type: 'string', default: '', validation: { max: 500 } },
    { key: 'perRecipientPerHour', label: 'Messages per recipient per hour', description: 'Per channel and address; transactional high-priority messages are exempt; 0 turns the limit off', type: 'number', default: 20, validation: { min: 0, max: 100000 } },
    { key: 'retentionDays', label: 'Retention (days)', description: 'Delivered, sent and failed messages older than this are deleted daily', type: 'number', default: 90, validation: { min: 1, max: 3650 } },
    { key: 'maxAttachmentBytes', label: 'Largest attachments (bytes)', description: 'The most decoded bytes of attachments one message takes (10485760 = 10 MB); a send over it is refused with attachments_too_large', type: 'number', default: 10485760, validation: { min: 1, max: 104857600 } },
    { key: 'devProvider', label: 'Development provider', description: 'console: log every message; capture: keep it in the capture inbox; empty: none (add providers in the Console or code)', type: 'enum', default: '', validation: { options: ['', 'console', 'capture'] } },
];

/** Form of the settings: the secret is a secret (kept server-side, never returned), the development provider a choice, units and placeholders (keys unchanged). */
addConfigHints(settings, {
    publicUrl: { placeholder: 'https://api.example.com' },
    perRecipientPerHour: { unit: 'messages' },
    retentionDays: { unit: 'days' },
    maxAttachmentBytes: { unit: 'bytes' },
});
/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the database is a name. */
export const legacySettings: CliConfigSettingDefinition[] = settings.map((s) => (s.key === 'database' ? { key: 'database', label: 'Database', description: 'The name of a database of the databases plugin that keeps the messages; empty: in memory (lost on a restart)', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } } : s));

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const provider = await context.settings({ title: 'Messaging', description: 'Email, SMS, push and chat through providers', settings: context.connections ? settings : legacySettings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const builder = new CliMessagingBuilder();
    // The connection the setting names (empty: the default SQL one; none: no database); a server without connections reads the old name
    const named = text('database');
    const chosen = named === 'none' ? '' : (context.connections?.forSetting('database')?.name ?? named);
    const databases = chosen ? context.services.get<CliDatabases>('databases') : undefined;
    if (chosen && !databases) {
        if (named) throw new Error('the databases plugin is not loaded: add it (builder.addPlugin) before messaging, or empty the database setting');
        context.logger.warn('messaging: the databases plugin is not loaded: the messages stay in memory');
    }
    const database = databases ? chosen : '';
    if (database && databases) {
        builder.useDatabase(databases, database, { ...(context.options.tablePrefix ? { tablePrefix: String(context.options.tablePrefix) } : {}) });
    }
    if (text('secret')) builder.secret(text('secret'));
    if (text('publicUrl')) builder.publicUrl(text('publicUrl'));
    const perHour = Number(provider.value('settings', 'perRecipientPerHour'));
    if (Number.isFinite(perHour)) builder.perRecipientPerHour(perHour);
    const days = Number(provider.value('settings', 'retentionDays'));
    if (Number.isFinite(days) && days > 0) builder.retentionDays(days);
    const maxAttachmentBytes = Number(provider.value('settings', 'maxAttachmentBytes'));
    if (Number.isFinite(maxAttachmentBytes) && maxAttachmentBytes > 0) builder.maxAttachmentBytes(maxAttachmentBytes);
    builder.setAudit((entry) => context.audit(entry)).setLogger(context.logger).useJobs(context.services.get<MessagingJobScheduler>('jobs.scheduler'));
    const dev = text('devProvider');
    const resolver = context.options.recipientResolver;
    if (typeof resolver === 'function') builder.setRecipientResolver(resolver as never);
    const configure = context.options.configure as ((builder: CliMessagingBuilder) => void) | undefined;
    if (typeof configure === 'function') configure(builder);
    const result = builder.build();
    await result.ready;
    if (dev === 'console' || dev === 'capture') result.service.addBuiltinProvider(dev, dev, 1000);
    context.services.set('messaging', result.service);
    // Waits for the sends in flight (up to 30 s) on every stop: a restart, SIGTERM, SIGINT or the server closing
    (context.restart as { onShutdown?(name: string, fn: () => unknown, timeoutMs?: number): void }).onShutdown?.('messaging', () => result.dispose(), 35_000);
    return result;
}
