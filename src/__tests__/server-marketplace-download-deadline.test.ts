/** One deadline for a whole download: a server that drips a byte at a time (or stops) cannot hold it open. */
import { describe, expect, it } from 'vitest';
import { ServerPluginMarketplace } from '../../plugins/admin/services/server-plugin-marketplace';

describe('download deadline', () => {
    const marketplace = (fetch: unknown) => new ServerPluginMarketplace({ url: 'https://market.test', fetch: fetch as never, downloadTimeoutMs: 150, downloadHosts: ['files.test'] } as never, {} as never);
    const response = (body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } }) => ({ ok: true, status: 200, headers: { get: () => null }, body, json: async () => undefined, arrayBuffer: async () => new ArrayBuffer(0) });

    it('a body that drips one byte at a time ends at the deadline, and so does one that stops', async () => {
        let cancelled = 0;
        const drip = (stop: boolean) => response({
            getReader: () => ({
                read: () => (stop ? new Promise(() => undefined) : new Promise((r) => setTimeout(() => r({ done: false, value: new Uint8Array([1]) }), 30))),
                cancel: async () => void cancelled++,
            }),
        });
        for (const stop of [false, true]) {
            const started = Date.now();
            await expect(marketplace(async () => drip(stop)).storeApi().download('https://files.test/a.tgz', 1024 * 1024)).rejects.toMatchObject({ message: expect.stringContaining('too slow') });
            expect(Date.now() - started).toBeLessThan(2000);
        }
        expect(cancelled).toBe(2);
    });
});
