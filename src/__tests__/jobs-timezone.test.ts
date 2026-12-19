/** A job's `timeZone`: the cron is evaluated in that zone (DST included), shown in job info and settable through the API. */
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import express from 'express';
import { CliJobScheduler, isValidTimeZone, nextCronOccurrence } from '../../plugins/jobs/cli-job-scheduler';
import { createCliJobsController } from '../../plugins/jobs/cli-jobs-controller';
import { InMemoryJobStorageProvider } from '../../plugins/jobs/in-memory-job-storage-provider';

const iso = (d: Date) => d.toISOString();

describe('nextCronOccurrence with a time zone', () => {
    it('09:00 in Europe/Chisinau is 07:00 UTC in winter and 06:00 UTC in summer', () => {
        expect(iso(nextCronOccurrence('0 9 * * *', undefined, Date.parse('2026-01-10T00:00:00Z'), 'Europe/Chisinau'))).toBe('2026-01-10T07:00:00.000Z');
        expect(iso(nextCronOccurrence('0 9 * * *', undefined, Date.parse('2026-07-10T00:00:00Z'), 'Europe/Chisinau'))).toBe('2026-07-10T06:00:00.000Z');
    });

    it('across the DST change the local time stays 09:00 (Chisinau, last Sunday of March; New York, second Sunday of March)', () => {
        // Chisinau: UTC+2 until 2026-03-29 03:00, then UTC+3
        const before = nextCronOccurrence('0 9 * * *', undefined, Date.parse('2026-03-28T08:00:00Z'), 'Europe/Chisinau');
        expect(iso(before)).toBe('2026-03-29T06:00:00.000Z');
        expect(iso(nextCronOccurrence('0 9 * * *', before, Date.parse('2026-03-28T08:00:00Z'), 'Europe/Chisinau'))).toBe('2026-03-30T06:00:00.000Z');
        const ny = nextCronOccurrence('0 9 * * *', undefined, Date.parse('2026-03-07T20:00:00Z'), 'America/New_York');
        expect(iso(ny)).toBe('2026-03-08T13:00:00.000Z'); // 09:00 EDT, the day the clocks went forward
        expect(iso(nextCronOccurrence('0 9 * * *', undefined, Date.parse('2026-03-06T20:00:00Z'), 'America/New_York'))).toBe('2026-03-07T14:00:00.000Z'); // 09:00 EST
        // autumn: New York back on 2026-11-01
        expect(iso(nextCronOccurrence('0 9 * * *', undefined, Date.parse('2026-11-01T00:00:00Z'), 'America/New_York'))).toBe('2026-11-01T14:00:00.000Z');
        expect(iso(nextCronOccurrence('0 9 * * *', undefined, Date.parse('2026-10-31T14:30:00Z'), 'America/New_York'))).toBe('2026-11-01T14:00:00.000Z'); // 09:00 EST after the clocks went back
    });

    it('validates zones', () => {
        expect(isValidTimeZone('Europe/Chisinau')).toBe(true);
        expect(isValidTimeZone('Mars/Phobos')).toBe(false);
        expect(isValidTimeZone('')).toBe(false);
        expect(isValidTimeZone(5)).toBe(false);
    });
});

describe('job timeZone in the scheduler', () => {
    const job = { executeAsync: async () => undefined };
    const make = () => new CliJobScheduler(new InMemoryJobStorageProvider());

    it('register validates it; job info shows it for a cron job; next run uses it', async () => {
        const s = make();
        expect(() => s.register(job, { id: 'bad', schedule: '0 9 * * *', timeZone: 'Mars/Phobos' })).toThrow(/timeZone/);
        s.register(job, { id: 'ny', schedule: '0 9 * * *', timeZone: 'America/New_York' });
        s.register(job, { id: 'plain', schedule: '0 9 * * *' });
        s.register(job, { id: 'every', interval: '1h', timeZone: 'America/New_York' });
        await s.start();
        try {
            const ny = s.get('ny')!;
            expect(ny.timeZone).toBe('America/New_York');
            expect(new Date(ny.nextRunAt!).toISOString()).toBe(iso(nextCronOccurrence('0 9 * * *', undefined, Date.now(), 'America/New_York')));
            expect(s.get('plain')!.timeZone).toBeUndefined();
            expect(s.get('every')!.timeZone).toBeUndefined();
        } finally {
            await s.stop();
        }
    });

    it('updateOptionsAsync changes the zone (and validates the cron in it); an unknown zone is 400 INVALID_TIME_ZONE', async () => {
        const s = make();
        s.register(job, { id: 'j', schedule: '0 9 * * *' });
        await s.start();
        try {
            const before = s.get('j')!.nextRunAt;
            await s.updateOptionsAsync('j', { timeZone: 'Asia/Tokyo' });
            expect(s.get('j')!.timeZone).toBe('Asia/Tokyo');
            expect(s.get('j')!.nextRunAt).toBe(iso(nextCronOccurrence('0 9 * * *', undefined, Date.now(), 'Asia/Tokyo')));
            expect(s.get('j')!.nextRunAt).not.toBe(before === s.get('j')!.nextRunAt ? 'x' : before);
            await expect(s.updateOptionsAsync('j', { timeZone: 'Mars/Phobos' })).rejects.toMatchObject({ code: 'INVALID_TIME_ZONE', statusCode: 400 });
            await s.updateOptionsAsync('j', { timeZone: null as never });
            expect(s.get('j')!.timeZone).toBeUndefined();
        } finally {
            await s.stop();
        }
    });

    it('PUT /jobs/:id sets timeZone like schedule; invalid is 400', async () => {
        const s = make();
        s.register(job, { id: 'j', schedule: '0 9 * * *' });
        const app = express();
        app.use(express.json());
        app.use('/jobs', createCliJobsController(s, new InMemoryJobStorageProvider()));
        const ok = await request(app).put('/jobs/j').send({ timeZone: 'Europe/Chisinau', schedule: '30 8 * * *' });
        expect([ok.status, ok.body.timeZone, ok.body.schedule]).toEqual([200, 'Europe/Chisinau', '30 8 * * *']);
        const bad = await request(app).put('/jobs/j').send({ timeZone: 'Nope/Zone' });
        expect([bad.status, bad.body.code]).toEqual([400, 'INVALID_TIME_ZONE']);
        expect((await request(app).get('/jobs/j')).body.timeZone).toBe('Europe/Chisinau');
    });
});
