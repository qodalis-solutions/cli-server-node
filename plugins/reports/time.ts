/**
 * Calendar arithmetic in an IANA time zone (through `Intl`, no dependency): local parts of an instant, the instant of
 * a local time, the start of a local day, week (Monday), month, quarter and year. Shared by parameter presets and
 * chart bucketing, so both give the same instants on every server.
 */

export interface LocalParts {
    year: number;
    month: number; // 1-12
    day: number;
    hour: number;
    minute: number;
    second: number;
    /** 0 = Monday … 6 = Sunday */
    weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
    let f = formatters.get(timeZone);
    if (!f) {
        f = new Intl.DateTimeFormat('en-US', {
            timeZone,
            hourCycle: 'h23',
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            minute: 'numeric',
            second: 'numeric',
        });
        formatters.set(timeZone, f);
    }
    return f;
}

/** True when `timeZone` is a valid IANA name the runtime knows. */
export function isValidTimeZone(timeZone: string): boolean {
    try {
        formatter(timeZone);
        return true;
    } catch {
        return false;
    }
}

/** Local calendar parts of the instant `ms` in `timeZone`. */
export function localParts(ms: number, timeZone: string): LocalParts {
    const parts: Record<string, number> = {};
    for (const p of formatter(timeZone).formatToParts(new Date(ms))) {
        if (p.type !== 'literal') parts[p.type] = Number(p.value);
    }
    const year = parts.year;
    const hour = parts.hour === 24 ? 0 : parts.hour;
    const weekday = (new Date(Date.UTC(year, parts.month - 1, parts.day)).getUTCDay() + 6) % 7;
    return { year, month: parts.month, day: parts.day, hour, minute: parts.minute, second: parts.second, weekday };
}

