/** Review 4 of the scheduled release (contract 30): prompt and once, audience of the catalog at release, the database's clock. */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import request from 'supertest';
import { sqliteConnection, DatabaseScheduledEventStore, createScheduledEventsTable } from '@qodalis/cli-server-plugin-databases';
import { SCHEDULED_PAGE, type CliScheduledEvent } from '@qodalis/cli-server-abstractions';
import { CliEventBus } from '../services/cli-event-bus';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { V1, protect } from './command-test-helpers';

const E = `${V1}/events`;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const open: CliServerResult[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
    for (const cli of open.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
    for (const c of closers.splice(0)) c();
});

describe('review 4 transports #4: a sweep keeps going until the due events are out', () => {
    it('250 events due together are released by one sweep, in pages of 20', async () => {
        const bus = new CliEventBus({ scheduledSweepMs: 3_600_000 });
        const got: string[] = [];
        bus.subscribe('t:*', (e) => void got.push(e.id), { group: 'test.work' });
        await bus.start();
        const store = bus.scheduledStore!;
        const limits: number[] = [];
        const claimDue = store.claimDue.bind(store);
        store.claimDue = async (now, limit, ms) => {
            limits.push(limit);
            return claimDue(now, limit, ms);
        };
        const due = new Date(Date.now() + 200).toISOString();
        for (let i = 0; i < 250; i++) await bus.scheduleEvent('t:x', { i }, undefined, { notBefore: due });
        await sleep(300);
        expect(await bus.sweepScheduled()).toBe(250);
        await bus.idle();
        await bus.stop();
        expect(got).toHaveLength(250);
        expect(new Set(limits)).toEqual(new Set([SCHEDULED_PAGE]));
    });
});

describe('review 4 transports #5: a claim covers a page, a row goes before any local handler, a late row is left to the next sweep', () => {
    it('the row is deleted when the transport took the event, before a slow local handler finishes', async () => {
        const bus = new CliEventBus({ scheduledSweepMs: 3_600_000 });
        const seenInStore: number[] = [];
        bus.subscribe('t:*', async () => {
            seenInStore.push(await bus.scheduledStore!.count());
            await sleep(50);
        });
        await bus.start();
        await bus.scheduleEvent('t:x', {}, undefined, { notBefore: new Date(Date.now() + 100).toISOString() });
        await sleep(150);
        await bus.sweepScheduled();
        await bus.stop();
        expect(seenInStore).toEqual([0]);
    });

    it('rows whose claim is about to lapse are given back at once and are released exactly once overall', async () => {
        const bus = new CliEventBus({ scheduledSweepMs: 3_600_000, scheduledClaimMs: 600 });
        const got: string[] = [];
        bus.subscribe('t:*', (e) => void got.push(e.id), { group: 'test.work' });
        await bus.start();
        // The transport is slow: 250 ms per event, so a page of 5 outlasts the 600 ms claim (less its 100 ms margin)
        const transport = (bus as unknown as { _transport: { publish(e: unknown[]): Promise<void> } })._transport;
        const publish = transport.publish.bind(transport);
        transport.publish = async (events) => {
            await sleep(250);
            return publish(events);
        };
        const due = new Date(Date.now() + 100).toISOString();
        for (let i = 0; i < 5; i++) await bus.scheduleEvent('t:x', { i }, undefined, { notBefore: due });
        await sleep(150);
        const first = await bus.sweepScheduled();
        expect(first).toBeLessThan(5);
        // The rest was unclaimed: it can be claimed again right away, no waiting for the lease
        const back = await bus.scheduledStore!.claimDue(new Date(), 20, 600);
        expect(back.length).toBe(5 - first);
        for (const c of back) await bus.scheduledStore!.unclaim(c);
        await bus.sweepScheduled();
        await bus.sweepScheduled();
        await bus.idle();
        await bus.stop();
        expect(got).toHaveLength(5);
        expect(new Set(got).size).toBe(5);
    });
});

describe('review 4 api #3: a released event takes the audience of the catalog at release', () => {
    it('a type narrowed after scheduling is hidden from the old audience when the row is released', async () => {
        const cli = createCliServer({ scheduledSweepMs: 3_600_000 } as never);
        open.push(cli);
        const { tokens } = await protect(cli, { reader: ['events:read'] });
        await cli.startEvents();
        await request(cli.app).post(`${E}/types`).set(bearer(tokens.root)).send({ type: 'app:note', description: 'n', audience: 'authenticated', publishable: true }).expect(201);
        await request(cli.app).post(`${E}/publish`).set(bearer(tokens.root)).send({ type: 'app:note', data: {}, delaySeconds: 0.2 }).expect(201);
        await request(cli.app).put(`${E}/types/app:note`).set(bearer(tokens.root)).send({ description: 'n', audience: { permission: 'secret:read' }, publishable: true }).expect(200);
        await sleep(300);
        expect(await cli.eventBus.sweepScheduled()).toBe(1);
        const hist = (await request(cli.app).get(`${E}/history?type=app:note`).set(bearer(tokens.reader)).expect(200)).body;
        expect(hist.total).toBe(0);
        const admin = (await request(cli.app).get(`${E}/history?type=app:note`).set(bearer(tokens.root)).expect(200)).body;
        expect(admin.total).toBe(1);
    });
});

describe('review 4 transports #10: the database decides what is due', () => {
    it('a copy whose clock is hours ahead releases nothing early: the database store ignores the clock it is asked with', async () => {
        const db = new Database(':memory:');
        closers.push(() => db.close());
        const connection = sqliteConnection(db);
        await connection.session((s) => createScheduledEventsTable(s));
        const store = new DatabaseScheduledEventStore(connection, {});
        const row: CliScheduledEvent = { id: 'a', type: 't:x', data: {}, audience: {}, source: 'manual', hops: 0, notBefore: new Date(Date.now() + 3_600_000).toISOString(), requestedAt: new Date().toISOString() };
        await store.add(row, { maxRows: 10, maxOwnerRows: 10 });
        const skewed = new Date(Date.now() + 10 * 3_600_000);
        expect(await store.claimDue(skewed, 20, 60_000)).toHaveLength(0);
        await store.add({ ...row, id: 'b', notBefore: new Date(Date.now() - 1000).toISOString() }, { maxRows: 10, maxOwnerRows: 10 });
        expect((await store.claimDue(new Date(0), 20, 60_000)).map((c) => c.event.id)).toEqual(['b']);
    });
});
