import type { ICliCacheStore, ICliEventTransport } from '@qodalis/cli-server-abstractions';

/** What the health entry `events` says about the transport in use (contract 37): the transport's own words, else from its name. */
export function describeEventTransport(transport: Pick<ICliEventTransport, 'name' | 'describe'>): string {
    const own = transport.describe?.();
    if (own) return own;
    return { memory: 'memory', database: 'database', rabbitmq: 'RabbitMQ' }[transport.name] ?? transport.name;
}

/** What the health entry `cache` says about the store in use. */
export function describeCacheStore(store: Pick<ICliCacheStore, 'name' | 'describe'>): string {
    const own = store.describe?.();
    if (own) return own;
    return { memory: 'memory', redis: 'Redis', hybrid: 'hybrid (memory and Redis)', distributed: 'distributed' }[store.name] ?? store.name;
}
