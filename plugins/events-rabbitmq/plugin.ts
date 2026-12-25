/**
 * The entry point of the events-rabbitmq plugin (`qodalis.entry`, `builder.addPlugin`): the server's events travel over RabbitMQ, so
 * every copy sees the others' events (broadcast) and a group of copies acts once on each event, with retry queues and dead letters
 * in the broker. Messages are CloudEvents signed with `secret` (at least 32 characters): without the url and the secret the plugin is
 * `needs-configuration` and the server stays on the memory transport.
 */
import { Router } from 'express';
import type { ICliConfigStore, CliConfigSettingDefinition, CliPluginContext, CliPluginEntryInfo, CliPluginEntryResult } from '@qodalis/cli-server-abstractions';
import { RabbitEventTransport, type AmqpDriver, type GroupStateStore } from './rabbit-event-transport';

export const plugin: CliPluginEntryInfo = { id: 'events-rabbitmq', package: '@qodalis/cli-server-plugin-events-rabbitmq', title: 'Events on RabbitMQ', icon: '🐇' };

export const order = 40;

export const settings: CliConfigSettingDefinition[] = [
    { key: 'url', label: 'Broker URL', description: 'amqp://user:password@host:5672 (amqps:// for TLS); kept as a secret, never returned. Default: the environment variable QCLI_RABBITMQ_URL', type: 'secret', required: true, requiresRestart: true },
    { key: 'secret', label: 'Signing secret', description: 'Signs every event message (HMAC-SHA256) so a copy never acts on a message it did not get from a copy of this server; at least 32 characters, the same on every copy. Default: the environment variable QCLI_EVENTS_SECRET', type: 'secret', required: true, requiresRestart: true },
    { key: 'exchange', label: 'Exchange', description: 'The topic exchange (and the prefix of the queues). Default qcli.events.<id> (the deployment id, QCLI_DEPLOYMENT_ID, is `default` when not set). Every deployment that shares this broker needs its own', type: 'string', default: 'qcli.events', requiresRestart: true, validation: { max: 100 } },
    { key: 'prefetch', label: 'Prefetch', description: "Deliveries of a group one copy handles at the same time when the group sets no limit of its own", type: 'number', default: 10, requiresRestart: true, validation: { min: 1, max: 200 } },
];

/** The exchange: the setting when given, else `qcli.events.<id>` (the deployment id is `default` without the option, contract 25). */
export function eventsExchange(setting: string, deploymentId?: string): string {
    if (setting && setting !== 'qcli.events') return setting;
    return `qcli.events.${deploymentId || 'default'}`;
}

/**
 * The paused groups kept in the plugins' config store (contract 28.2): read at start and every 60 s, written on a pause or resume. `durable` is
 * false when that store is in memory, so the answer of a pause tells the person it does not survive a restart.
 */
export function groupStateStore(store: ICliConfigStore, id: string): GroupStateStore {
    return {
        durable: store.source !== 'runtime',
        read: async () => {
            const stored = (await store.read(id, 'groups')).values.paused;
            return typeof stored === 'string' && stored ? stored.split(',') : [];
        },
        write: async (paused) => void (await store.write(id, 'groups', { paused: paused.length ? paused.join(',') : null })),
    };
}

export async function createPlugin(context: CliPluginContext): Promise<CliPluginEntryResult> {
    const provider = await context.settings({ title: 'Events on RabbitMQ', description: "The broker the server's events travel over", settings });
    const text = (key: string) => String(provider.value('settings', key) ?? '').trim();
    const url = text('url') || (process.env.QCLI_RABBITMQ_URL ?? '').trim();
    const secret = text('secret') || (process.env.QCLI_EVENTS_SECRET ?? '').trim();
    if (!url || secret.length < 32) {
        context.logger.warn(!url ? 'events-rabbitmq: no broker url (setting url or QCLI_RABBITMQ_URL): the events stay in memory' : 'events-rabbitmq: the signing secret (setting secret or QCLI_EVENTS_SECRET) must be at least 32 characters: the events stay in memory');
        const missing = provider.missingRequired();
        return context.needsConfiguration(missing.length ? missing : [!url ? 'url' : 'secret']);
    }
    const prefetch = Number(provider.value('settings', 'prefetch'));
    const transport = new RabbitEventTransport({
        url,
        secret,
        exchange: eventsExchange(text('exchange'), context.deploymentId),
        ...(Number.isFinite(prefetch) && prefetch > 0 ? { prefetch } : {}),
        ...(context.pluginSettingsStore ? { groupStates: groupStateStore(context.pluginSettingsStore, plugin.id) } : {}),
        ...(context.options.driver ? { driver: context.options.driver as AmqpDriver } : {}),
    });
    // A result without routes: the server takes the transport from it (`MountablePlugin.eventTransport`)
    return { prefix: '/events-rabbitmq', router: Router(), eventTransport: transport } as unknown as CliPluginEntryResult;
}
