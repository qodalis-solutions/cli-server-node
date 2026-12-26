/** The shared vectors of contract 35.8 (cache part: `cache:invalidated`): what is published and what a receiving copy removes. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { cacheInvalidationEvents, type CacheChange, type CliEvent, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import { CliCache } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-cache-one-mechanism-vectors.json'), 'utf8')) as {
    cacheInvalidated: {
        origin: string;
        published: Array<{ name: string; change: CacheChange; expected: unknown[]; operation?: { op: string; key?: string; tag?: string; prefix?: string } }>;
        received: Array<{ name: string; entries: Array<{ key: string; tags?: string[] }>; event: Record<string, unknown>; remaining: string[]; receiver?: string }>;
    };
};
const part = vectors.cacheInvalidated;

/** A bus that records what is published and hands the subscribed handler to the test. */
function fakeBus() {
    const published: Array<Record<string, unknown>> = [];
    const handlers: Array<(event: CliEvent) => unknown> = [];
    const bus: ICliEventBus = {
        publish: async (_type, data) => void published.push(JSON.parse(JSON.stringify(data))),
        subscribe: (_pattern, handler) => {
            handlers.push(handler as never);
            return () => undefined;
        },
    };
    return { bus, published, handlers };
}

describe('cache:invalidated vectors: what is published', () => {
    for (const c of part.published) {
        it(c.name, async () => {
            expect(cacheInvalidationEvents(part.origin, c.change)).toEqual(c.expected);
            if (!c.operation) return;
            // The same through the cache service
            const { bus, published, handlers } = fakeBus();
            const cache = new CliCache({ store: new MemoryCacheStore() });
            await cache.start({ instanceId: part.origin, bus, transportShared: () => true });
            const op = c.operation;
            if (op.op === 'delete') await cache.delete(op.key!);
            else if (op.op === 'deleteByTag') await cache.deleteByTag(op.tag!);
            else if (op.op === 'deleteByPrefix') await cache.deleteByPrefix(op.prefix!);
            else if (op.op === 'invalidateOnFollowUp') {
                // the follow-up of an event every copy received: the handler of invalidateOn deletes without announcing
                cache.invalidateOn('thing:changed', () => [op.tag!]);
                await cache.set('x:a', 1, { tags: [op.tag!] });
                await handlers[handlers.length - 1]({ type: 'thing:changed', data: {} } as CliEvent);
                await new Promise((r) => setTimeout(r, 20));
                expect(await cache.get('x:a')).toBeUndefined();
            }
            expect(published).toEqual(c.expected);
            await cache.stop();
        });
    }
});

describe('cache:invalidated vectors: what a receiving copy removes', () => {
    for (const c of part.received) {
        it(c.name, async () => {
            const { bus, handlers } = fakeBus();
            const cache = new CliCache({ store: new MemoryCacheStore() });
            await cache.start({ instanceId: c.receiver ?? 'copy-z', bus, transportShared: () => true });
            for (const e of c.entries) await cache.set(e.key, 1, { tags: e.tags });
            expect(handlers).toHaveLength(1);
            await handlers[0]({ type: 'cache:invalidated', data: c.event } as CliEvent);
            const left = (await cache.keys(undefined, '', 1, 100)).items.map((k) => k.key).sort();
            expect(left).toEqual([...c.remaining].sort());
            await cache.stop();
        });
    }
});
