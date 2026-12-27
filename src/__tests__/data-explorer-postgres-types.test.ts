/**
 * The type parsers of the PostgreSQL data explorer connection (found against a real server: a small bigint reached
 * the client as a string, and a `date` shifted by the time zone of the server process). No database is used.
 */
import { describe, it, expect } from 'vitest';
import { normalizeValue } from '@qodalis/cli-server-abstractions';
import { postgresTypes } from '../../plugins/data-explorer-postgres/postgres-types';

const parse = (oid: number, text: string): unknown => postgresTypes().getTypeParser(oid)(text);

describe('postgresTypes', () => {
    it('reads a bigint as a number inside the safe range and as the exact text outside it', () => {
        expect(parse(20, '42')).toBe(42);
        expect(parse(20, '-9007199254740991')).toBe(-9007199254740991);
        expect(parse(20, '9007199254740993')).toBe('9007199254740993');
        expect(parse(20, '-9223372036854775808')).toBe('-9223372036854775808');
        expect(normalizeValue(parse(20, '9007199254740993'))).toEqual({ value: '9007199254740993', type: 'string' });
    });

    it('keeps a date as the text the database wrote, whatever the time zone of the process', () => {
        expect(parse(1082, '2026-01-02')).toBe('2026-01-02');
        expect(parse(1082, 'infinity')).toBe('infinity');
    });

    it('reads a timestamp without zone as UTC wall-clock time, with its fraction, and leaves infinity as text', () => {
        expect((parse(1114, '2026-01-02 03:04:05.123456') as Date).toISOString()).toBe('2026-01-02T03:04:05.123Z');
        expect((parse(1114, '2026-03-29 02:30:00') as Date).toISOString()).toBe('2026-03-29T02:30:00.000Z');
        expect(parse(1114, 'infinity')).toBe('infinity');
    });

    it('keeps interval as PostgreSQL writes it and infinity of a timestamptz as text', () => {
        expect(parse(1186, '1 day 02:00:00')).toBe('1 day 02:00:00');
        expect(parse(1186, '1 year 2 mons 3 days')).toBe('1 year 2 mons 3 days');
        expect(parse(1186, '-00:05:00')).toBe('-00:05:00');
        expect(parse(1184, 'infinity')).toBe('infinity');
        expect(parse(1184, '-infinity')).toBe('-infinity');
        expect((parse(1184, '2026-01-02 03:04:05+02') as Date).toISOString()).toBe('2026-01-02T01:04:05.000Z');
    });

    it('leaves every other type to the driver', () => {
        expect(parse(23, '7')).toBe(7);
        expect(parse(25, 'text')).toBe('text');
        expect(parse(114, '{"a":1}')).toEqual({ a: 1 });
        expect((parse(1184, '2026-01-02 03:04:05+00') as Date).toISOString()).toBe('2026-01-02T03:04:05.000Z');
    });
});
