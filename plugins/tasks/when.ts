import { parseDueDay } from './model';

/**
 * Dates as a person types them (the `todo` commands, the MCP tools) and the calendar days of the tasks time zone (the due filters, My work and
 * the daily reminders). A due date is a calendar day (spec section 17): stored as `YYYY-MM-DDT00:00:00.000Z`, which names the day and is not an
 * instant, and compared with "today in the tasks time zone". Everything takes the clock and the time zone as arguments, so a test can put "now"
 * anywhere on the globe.
 */

export interface LocalDay {
    year: number;
    /** 1-12 */
    month: number;
    day: number;
    /** 0 (Sunday) - 6 */
    weekday: number;
}

/** The server's own time zone (what `TZ` or the machine says). */
export function serverTimeZone(): string {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
    let f = formatters.get(timeZone);
    if (!f) {
        f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
        formatters.set(timeZone, f);
    }
    return f;
}

/** The wall-clock parts of an instant in a time zone, as the UTC instant that carries the same parts. */
function wallAsUtc(instant: number, timeZone: string): number {
    const parts: Record<string, number> = {};
    for (const p of formatter(timeZone).formatToParts(new Date(instant))) if (p.type !== 'literal') parts[p.type] = Number(p.value);
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/** The calendar day of an instant in a time zone. */
export function localDay(now: Date, timeZone: string = serverTimeZone()): LocalDay {
    const wall = new Date(wallAsUtc(now.getTime(), timeZone));
    return { year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1, day: wall.getUTCDate(), weekday: wall.getUTCDay() };
}

/** The day `n` days from a calendar day (negative: before). */
export function addDays(day: Pick<LocalDay, 'year' | 'month' | 'day'>, n: number): LocalDay {
    const d = new Date(Date.UTC(day.year, day.month - 1, day.day + n));
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}

/** The instant a calendar day starts in a time zone (midnight, or the first instant of the day where midnight does not exist). */
export function startOfLocalDay(day: Pick<LocalDay, 'year' | 'month' | 'day'>, timeZone: string = serverTimeZone()): Date {
    const wallMidnight = Date.UTC(day.year, day.month - 1, day.day);
    // The zone's offset at the wanted instant, found by two steps (the first guess can sit on the other side of a change of offset)
    let instant = wallMidnight;
    for (let i = 0; i < 3; i++) {
        const offset = wallAsUtc(instant, timeZone) - instant;
        const next = wallMidnight - offset;
        if (next === instant) break;
        instant = next;
    }
    return new Date(instant);
}

export const isoDay = (day: Pick<LocalDay, 'year' | 'month' | 'day'>): string => `${String(day.year).padStart(4, '0')}-${String(day.month).padStart(2, '0')}-${String(day.day).padStart(2, '0')}`;

const WEEKDAYS: Record<string, number> = {
    sun: 0, sunday: 0,
    mon: 1, monday: 1,
    tue: 2, tues: 2, tuesday: 2,
    wed: 3, wednesday: 3,
    thu: 4, thur: 4, thurs: 4, thursday: 4,
    fri: 5, friday: 5,
    sat: 6, saturday: 6,
};

export type DueText = { ok: true; value: string | null } | { ok: false; message: string };

/**
 * A due date as typed: an ISO date or time (`2026-12-30`, `2026-12-30T08:15`, with or without a zone), `today`, `tomorrow`, `yesterday`, a day of
 * the week (`fri`, `friday`: the next one after today, so on a Friday it is in 7 days), or an offset (`+3d`, `-2d`, `+2w`). `none`, `clear` and `-`
 * mean no date (`value: null`), only where `allowClear` says so. Words are case-insensitive. A word is answered as `YYYY-MM-DD`, counted from the
 * day of `timeZone` (default: the server's) at `now`; an ISO text is passed on as typed (the API keeps its date part, so `2026-12-30T23:15-08:00` is 30 December).
 */
export function parseDueText(text: string, now: Date, options: { timeZone?: string; allowClear?: boolean } = {}): DueText {
    const raw = String(text ?? '').trim();
    const word = raw.toLowerCase();
    if (!raw) return { ok: false, message: 'a date is empty' };
    if (['none', 'clear', '-'].includes(word)) return options.allowClear ? { ok: true, value: null } : { ok: false, message: `${raw} is not a date` };
    const today = localDay(now, options.timeZone);
    const day = (d: Pick<LocalDay, 'year' | 'month' | 'day'>): DueText => ({ ok: true, value: isoDay(d) });
    if (word === 'today') return day(today);
    if (word === 'tomorrow') return day(addDays(today, 1));
    if (word === 'yesterday') return day(addDays(today, -1));
    if (word in WEEKDAYS) {
        const ahead = (WEEKDAYS[word] - today.weekday + 7) % 7 || 7;
        return day(addDays(today, ahead));
    }
    const offset = /^([+-])(\d{1,4})([dw])$/.exec(word);
    if (offset) {
        const n = Number(offset[2]) * (offset[3] === 'w' ? 7 : 1) * (offset[1] === '-' ? -1 : 1);
        return day(addDays(today, n));
    }
    if (/^\d{4}-/.test(raw)) {
        return parseDueDay(raw) === null ? { ok: false, message: `${raw} is not a real date` } : { ok: true, value: raw };
    }
    return { ok: false, message: `${raw} is not a date: use 2026-12-30, today, tomorrow, a weekday (fri) or +3d` };
}

/** The day a due date names, as stored and answered: `YYYY-MM-DDT00:00:00.000Z`. */
export const dayMarker = (day: Pick<LocalDay, 'year' | 'month' | 'day'> | string): string => `${typeof day === 'string' ? day.slice(0, 10) : isoDay(day)}T00:00:00.000Z`;

/** The boundaries of the due filters at a moment, as stored days (`YYYY-MM-DDT00:00:00.000Z`) of the tasks time zone. */
export interface DayBounds {
    /** The calendar day of the moment as `YYYY-MM-DD`. */
    today: string;
    /** Overdue: a day before this one (and not done). */
    startOfToday: string;
    /** `due=today` is [startOfToday, endOfToday). */
    endOfToday: string;
    /** `due=week` is [startOfToday, endOfWeek): today up to today plus 6 days. */
    endOfWeek: string;
    /** My work `due`: a day before this one, so today up to today plus 3 days (and every overdue one). */
    dueBefore: string;
}

/** How many days ahead My work's `due` kind looks (today plus this many). */
export const SOON_DAYS = 3;

export function dayBounds(now: Date, timeZone: string = serverTimeZone()): DayBounds {
    const today = localDay(now, timeZone);
    return {
        today: isoDay(today),
        startOfToday: dayMarker(today),
        endOfToday: dayMarker(addDays(today, 1)),
        endOfWeek: dayMarker(addDays(today, 7)),
        dueBefore: dayMarker(addDays(today, SOON_DAYS + 1)),
    };
}

/** The days the daily reminders look at, in the tasks time zone, as stored days. */
export interface ReminderWindows {
    /** The calendar day of `now` as `YYYY-MM-DD`. */
    today: string;
    /** Overdue: due from this day (7 days back) up to {@link startOfToday} (exclusive). */
    overdueFrom: string;
    startOfToday: string;
    /** Due tomorrow: the day {@link startOfTomorrow}, before {@link startOfDayAfter}. */
    startOfTomorrow: string;
    startOfDayAfter: string;
}

/** How many days back a task stays "overdue" for the reminders (after that nobody is told again). */
export const OVERDUE_DAYS = 7;

export function reminderWindows(now: Date, timeZone: string = serverTimeZone()): ReminderWindows {
    const today = localDay(now, timeZone);
    return {
        today: isoDay(today),
        overdueFrom: dayMarker(addDays(today, -OVERDUE_DAYS)),
        startOfToday: dayMarker(today),
        startOfTomorrow: dayMarker(addDays(today, 1)),
        startOfDayAfter: dayMarker(addDays(today, 2)),
    };
}

/** Which reminder a due day earns at `today`: due tomorrow (its day is tomorrow), overdue (before today, at most {@link OVERDUE_DAYS} days back), or none. */
export function reminderKind(dueAt: string, windows: ReminderWindows): 'due' | 'overdue' | null {
    if (!/^\d{4}-\d{2}-\d{2}/.test(dueAt)) return null;
    const day = dayMarker(dueAt);
    if (day >= windows.startOfTomorrow && day < windows.startOfDayAfter) return 'due';
    if (day >= windows.overdueFrom && day < windows.startOfToday) return 'overdue';
    return null;
}

/** An IANA time zone name the platform knows. */
export function isTimeZone(name: unknown): name is string {
    if (typeof name !== 'string' || !name.trim()) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: name });
        return true;
    } catch {
        return false;
    }
}
