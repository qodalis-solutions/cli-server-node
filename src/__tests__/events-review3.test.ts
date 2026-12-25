/** Rules added by the review of the .NET port (contract section 22) that bind the Node server too. */
import { describe, expect, it } from 'vitest';
import { audienceAllows, createCliEvent, cloudEventToEvent, eventToCloudEvent } from '@qodalis/cli-server-abstractions';
import { decodeEvent, encodeEvent } from '../../plugins/events-rabbitmq/codec';
import { MemoryEventTransport } from '../events/memory-event-transport';

describe('a narrowing to nobody survives every hop (22)', () => {
    const event = createCliEvent('a:one', {}, { authenticated: true, narrow: { userIds: [] } } as never, { source: 'test' });
    const nobody = { userId: 'u1', permissions: [] as string[] };

    it('the audience reaches no one at the start, through the CloudEvents document and through the RabbitMQ codec', () => {
        expect(audienceAllows(event.audience, nobody as never)).toBe(false);
        const viaWire = cloudEventToEvent(JSON.parse(JSON.stringify(eventToCloudEvent(event)))) as { ok: true; event: typeof event };
        expect(viaWire.event.audience.narrow?.userIds).toEqual([]);
        expect(audienceAllows(viaWire.event.audience, nobody as never)).toBe(false);
        const viaRabbit = decodeEvent(encodeEvent(event))!;
        expect(viaRabbit.audience.narrow?.userIds).toEqual([]);
        expect(audienceAllows(viaRabbit.audience, nobody as never)).toBe(false);
    });
});

describe('a publish that was not taken fails (22)', () => {
    it('the memory transport refuses a publish once it is stopped', async () => {
        const transport = new MemoryEventTransport();
        await transport.stop();
        await expect(transport.publish([createCliEvent('a:one', {}, {}, { source: 'test' })])).rejects.toThrow(/stopped/);
    });
});
