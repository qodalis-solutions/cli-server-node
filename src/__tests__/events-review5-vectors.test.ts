/** The rules of contract 32 that the Python and .NET servers copy, from the shared vectors. */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { OFFICIAL_PLUGIN_IDS, isOfficialSource } from '../events/official-plugins';
import { validDraft } from '../events/cli-event-subscribers';
import request from 'supertest';
import { createCliServer } from '../create-cli-server';
import { CliEventBus } from '../services/cli-event-bus';
import { protect } from './command-test-helpers';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-review5-vectors.json'), 'utf8'));

describe('who is official', () => {
    it('the list is the shared list, and it is every plugin of this repository', () => {
        expect([...OFFICIAL_PLUGIN_IDS]).toEqual(vectors.officialPlugins.ids);
        const dirs = readdirSync(join(__dirname, '..', '..', 'plugins')).filter((d) => existsSync(join(__dirname, '..', '..', 'plugins', d, 'package.json')));
        expect([...OFFICIAL_PLUGIN_IDS].sort()).toEqual(dirs.sort());
    });
    for (const c of vectors.officialPlugins.cases as Array<{ source: string; official: boolean }>) {
        it(`${JSON.stringify(c.source)} is ${c.official ? '' : 'not '}official`, () => expect(isOfficialSource(c.source)).toBe(c.official));
    }
    it('a subscription claims system only when its source is official', () => {
        const bus = new CliEventBus({});
        bus.subscribe('x:*', () => undefined, { source: '@qodalis/cli-server-plugin-flows', title: 'official', system: true });
        bus.subscribe('x:*', () => undefined, { source: '@qodalis/evil', title: 'lookalike', system: true });
        const subs = bus.subscriptions();
        expect(subs.find((s) => s.title === 'official')?.system).toBe(true);
        expect(subs.find((s) => s.title === 'lookalike')?.system).toBeUndefined();
    });
});

describe('a malformed provider entry', () => {
    for (const c of vectors.providerEntries.cases as Array<{ name: string; entry: unknown; valid: boolean }>) {
        it(`${c.name}: ${c.valid ? 'kept' : 'left out'}`, () => expect(validDraft(c.entry)).toBe(c.valid));
    }
});

describe('?internal on /events/stats', () => {
    for (const c of vectors.internalFlag.cases as Array<{ query: string; status: number }>) {
        it(`${JSON.stringify(c.query)} answers ${c.status}`, async () => {
            const cli = createCliServer({ allowAnonymousAdmin: true });
            const res = await request(cli.app).get(`/api/v1/qcli/events/stats${c.query ? `?${c.query}` : ''}`);
            expect(res.status).toBe(c.status);
            if (c.status === 400) expect(res.body.code).toBe('invalid_request');
        });
    }
});

describe('what the outbox relay does with a refused delayed row', () => {
    it('removes a row refused for good (400, a transport without delayed events) and defers a full store (429)', async () => {
        const { CliEventScheduleError } = await import('../services/cli-event-bus');
        expect(new CliEventScheduleError(400, 'invalid_event', 'x').refused).toBe(true);
        expect(new CliEventScheduleError(409, 'delay_needs_database', 'x').refused).toBe(true);
        expect(new CliEventScheduleError(429, 'too_many_scheduled', 'x').refused).toBe(false);
        expect(new CliEventScheduleError(429, 'too_many_scheduled', 'x').deferred).toBe(true);
        expect(new CliEventScheduleError(400, 'invalid_event', 'x').deferred).toBe(false);
    });
});

describe('a released event has the audience of an immediate publish now (contract 33)', () => {
    for (const c of vectors.releasedAudience.cases as Array<{ name: string; change: 'none' | 'narrow' | 'delete'; readerSees: boolean; adminSees: boolean }>) {
        it(`${c.name}: reader ${c.readerSees ? 'sees' : 'does not see'} it`, async () => {
            const E = '/api/v1/qcli/events';
            const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
            const cli = createCliServer({ scheduledSweepMs: 3_600_000 } as never);
            try {
                const { tokens } = await protect(cli, { reader: ['events:read'] });
                await cli.startEvents();
                await request(cli.app).post(`${E}/types`).set(bearer(tokens.root)).send({ type: 'app:note', description: 'n', audience: 'authenticated', publishable: true }).expect(201);
                await request(cli.app).post(`${E}/publish`).set(bearer(tokens.root)).send({ type: 'app:note', data: {}, delaySeconds: 0.2 }).expect(201);
                if (c.change === 'narrow') await request(cli.app).put(`${E}/types/app:note`).set(bearer(tokens.root)).send({ description: 'n', audience: { permission: 'secret:read' }, publishable: true }).expect(200);
                if (c.change === 'delete') await request(cli.app).delete(`${E}/types/app:note`).set(bearer(tokens.root)).expect(204);
                await new Promise((r) => setTimeout(r, 300));
                expect(await cli.eventBus.sweepScheduled()).toBe(1);
                const seen = async (t: string) => (await request(cli.app).get(`${E}/history?type=app:note`).set(bearer(t)).expect(200)).body.total;
                expect(await seen(tokens.reader)).toBe(c.readerSees ? 1 : 0);
                expect(await seen(tokens.root)).toBe(c.adminSees ? 1 : 0);
            } finally {
                cli.eventSocketManager.dispose();
                cli.logSocketManager.dispose();
            }
        });
    }
});
