/** Review 4 of the delayed events (contract 30): small data, per-caller and byte caps enforced by the insert, idempotent outbox add. */
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import request from 'supertest';
import { sqliteConnection, DatabaseScheduledEventStore, createScheduledEventsTable } from '@qodalis/cli-server-plugin-databases';
import {
    MAX_DATABASE_SCHEDULED,
    MAX_EVENT_DELAY_MS,
    MAX_MEMORY_SCHEDULED,
    MAX_MEMORY_SCHEDULED_BYTES,
    MAX_SCHEDULED_DATA_BYTES,
    MAX_SCHEDULED_PER_CALLER,
    SCHEDULED_CLAIM_MARGIN_MS,
    SCHEDULED_CLAIM_MS,
    SCHEDULED_PAGE,
    SCHEDULED_SWEEP_MS,
    type CliScheduledEvent,
    type ICliScheduledEventStore,
} from '@qodalis/cli-server-abstractions';
import { CliEventBus, CliEventScheduleError } from '../services/cli-event-bus';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { DatabaseEventTransport } from '../../plugins/events-database/database-event-transport';
import { MemoryScheduledEventStore } from '../events/scheduled-events';
import { V1 } from './command-test-helpers';

const E = `${V1}/events`;
const soon = () => new Date(Date.now() + 3_600_000).toISOString();
const row = (i: number, extra: Partial<CliScheduledEvent> = {}, bytes = 10): CliScheduledEvent => ({
    id: `row-${i}`,
    type: 't:x',
    data: { a: 'x'.repeat(bytes) },
    audience: {},
    source: 'manual',
    hops: 0,
    notBefore: soon(),
    requestedAt: new Date().toISOString(),
    ...extra,
});
const caps = { maxRows: 1000, maxOwnerRows: 500 };
const open: CliServerResult[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
    for (const cli of open.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
    for (const c of closers.splice(0)) c();
});

const sqliteStore = async (): Promise<ICliScheduledEventStore> => {
    const db = new Database(':memory:');
    closers.push(() => db.close());
    const connection = sqliteConnection(db);
    await connection.session((s) => createScheduledEventsTable(s));
    return new DatabaseScheduledEventStore(connection, {});
};
const stores: Array<[string, () => Promise<ICliScheduledEventStore>]> = [
    ['memory', async () => new MemoryScheduledEventStore()],
    ['sqlite', sqliteStore],
];

