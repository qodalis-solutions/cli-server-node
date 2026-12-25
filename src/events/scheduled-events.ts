import { randomUUID } from 'crypto';
import { cliEventPatternMatches, MAX_MEMORY_SCHEDULED, type CliScheduledClaim, type CliScheduledEvent, type ICliScheduledEventStore } from '@qodalis/cli-server-abstractions';

/** Delayed events in memory (contract 28.1): lost with the process, at most 10,000; for the memory transport only. */
export class MemoryScheduledEventStore implements ICliScheduledEventStore {
    readonly durable = false;
    readonly limit = MAX_MEMORY_SCHEDULED;
    private readonly rows = new Map<string, { event: CliScheduledEvent; token?: string; leaseUntil?: number }>();

    async add(event: CliScheduledEvent): Promise<void> {
        this.rows.set(event.id, { event });
    }

    async count(): Promise<number> {
        return this.rows.size;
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
        this.rows.delete(id);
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
        if (this.rows.get(claim.event.id)?.token === claim.token) this.rows.delete(claim.event.id);
    }

    async unclaim(claim: CliScheduledClaim): Promise<void> {
        const row = this.rows.get(claim.event.id);
        if (row?.token === claim.token) {
            row.token = undefined;
            row.leaseUntil = undefined;
        }
    }
}
