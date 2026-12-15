import { AuditEntry } from './audit-entry';
import { AuditQueryOptions } from './audit-query-options';

/**
 * Where the audit log is kept. The audit plugin (`@qodalis/cli-server-plugin-audit`)
 * keeps it in memory by default; implement this to keep it elsewhere.
 */
/** What {@link ICliAuditStore.statistics} answers. */
export interface AuditStatistics {
    total: number;
    /** Entries per bucket, `buckets` long. */
    counts: number[];
    byEvent: Array<{ event: string; count: number }>;
    /** The 20 actors with most entries (entries without an actor are not counted here). */
    byActor: Array<{ actor: string; count: number }>;
    /** How many distinct actors the entries have. */
    actors: number;
    /** Per bucket, the entries per event (most first), `buckets` long. */
    bucketEvents: Array<Array<{ event: string; count: number }>>;
    /** Timestamp (epoch milliseconds) of the oldest and of the newest matching entry; null when none match. */
    oldest: number | null;
    newest: number | null;
}

export interface ICliAuditStore {
    log(entry: AuditEntry): Promise<void>;
    /** Newest first. */
    getEntries(options?: AuditQueryOptions): Promise<AuditEntry[]>;
    clear(): Promise<void>;
    /** How many entries match the filters (`limit` and `offset` ignored); without it the API counts by reading the log in chunks. */
    count?(options?: AuditQueryOptions): Promise<number>;
    /**
     * Counts over the whole range (no entry cap): the total, the entries per time bucket (`buckets` columns of `bucketMs`
     * from `options.from`) and per event. Without it the API reads the log in chunks.
     */
    statistics?(options: AuditQueryOptions & { from: Date }, bucketMs: number, buckets: number): Promise<AuditStatistics>;
    /**
     * Deletes the entries recorded before `before`; returns how many. Run it on a
     * schedule to keep the log bounded. Optional: a store without it keeps everything
     * (`pruneAudit` returns 0).
     */
    prune?(before: Date): Promise<number>;
}

/** Deletes the audit entries recorded before `before` (`store.prune`); 0 when the store keeps everything. */
export async function pruneAudit(store: ICliAuditStore, before: Date): Promise<number> {
    return store.prune ? store.prune(before) : 0;
}