describe('review 4 api #1: delayed events are small and rationed', () => {
    it('a delayed event with more than 16 KB of data is refused with 400 invalid_event; an immediate one keeps 256 KB', async () => {
        const bus = new CliEventBus();
        await bus.start();
        const err = await bus
            .scheduleEvent('t:x', { blob: 'a'.repeat(17 * 1024) }, undefined, {
                notBefore: soon(),
            })
            .catch((e) => e);
        expect(err).toBeInstanceOf(CliEventScheduleError);
        expect(err).toMatchObject({ status: 400, code: 'invalid_event' });
        await bus.scheduleEvent('t:x', { blob: 'a'.repeat(15 * 1024) }, undefined, {
            notBefore: soon(),
        });
        await bus.publish('t:x', { blob: 'a'.repeat(200 * 1024) });
        await bus.stop();
    });

    it('the route answers 400 for a delayed publish above 16 KB', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        open.push(cli);
        await cli.startEvents();
        const r = await request(cli.app)
            .post(`${E}/publish`)
            .send({
                type: 'demo:ping',
                data: { blob: 'a'.repeat(20 * 1024) },
                delaySeconds: 60,
            });
        expect(r.status).toBe(400);
        expect(r.body.code).toBe('invalid_event');
    });

    it('one owner holds at most 500 scheduled events (429 too_many_scheduled); another owner and code that schedules are not stopped by it', async () => {
        const bus = new CliEventBus();
        await bus.start();
        for (let i = 0; i < MAX_SCHEDULED_PER_CALLER; i++)
            await bus.scheduleEvent('t:x', { i }, undefined, {
                notBefore: soon(),
                requestedBy: 'ann',
            });
        const err = await bus
            .scheduleEvent('t:x', {}, undefined, {
                notBefore: soon(),
                requestedBy: 'ann',
            })
            .catch((e) => e);
        expect(err).toMatchObject({ status: 429, code: 'too_many_scheduled' });
        await bus.scheduleEvent('t:x', {}, undefined, {
            notBefore: soon(),
            requestedBy: 'bob',
        });
        await bus.scheduleEvent('t:x', {}, undefined, { notBefore: soon() });
        await bus.stop();
    });

    it('the memory store has a budget of 16 MB of data', async () => {
        const bus = new CliEventBus();
        await bus.start();
        let accepted = 0;
        let refused: unknown;
        for (let i = 0; i < 1200 && !refused; i++) {
            try {
                await bus.scheduleEvent('t:x', { blob: 'a'.repeat(15 * 1024), i }, undefined, { notBefore: soon() });
                accepted++;
            } catch (e) {
                refused = e;
            }
        }
        expect(refused).toMatchObject({ status: 429, code: 'too_many_scheduled' });
        expect(accepted).toBeLessThan(1200);
        expect(accepted).toBeGreaterThan(1000);
        await bus.stop();
    });

    for (const [name, make] of stores) {
        describe(`${name} store`, () => {
            it('caps hold under concurrent adds (the insert enforces them): 30 at once into a store of 5 keep exactly 5', async () => {
                const store = await make();
                const results = await Promise.all(Array.from({ length: 30 }, (_, i) => store.add(row(i), { ...caps, maxRows: 5 })));
                expect(results.filter((r) => r === 'added')).toHaveLength(5);
                expect(results.filter((r) => r === 'full')).toHaveLength(25);
                expect(await store.count()).toBe(5);
            });

            it('the per-owner cap is part of the insert and does not count other owners', async () => {
                const store = await make();
                const results = await Promise.all(
                    Array.from({ length: 10 }, (_, i) =>
                        store.add(row(i, { requestedBy: 'ann' }), {
                            ...caps,
                            maxOwnerRows: 3,
                        }),
                    ),
                );
                expect(results.filter((r) => r === 'added')).toHaveLength(3);
                expect(results.filter((r) => r === 'owner_full')).toHaveLength(7);
                expect(
                    await store.add(row(99, { requestedBy: 'bob' }), {
                        ...caps,
                        maxOwnerRows: 3,
                    }),
                ).toBe('added');
                expect(await store.add(row(100), { ...caps, maxOwnerRows: 3 })).toBe('added');
            });

            it('adding the same id again answers exists (an outbox relay that ran twice is done, not failed)', async () => {
                const store = await make();
                expect(await store.add(row(1), caps)).toBe('added');
                expect(await store.add(row(1), caps)).toBe('exists');
                expect(await store.count()).toBe(1);
            });

            it('requestedBy is kept and listed', async () => {
                const store = await make();
                await store.add(row(1, { requestedBy: 'ann' }), caps);
                expect((await store.list({ skip: 0, take: 10 })).items[0].requestedBy).toBe('ann');
            });
        });
    }
});

describe('review 4 transports #6: the outbox relay of a delayed row is idempotent', () => {
    it('publishDurable twice with the same id and notBefore stores one row and does not throw', async () => {
        const db = new Database(':memory:');
        closers.push(() => db.close());
        const transport = new DatabaseEventTransport({
            connection: sqliteConnection(db),
            pollMs: 50,
        });
        await transport.ready();
        const bus = new CliEventBus({ transport, scheduledSweepMs: 3_600_000 });
        await bus.start();
        const notBefore = soon();
        await bus.publishDurable('t:x', { a: 1 }, undefined, { id: 'outbox-row-1', notBefore, requestedAt: new Date().toISOString() }, true);
        await bus.publishDurable('t:x', { a: 1 }, undefined, { id: 'outbox-row-1', notBefore, requestedAt: new Date().toISOString() }, true);
        expect(await bus.scheduledStore!.count()).toBe(1);
        await bus.stop();
    });
});

describe('the limits shared with the Python and .NET servers', () => {
    it('the constants are the ones of the vectors', () => {
        const v = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-event-queues-vectors.json'), 'utf8')).scheduledLimits;
        expect(v).toEqual({
            memory: MAX_MEMORY_SCHEDULED,
            database: MAX_DATABASE_SCHEDULED,
            maxDelayMs: MAX_EVENT_DELAY_MS,
            sweepMs: SCHEDULED_SWEEP_MS,
            claimMs: SCHEDULED_CLAIM_MS,
            dataBytes: MAX_SCHEDULED_DATA_BYTES,
            perCaller: MAX_SCHEDULED_PER_CALLER,
            memoryBytes: MAX_MEMORY_SCHEDULED_BYTES,
            claimPage: SCHEDULED_PAGE,
            claimMarginMs: SCHEDULED_CLAIM_MARGIN_MS,
        });
    });
});
