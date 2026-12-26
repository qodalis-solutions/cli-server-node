/** A delayed event waiting for its time (contract 28.1): not on the transport until it is due. */
export interface CliScheduledEvent {
    id: string;
    type: string;
    data: Record<string, unknown>;
    audience: Record<string, unknown>;
    source: string;
    correlationId?: string;
    causationId?: string;
    hops: number;
    /** ISO 8601 UTC: the event is released at or after this time. */
    notBefore: string;
    /** ISO 8601 UTC: when the publish was asked for; the released event carries it as `requestedAt`. */
    requestedAt: string;
    /** Who asked: the signed-in person or token's user name; unset for code that schedules (a plugin, a flow step), which only the store's caps limit. */
    requestedBy?: string;
}

/** What `add` answers (contract 30): the row is stored, it was stored already (the same id), or a cap stopped it. */
export type CliScheduledAddResult = 'added' | 'exists' | 'full' | 'owner_full';

/** The caps `add` enforces in the insert itself, never by counting first (contract 30). */
export interface CliScheduledLimits {
    /** The most rows in the store. */
    maxRows: number;
    /** The most rows one `requestedBy` holds; applies only to a row that has a `requestedBy`. */
    maxOwnerRows: number;
    /** The most bytes of event data the store holds (memory store only; a database is bounded by its rows). */
    maxBytes?: number;
}

/** A row claimed for release; `complete` deletes it, `unclaim` puts it back (the publish failed). */
export interface CliScheduledClaim {
    event: CliScheduledEvent;
    token: string;
}

/** Where delayed events wait (contract 28.1): memory, or a table of the database transport / of the `databases` plugin. */
export interface ICliScheduledEventStore {
    /** Rows survive a restart. */
    readonly durable: boolean;
    /** The most rows the store holds (10,000 in memory, 100,000 in a database). */
    readonly limit: number;
    /**
     * Stores the row if the caps allow it, in one step (a conditional insert, never count-then-insert). The same id again answers `exists`
     * (an outbox relay that ran twice is a success, not an error).
     */
    add(event: CliScheduledEvent, limits: CliScheduledLimits): Promise<CliScheduledAddResult>;
    count(): Promise<number>;
    /** One waiting row (claimed or not), or undefined. */
    get(id: string): Promise<CliScheduledEvent | undefined>;
    /** Per exact type, for the numbers of contract 27. */
    countsByType(): Promise<Record<string, number>>;
    /** Newest due time last; `pattern` is a bus pattern (`*`, `ns:*`, a type). */
    list(options: { pattern?: string; skip: number; take: number }): Promise<{ items: CliScheduledEvent[]; total: number }>;
    /** True when the row was waiting (not claimed, not gone). */
    cancel(id: string): Promise<boolean>;
    /** Claims up to `limit` rows due at `now` (a conditional update); a claim lasts `claimMs`, then another copy may take the row. */
    claimDue(now: Date, limit: number, claimMs: number): Promise<CliScheduledClaim[]>;
    complete(claim: CliScheduledClaim): Promise<void>;
    unclaim(claim: CliScheduledClaim): Promise<void>;
}

/** The farthest ahead an event may be delayed. */
export const MAX_EVENT_DELAY_MS = 7 * 24 * 3_600_000;
export const MAX_MEMORY_SCHEDULED = 10_000;
export const MAX_DATABASE_SCHEDULED = 100_000;
/** A delayed event's data is at most 16 KB (the immediate limit of 256 KB would let a few callers fill the memory), and one person or token holds at most 500 rows. */
export const MAX_SCHEDULED_DATA_BYTES = 16 * 1024;
export const MAX_SCHEDULED_PER_CALLER = 500;
/** The memory store also holds at most this many bytes of event data. */
export const MAX_MEMORY_SCHEDULED_BYTES = 16 * 1024 * 1024;
/** A sweep takes pages of this size until one comes back short, and one claim covers at most this many rows (contract 30). */
export const SCHEDULED_PAGE = 20;
/** How often a copy looks for due scheduled events, and how long a claim on a row lasts. */
export const SCHEDULED_SWEEP_MS = 5_000;
export const SCHEDULED_CLAIM_MS = 60_000;
/** A row is left to the next sweep when less than this is left of its claim. */
export const SCHEDULED_CLAIM_MARGIN_MS = 10_000;

const ISO_WITH_ZONE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;

/** True when the text is a real calendar time: month 1-12, a day that exists in that month, hour 0-23, minute and second 0-59, an offset under 24 hours. */
function isRealIsoTime(text: string): boolean {
    const m = ISO_WITH_ZONE.exec(text);
    if (!m) return false;
    const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
    if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
    if (m[9] !== undefined && (Number(m[9]) > 23 || Number(m[10]) > 59)) return false;
    return day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export type CliEventDelayResult = { ok: true; notBefore?: string } | { ok: false; code: 'invalid_event'; message: string };

/**
 * The time a delayed publish is due (contract 28.1), from `notBefore` (an ISO 8601 time with a zone) or `delaySeconds` (a number, fractions allowed),
 * never both. At most 7 days ahead; a time that is not after `nowMs` (and a delay of 0) means "publish at once" and the answer has no `notBefore`.
 * Shared as vectors with the Python and .NET servers.
 */
export function resolveEventDelay(input: { notBefore?: unknown; delaySeconds?: unknown }, nowMs: number): CliEventDelayResult {
    const bad = (message: string): CliEventDelayResult => ({ ok: false, code: 'invalid_event', message });
    const hasTime = input.notBefore !== undefined && input.notBefore !== null;
    const hasDelay = input.delaySeconds !== undefined && input.delaySeconds !== null;
    if (hasTime && hasDelay) return bad('give notBefore or delaySeconds, not both');
    let dueMs: number;
    if (hasDelay) {
        const seconds = input.delaySeconds;
        if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return bad('delaySeconds is a number of seconds, 0 or more');
        if (seconds * 1000 > MAX_EVENT_DELAY_MS) return bad('an event can be delayed by at most 7 days');
        dueMs = nowMs + Math.round(seconds * 1000);
    } else if (hasTime) {
        const text = input.notBefore;
        if (typeof text !== 'string' || text.length > 40 || !isRealIsoTime(text) || Number.isNaN(Date.parse(text))) return bad('notBefore is an ISO 8601 time with a time zone, such as 2026-12-26T18:00:00Z');
        dueMs = Date.parse(text);
        if (dueMs - nowMs > MAX_EVENT_DELAY_MS) return bad('an event can be delayed by at most 7 days');
    } else return { ok: true };
    return dueMs <= nowMs ? { ok: true } : { ok: true, notBefore: new Date(dueMs).toISOString() };
}

/** The event a due row becomes (contract 28.1): the same id, `timestamp` the release time, `requestedAt` the time it was asked for. */
export function releaseScheduledEvent(row: CliScheduledEvent, nowIso: string): {
    id: string;
    type: string;
    timestamp: string;
    requestedAt: string;
    data: Record<string, unknown>;
    audience: Record<string, unknown>;
    source: string;
    hops: number;
    correlationId?: string;
    causationId?: string;
} {
    return {
        id: row.id,
        type: row.type,
        timestamp: nowIso,
        requestedAt: row.requestedAt,
        data: row.data,
        audience: row.audience,
        source: row.source,
        hops: row.hops,
        ...(row.correlationId ? { correlationId: row.correlationId } : {}),
        ...(row.causationId ? { causationId: row.causationId } : {}),
    };
}
