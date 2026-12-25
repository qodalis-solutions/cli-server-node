/**
 * Allows a `refresh=1` (a read that bypasses and replaces a kept answer) at most once per interval for each entry (contract 20.3): in between the
 * kept answer is served, so a reader with plain read access cannot drive an external store or a database at request rate.
 */
export class CliRefreshGate {
    private readonly last = new Map<string, number>();

    constructor(
        private readonly everyMs = 10_000,
        private readonly now: () => number = Date.now,
        private readonly maxEntries = 1000,
    ) {}

    /** True (and recorded) when the entry may be refreshed now. */
    allow(key: string): boolean {
        const now = this.now();
        const previous = this.last.get(key);
        if (previous !== undefined && now - previous < this.everyMs) return false;
        if (this.last.size >= this.maxEntries) for (const [k, at] of this.last) if (now - at >= this.everyMs) this.last.delete(k);
        if (this.last.size >= this.maxEntries) return false;
        this.last.set(key, now);
        return true;
    }
}