/** Offset of the zone at the instant `ms`, in ms (local - UTC). */
function offsetAt(ms: number, timeZone: string): number {
    const p = localParts(ms, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The instant of the local time (month 1-12; day/hour may overflow and are normalised like `Date.UTC`). */
export function zonedTimeToInstant(year: number, month: number, day: number, hour: number, minute: number, second: number, timeZone: string): number {
    const guess = Date.UTC(year, month - 1, day, hour, minute, second);
    if (timeZone === 'UTC') return guess;
    let result = guess - offsetAt(guess, timeZone);
    const again = offsetAt(result, timeZone);
    if (guess - again !== result) result = guess - again;
    return result;
}

/** Start (00:00 local) of the local date `year-month-day`, where day may overflow. */
export function startOfLocalDay(year: number, month: number, day: number, timeZone: string): number {
    const d = new Date(Date.UTC(year, month - 1, day));
    return zonedTimeToInstant(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 0, 0, 0, timeZone);
}

export type TimeBucket = 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year';

/** The start instant of the bucket that holds `ms`, in `timeZone` (weeks start on Monday, quarters on Jan/Apr/Jul/Oct). */
export function bucketStart(ms: number, bucket: TimeBucket, timeZone: string): number {
    const p = localParts(ms, timeZone);
    switch (bucket) {
        case 'hour':
            return zonedTimeToInstant(p.year, p.month, p.day, p.hour, 0, 0, timeZone);
        case 'day':
            return startOfLocalDay(p.year, p.month, p.day, timeZone);
        case 'week':
            return startOfLocalDay(p.year, p.month, p.day - p.weekday, timeZone);
        case 'month':
            return startOfLocalDay(p.year, p.month, 1, timeZone);
        case 'quarter':
            return startOfLocalDay(p.year, p.month - ((p.month - 1) % 3), 1, timeZone);
        default:
            return startOfLocalDay(p.year, 1, 1, timeZone);
    }
}

/** The start of the bucket after the one that starts at `start`. */
export function nextBucket(start: number, bucket: TimeBucket, timeZone: string): number {
    if (bucket === 'hour') return bucketStart(start + 3_600_000 + 1000, 'hour', timeZone);
    const p = localParts(start, timeZone);
    switch (bucket) {
        case 'day':
            return startOfLocalDay(p.year, p.month, p.day + 1, timeZone);
        case 'week':
            return startOfLocalDay(p.year, p.month, p.day + 7, timeZone);
        case 'month':
            return startOfLocalDay(p.year, p.month + 1, 1, timeZone);
        case 'quarter':
            return startOfLocalDay(p.year, p.month + 3, 1, timeZone);
        default:
            return startOfLocalDay(p.year + 1, 1, 1, timeZone);
    }
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

function validCalendar(y: number, m: number, d: number): boolean {
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** True for `YYYY-MM-DD` that is a real calendar date. */
export function isDateOnly(value: string): boolean {
    const m = DATE_ONLY.exec(value);
    return !!m && validCalendar(+m[1], +m[2], +m[3]);
}

/**
 * Parses an ISO date or datetime to an instant (ms). A date alone is the start of that day in `timeZone`; a datetime
 * with an offset or `Z` is exact; a datetime without one is taken as UTC (what databases hold). `undefined` when it is not a date.
 */
export function parseInstant(value: unknown, timeZone: string, naive: 'utc' | 'zone' = 'utc'): number | undefined {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.getTime();
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    const d = DATE_ONLY.exec(text);
    if (d) return validCalendar(+d[1], +d[2], +d[3]) ? startOfLocalDay(+d[1], +d[2], +d[3], timeZone) : undefined;
    const m = DATE_TIME.exec(text);
    if (!m) return undefined;
    const [y, mo, da, h, mi] = [+m[1], +m[2], +m[3], +m[4], +m[5]];
    const s = m[6] ? +m[6] : 0;
    if (!validCalendar(y, mo, da) || h > 23 || mi > 59 || s > 59) return undefined;
    const millis = m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0;
    const zone = m[8];
    if (zone) {
        if (zone.toUpperCase() === 'Z') return Date.UTC(y, mo - 1, da, h, mi, s, millis);
        const sign = zone[0] === '-' ? -1 : 1;
        const digits = zone.slice(1).replace(':', '');
        const offset = sign * (+digits.slice(0, 2) * 60 + +digits.slice(2, 4)) * 60_000;
        return Date.UTC(y, mo - 1, da, h, mi, s, millis) - offset;
    }
    if (naive === 'zone') return zonedTimeToInstant(y, mo, da, h, mi, s, timeZone) + millis;
    return Date.UTC(y, mo - 1, da, h, mi, s, millis);
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** `yyyy-MM-dd-HHmm` of an instant in a zone (used in export file names). */
export function fileStamp(ms: number, timeZone: string): string {
    const p = localParts(ms, timeZone);
    return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}-${pad(p.hour)}${pad(p.minute)}`;
}

export type DateRangePreset =
    | 'today'
    | 'yesterday'
    | 'last-7-days'
    | 'last-30-days'
    | 'last-90-days'
    | 'this-week'
    | 'last-week'
    | 'this-month'
    | 'last-month'
    | 'this-quarter'
    | 'this-year'
    | 'last-year';

export const DATE_RANGE_PRESETS: readonly DateRangePreset[] = [
    'today',
    'yesterday',
    'last-7-days',
    'last-30-days',
    'last-90-days',
    'this-week',
    'last-week',
    'this-month',
    'last-month',
    'this-quarter',
    'this-year',
    'last-year',
];

/** The range of a preset at `now` in `timeZone`: `from` inclusive, `to` exclusive, ISO instants. */
export function resolvePreset(preset: string, now: number, timeZone: string): { from: string; to: string } {
    const p = localParts(now, timeZone);
    const day = (offset: number) => startOfLocalDay(p.year, p.month, p.day + offset, timeZone);
    const monday = (weeks: number) => startOfLocalDay(p.year, p.month, p.day - p.weekday + 7 * weeks, timeZone);
    const monthStart = (months: number) => startOfLocalDay(p.year, p.month + months, 1, timeZone);
    const quarterMonth = p.month - ((p.month - 1) % 3);
    let range: [number, number];
    switch (preset) {
        case 'today':
            range = [day(0), day(1)];
            break;
        case 'yesterday':
            range = [day(-1), day(0)];
            break;
        case 'last-7-days':
            range = [day(-6), day(1)];
            break;
        case 'last-30-days':
            range = [day(-29), day(1)];
            break;
        case 'last-90-days':
            range = [day(-89), day(1)];
            break;
        case 'this-week':
            range = [monday(0), monday(1)];
            break;
        case 'last-week':
            range = [monday(-1), monday(0)];
            break;
        case 'this-month':
            range = [monthStart(0), monthStart(1)];
            break;
        case 'last-month':
            range = [monthStart(-1), monthStart(0)];
            break;
        case 'this-quarter':
            range = [startOfLocalDay(p.year, quarterMonth, 1, timeZone), startOfLocalDay(p.year, quarterMonth + 3, 1, timeZone)];
            break;
        case 'this-year':
            range = [startOfLocalDay(p.year, 1, 1, timeZone), startOfLocalDay(p.year + 1, 1, 1, timeZone)];
            break;
        case 'last-year':
            range = [startOfLocalDay(p.year - 1, 1, 1, timeZone), startOfLocalDay(p.year, 1, 1, timeZone)];
            break;
        default:
            throw new Error(`unknown preset "${preset}"`);
    }
    return { from: new Date(range[0]).toISOString(), to: new Date(range[1]).toISOString() };
}
