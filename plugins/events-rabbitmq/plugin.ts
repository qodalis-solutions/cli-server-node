/**
 * The entry point of the events-rabbitmq plugin (`qodalis.entry`, `builder.addPlugin`): the server's events travel over RabbitMQ, so
 * every copy sees the others' events (broadcast) and a group of copies acts once on each event, with retry queues and dead letters
 * in the broker. Messages are CloudEvents signed with `secret` (at least 32 characters): without the url and the secret the plugin is
 * `needs-configuration` and the server stays on the memory transport. The broker is a connection of kind `rabbitmq`: the one the setting
 * `connection` names, else the environment variable `QCLI_RABBITMQ_URL`, else the default RabbitMQ connection. A host that loads the plugin
 * before the connections service exists keeps the old setting `url`.
 */
import { Router } from 'express';
import { addConfigHints, connectionTarget, describeConnectionError, preflightConnection, type CliConfigSettingDefinition, type CliConnectionTester, type CliPluginContext, type CliPluginEntryInfo, type CliPluginEntryResult, type CliResolvedConnection } from '@qodalis/cli-server-abstractions';
import { CliMigrationRunner, DatabaseScheduledEventStore, scheduledEventsMigrations, type CliDatabases } from '@qodalis/cli-server-plugin-databases';
import { RabbitEventTransport, type AmqpDriver } from './rabbit-event-transport';

export const plugin: CliPluginEntryInfo = { id: 'events-rabbitmq', package: '@qodalis/cli-server-plugin-events-rabbitmq', title: 'Events on RabbitMQ', icon: '🐇', optional: { databases: '*' } };

export const order = 40;

export const settings: CliConfigSettingDefinition[] = [
    {
        key: 'connection',
        label: 'Broker',
        description: 'The RabbitMQ connection (kind rabbitmq). Empty: the environment variable QCLI_RABBITMQ_URL, else the default RabbitMQ connection',
        type: 'connection',
        connection: { kind: 'rabbitmq', optional: true, noneLabel: 'None (the events stay in memory)', legacy: { from: 'url', type: 'rabbitmq' } },
        required: true,
        requiresRestart: true,
    },
    { key: 'secret', label: 'Signing secret', description: 'Signs every event message (HMAC-SHA256) so a copy never acts on a message it did not get from a copy of this server; at least 32 characters, the same on every copy. Default: the environment variable QCLI_EVENTS_SECRET', type: 'secret', required: true, requiresRestart: true },
    { key: 'exchange', label: 'Exchange', description: 'The topic exchange (and the prefix of the queues). Default qcli.events.<id> (the deployment id, QCLI_DEPLOYMENT_ID, is `default` when not set). Every deployment that shares this broker needs its own', type: 'string', default: 'qcli.events', requiresRestart: true, validation: { max: 100 } },
    {
        key: 'scheduleDatabase',
        label: 'Database for delayed events',
        description: 'The database where delayed events (publish with a delay) wait until they are due; empty: the default SQL connection; None: a delayed publish is refused (409 delay_needs_database)',
        type: 'connection',
        connection: { kind: 'sql', optional: true, noneLabel: 'None (delayed events refused)', legacy: { emptyMeans: 'none' } },
        requiresRestart: true,
    },
    { key: 'prefetch', label: 'Prefetch', description: "Deliveries of a group one copy handles at the same time when the group sets no limit of its own", type: 'number', default: 10, requiresRestart: true, validation: { min: 1, max: 200 } },
];

/** Form of the settings: placeholders (keys and stored values unchanged). */
addConfigHints(settings, {
    exchange: { placeholder: 'qcli.events.default' },
});

/** The settings of a server without connections (a host that loads the plugin before the connections service exists): the broker is a secret url, the database a name. */
export const legacySettings: CliConfigSettingDefinition[] = settings.map((s) => (s.key === 'connection' ? { key: 'url', label: 'Broker URL', description: 'amqp://user:password@host:5672 (amqps:// for TLS); kept as a secret, never returned. Default: the environment variable QCLI_RABBITMQ_URL', type: 'secret', required: true, requiresRestart: true } : s.key === 'scheduleDatabase' ? { key: 'scheduleDatabase', label: 'Database for delayed events', description: 'The name of a database of the databases plugin where delayed events (publish with a delay) wait until they are due. Without one, a delayed publish is refused (409 delay_needs_database)', type: 'string', default: '', requiresRestart: true, validation: { max: 64 } } : s));

/** The exchange: the setting when given, else `qcli.events.<id>` (the deployment id is `default` without the option, contract 25). */
export function eventsExchange(setting: string, deploymentId?: string): string {
    if (setting && setting !== 'qcli.events') return setting;
    return `qcli.events.${deploymentId || 'default'}`;
}

/** What a connection test can leak: the password and the connection string, and any `user:password@` of an address in the message. */
function scrubbed(resolved: CliResolvedConnection, message: string): string {
    const secrets = [
        resolved.connectionString,
        ...Object.entries(resolved.settings)
            .filter(([key, v]) => typeof v === 'string' && v.length >= 4 && /pass|key|secret|token|connectionstring/i.test(key))
            .map(([, v]) => v as string),
    ].filter((v): v is string => !!v);
    return secrets.reduce((out, secret) => out.split(secret).join('••••'), message).replace(/(:\/\/[^\s:@/]*):[^\s@/]*@/g, '$1:••••@');
}

const isMissingModule = (err: unknown): boolean => (err as { code?: string })?.code === 'MODULE_NOT_FOUND' || /Cannot find module/.test(String((err as Error)?.message ?? ''));

