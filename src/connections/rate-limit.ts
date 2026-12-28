/** A sliding-window limit per actor. A slot is reserved before the work and released when the work turned out not to count; an actor with no slot left has no entry. */
export class ActorRateLimit {
    private readonly calls = new Map<string, number[]>();
    private last = 0;

    constructor(
        private readonly max: number,
        private readonly windowMs: number,
        private readonly now: () => number = Date.now,
    ) {}

    /** Actors that hold at least one slot of the window. */
    get size(): number {
        return this.calls.size;
    }

    /** Takes a slot: its id, or undefined when the actor has none left in the window. */
    reserve(key: string): number | undefined {
        const now = this.now();
        this.sweep();
        const recent = (this.calls.get(key) ?? []).filter((t) => now - t < this.windowMs);
        if (recent.length >= this.max) {
            this.calls.set(key, recent);
            return undefined;
        }
        // Ids grow, so two slots taken in one millisecond stay apart
        const slot = Math.max(now, this.last + 1);
        this.last = slot;
        recent.push(slot);
        this.calls.set(key, recent);
        return slot;
    }

    /** Milliseconds until the actor has a slot again (0 when it has one now). */
    retryAfterMs(key: string): number {
        const now = this.now();
        const recent = (this.calls.get(key) ?? []).filter((t) => now - t < this.windowMs);
        if (recent.length < this.max) return 0;
        return Math.max(0, recent[0] + this.windowMs - now);
    }

    /** Gives a slot back (the call was refused for its input and did not run anything). */
    release(key: string, slot: number): void {
        const left = (this.calls.get(key) ?? []).filter((t) => t !== slot);
        if (left.length) this.calls.set(key, left);
        else this.calls.delete(key);
    }

    /** Drops what left the window and the actors that have nothing left. */
    sweep(): void {
        const now = this.now();
        for (const [key, times] of this.calls) {
            const recent = times.filter((t) => now - t < this.windowMs);
            if (recent.length) this.calls.set(key, recent);
            else this.calls.delete(key);
        }
    }
}
