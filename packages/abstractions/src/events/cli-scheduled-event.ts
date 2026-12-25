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
    add(event: CliScheduledEvent): Promise<void>;
    count(): Promise<number>;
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
/** How often a copy looks for due scheduled events, and how long a claim on a row lasts. */
export const SCHEDULED_SWEEP_MS = 5_000;
export const SCHEDULED_CLAIM_MS = 60_000;