/** What tries a RabbitMQ connection: connects with the driver, reads the server version, closes. `driver` (or `load`) is a test's own. */
export function rabbitmqConnectionTester(driver?: AmqpDriver, load: () => AmqpDriver = () => require('amqplib') as AmqpDriver): CliConnectionTester {
    return async (resolved) => {
        if (!resolved.connectionString) return { ok: false, message: 'this connection has no connection string to open' };
        let connection: { close(): Promise<void>; connection?: { serverProperties?: { version?: unknown } } } | undefined;
        try {
            connection = (await (driver ?? load()).connect(resolved.connectionString)) as unknown as typeof connection;
            const version = connection?.connection?.serverProperties?.version;
            return { ok: true, ...(typeof version === 'string' && version ? { serverVersion: version } : {}) };
        } catch (err) {
            if (isMissingModule(err)) return { ok: false, message: 'the amqplib package is not installed' };
            return { ok: false, message: scrubbed(resolved, (await preflightConnection(resolved)) ?? describeConnectionError(err, connectionTarget(resolved), 10)) };
        } finally {
            try {
                await connection?.close();
            } catch {
                // the test result is what counts
            }
        }
    };
}

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const connections = context.connections;
    const provider = await context.settings({ title: 'Events on RabbitMQ', description: "The broker the server's events travel over", settings: connections ? settings : legacySettings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const env = (process.env.QCLI_RABBITMQ_URL ?? '').trim();
    let url: string;
    if (connections) {
        context.builder.addConnectionTester?.('rabbitmq', rabbitmqConnectionTester());
        // The connection the setting names, else the environment variable, else the default RabbitMQ connection, else what an upgrade that failed left under the old key
        const named = text('connection') !== '' && text('connection') !== 'none' ? connections.forSetting('connection') : undefined;
        const byDefault = text('connection') === '' ? connections.forSetting('connection') : undefined;
        url = named?.connectionString || env || byDefault?.connectionString || String(provider.legacyValue('url') ?? '').trim();
    } else {
        url = text('url') || env;
    }
    const secret = text('secret') || (process.env.QCLI_EVENTS_SECRET ?? '').trim();
    if (!url || secret.length < 32) {
        context.logger.warn(!url ? 'events-rabbitmq: no broker url (setting url or QCLI_RABBITMQ_URL): the events stay in memory' : 'events-rabbitmq: the signing secret (setting secret or QCLI_EVENTS_SECRET) must be at least 32 characters: the events stay in memory');
        const missing = provider.missingRequired();
        const none = !url && connections && text('connection') === 'none';
        return context.needsConfiguration(none ? ['settings.connection: no connection chosen'] : missing.length ? missing : [!url ? (connections ? 'connection' : 'url') : 'secret']);
    }
    const prefetch = Number(provider.value('settings', 'prefetch'));
    // Delayed events wait in a table of a database of the databases plugin (contract 28.1); there is no broker-side delay scheme
    // The connection the setting names (empty: the default SQL one; none: delayed events are refused); a server without connections reads the old name
    const scheduleNamed = text('scheduleDatabase');
    const scheduleDatabase = scheduleNamed === 'none' ? '' : (connections?.forSetting('scheduleDatabase')?.name ?? scheduleNamed);
    let scheduledEvents: DatabaseScheduledEventStore | undefined;
    if (scheduleDatabase) {
        const databases = context.services.get<CliDatabases>('databases');
        const runner = databases?.database(scheduleDatabase);
        if (!runner && !scheduleNamed && !databases) {
            // a default SQL connection nobody chose and no databases plugin: delayed events stay refused, quietly
        } else if (!runner) context.logger.warn(`events-rabbitmq: the databases plugin has no database named ${scheduleDatabase}: delayed events are refused`);
        else {
            const source = scheduledEventsMigrations(runner.options);
            try {
                runner.addSource(source);
            } catch {
                // already added
            }
            const own = new CliMigrationRunner(`${scheduleDatabase}:scheduled`, { connection: runner.connection, tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables }).addSource(source);
            // A failed migration (a database down at start) is tried again by the next delayed publish, not kept for good
            let attempt: Promise<void> | undefined;
            const ready = (): Promise<void> =>
                (attempt ??= own.up({ trigger: 'startup', wait: true }).then(
                    (run) => {
                        if ('status' in run && run.status === 'failed') throw new Error(`scheduled events schema: ${run.error}`);
                    },
                    (err) => {
                        attempt = undefined;
                        throw err;
                    },
                )).catch((err) => {
                    attempt = undefined;
                    throw err;
                });
            ready().catch((err) => context.logger.warn(`events-rabbitmq: the scheduled events table is not ready: ${(err as Error).message}`));
            scheduledEvents = new DatabaseScheduledEventStore(runner.connection, runner.options, ready);
        }
    }
    const transport = new RabbitEventTransport({
        url,
        secret,
        exchange: eventsExchange(text('exchange'), context.deploymentId),
        ...(Number.isFinite(prefetch) && prefetch > 0 ? { prefetch } : {}),
        ...(scheduledEvents ? { scheduledEvents } : {}),
        ...(context.options.driver ? { driver: context.options.driver as AmqpDriver } : {}),
    });
    // A result without routes: the server takes the transport from it (`MountablePlugin.eventTransport`)
    return { prefix: '/events-rabbitmq', router: Router(), eventTransport: transport } as unknown as CliPluginEntryResult;
}
