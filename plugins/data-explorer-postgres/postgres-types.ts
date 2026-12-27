import { createRequire } from 'module';

/** PostgreSQL type ids whose default parsing the data explorer replaces. */
const INT8 = 20;
const DATE = 1082;
const TIMESTAMP = 1114;
const TIMESTAMPTZ = 1184;
const INTERVAL = 1186;

const requirePg = createRequire(__filename);

/** `2026-01-02 03:04:05.123456` (no zone, as `timestamp` is stored) read as UTC; anything else (`infinity`) stays text. */
function wallClockAsUtc(text: string): Date | string {
    const match = /^(\d{4,})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(\.\d+)?$/.exec(text);
    if (!match) return text;
    const date = new Date(`${match[1].padStart(4, '0')}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${(match[7] ?? '').slice(0, 4)}Z`);
    return Number.isNaN(date.getTime()) ? text : date;
}

/**
 * Type parsers for the connection of a data explorer call: the driver's defaults except
 * - `bigint` (int8): a number inside the safe range (2^53 - 1), else the exact decimal string. The driver's default is always a string, so a small
 *   bigint such as an `id` would reach the client as `"42"`.
 * - `date`: the text as the database wrote it (`2026-01-02`). The default builds a `Date` at local midnight of the server's
 *   time zone, which an ISO 8601 string shifts to the previous day east of UTC.
 * - `timestamp` (without zone): a `Date` of that wall-clock time read as UTC, not as the server process's local time, so the same row reads the
 *   same on a server in any time zone.
 * - `timestamptz`: a `Date` as the driver reads it, but `infinity` and `-infinity` stay the text (the driver answers `Infinity`, which JSON writes as null).
 * - `interval`: PostgreSQL's own text (`1 day 02:00:00`), as the Python and .NET servers give it: the driver's default object loses nothing but
 *   is a different shape on each server.
 */
export function postgresTypes(): { getTypeParser(oid: number, format?: string): (value: string) => unknown } {
    const defaults = requirePg('pg').types as { getTypeParser(oid: number, format?: string): (value: string) => unknown };
    return {
        getTypeParser(oid, format) {
            if (format === 'binary') return defaults.getTypeParser(oid, format);
            switch (oid) {
                case INT8:
                    return (value) => {
                        const n = Number(value);
                        return Number.isSafeInteger(n) ? n : value;
                    };
                case DATE:
                    return (value) => value;
                case TIMESTAMP:
                    return wallClockAsUtc;
                case TIMESTAMPTZ: {
                    const parse = defaults.getTypeParser(oid, format);
                    return (value) => (value === 'infinity' || value === '-infinity' ? value : parse(value));
                }
                case INTERVAL:
                    return (value) => value;
                default:
                    return defaults.getTypeParser(oid, format);
            }
        },
    };
}
