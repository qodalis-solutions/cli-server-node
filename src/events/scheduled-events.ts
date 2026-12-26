import { randomUUID } from 'crypto';
import { cliEventPatternMatches, MAX_MEMORY_SCHEDULED, type CliScheduledAddResult, type CliScheduledClaim, type CliScheduledEvent, type CliScheduledLimits, type ICliScheduledEventStore } from '@qodalis/cli-server-abstractions';

/** Delayed events in memory (contract 28.1): lost with the process, at most 10,000; for the memory transport only. */
export class MemoryScheduledEventStore implements ICliScheduledEventStore {
    readonly durable = false;
    readonly limit = MAX_MEMORY_SCHEDULED;
    private readonly rows = new Map<string, { event: CliScheduledEvent; bytes: number; token?: string; leaseUntil?: number }>();
    private bytes = 0;

    /** One synchronous step (no await between the checks and the insert), so concurrent callers cannot pass a cap together. */
    async add(event: CliScheduledEvent, limits: CliScheduledLimits): Promise<CliScheduledAddResult> {
        if (this.rows.has(event.id)) return 'exists';
        const size = JSON.stringify(event.data ?? {}).length;
        if (this.rows.size >= limits.maxRows || (limits.maxBytes !== undefined && this.bytes + size > limits.maxBytes)) return 'full';
        if (event.requestedBy) {
            let own = 0;
            for (const r of this.rows.values()) if (r.event.requestedBy === event.requestedBy) own++;
            if (own >= limits.maxOwnerRows) return 'owner_full';
        }
        this.rows.set(event.id, { event, bytes: size });
        this.bytes += size;
        return 'added';
    }

    private drop(id: string): void {
        const row = this.rows.get(id);
        if (!row) return;
        this.bytes -= row.bytes;
        this.rows.delete(id);
    }

    async count(): Promise<number> {
        return this.rows.size;
    }

    async get(id: string): Promise<CliScheduledEvent | undefined> {
        return this.rows.get(id)?.event;
    }

    async countsByType(): Promise<Record<string, number>> {
        const out: Record<string, number> = {};
        for (const { event } of this.rows.values()) out[event.type] = (out[event.type] ?? 0) + 1;
        return out;
    }

    async list(options: { pattern?: string; skip: number; take: number }): Promise<{ items: CliScheduledEvent[]; total: number }> {
        const all = [...this.rows.values()]
            .map((r) => r.event)
            .filter((e) => !options.pattern || cliEventPatternMatches(e.type, options.pattern))
            .sort((a, b) => (a.notBefore < b.notBefore ? -1 : a.notBefore > b.notBefore ? 1 : a.id < b.id ? -1 : 1));
        return { items: all.slice(options.skip, options.skip + options.take), total: all.length };
    }

    async cancel(id: string): Promise<boolean> {
        const row = this.rows.get(id);
        if (!row || (row.token && (row.leaseUntil ?? 0) > Date.now())) return false;
        this.drop(id);
        return true;
    }

    async claimDue(now: Date, limit: number, claimMs: number): Promise<CliScheduledClaim[]> {
        const due = [...this.rows.values()]
            .filter((r) => Date.parse(r.event.notBefore) <= now.getTime() && !(r.token && (r.leaseUntil ?? 0) > now.getTime()))
            .sort((a, b) => (a.event.notBefore < b.event.notBefore ? -1 : 1))
            .slice(0, limit);
        return due.map((r) => {
            r.token = randomUUID();
            r.leaseUntil = now.getTime() + claimMs;
            return { event: r.event, token: r.token };
        });
    }

    async complete(claim: CliScheduledClaim): Promise<void> {
        if (this.rows.get(claim.event.id)?.token === claim.token) this.drop(claim.event.id);
    }

    async unclaim(claim: CliScheduledClaim): Promise<void> {
        const row = this.rows.get(claim.event.id);
        if (row?.token === claim.token) {
            row.token = undefined;
            row.leaseUntil = undefined;
        }
    }
}
