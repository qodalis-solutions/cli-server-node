/** The rules of contract 32 that the Python and .NET servers copy, from the shared vectors. */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { OFFICIAL_PLUGIN_IDS, isOfficialSource } from '../events/official-plugins';
import { validDraft } from '../events/cli-event-subscribers';
import request from 'supertest';
import { createCliServer } from '../create-cli-server';
import { CliEventBus } from '../services/cli-event-bus';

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
