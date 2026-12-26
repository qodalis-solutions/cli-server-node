/** How long a store answers "unavailable" at once after Redis did not answer (contract 40). */
export const REDIS_FAIL_FAST_MS = 1000;

/** What a store throws while its fail-fast window is open: no command reached Redis. */
export class RedisUnavailableError extends Error {
    constructor(readonly reason: string) {
        super(`the Redis config store is unavailable (no answer; it is not asked again for ${REDIS_FAIL_FAST_MS / 1000} second): ${reason}`);
        this.name = 'RedisUnavailableError';
    }
}

/** A reply of Redis itself (`WRONGTYPE`, `NOSCRIPT`, ...) shows Redis is there: only what is not one counts as "cannot be reached". */
export function redisNotReached(err: unknown): boolean {
    return !!err && (err as { name?: string }).name !== 'ReplyError';
}

/**
 * Contract 40, fail fast: after a command timed out or the connection was refused, calls through the gate throw {@link RedisUnavailableError} at once
 * for a second instead of each waiting for its own timeout. The first call after the window goes to Redis again. A ping goes to Redis always:
 * an answer closes the window, a failure opens it.
 */
export class RedisFailFast {
    private until = 0;
    private last = '';

    constructor(
        private readonly now: () => number = Date.now,
        private readonly ms: number = REDIS_FAIL_FAST_MS,
    ) {}

    get open(): boolean {
        return this.now() < this.until;
    }

    /** Opens the window (a command that was not answered, or a pipeline entry that was not). */
    trip(err: unknown): void {
        if (!redisNotReached(err)) return;
        this.last = (err as Error)?.message ?? String(err);
        this.until = this.now() + this.ms;
    }

    /** Redis answered. */
    clear(): void {
        this.until = 0;
    }

    /** One command: refused at once while the window is open; a failure opens it. */
    async run<T>(call: () => Promise<T>): Promise<T> {
        if (this.open) throw new RedisUnavailableError(this.last);
        try {
            return await call();
        } catch (err) {
            this.trip(err);
            throw err;
        }
    }

    /** The answers of a pipeline: an entry that was not answered opens the window (the pipeline resolves even when its commands fail). */
    results<T extends Array<[Error | null, unknown]> | null>(results: T): T {
        for (const entry of results ?? []) if (entry[0]) this.trip(entry[0]);
        return results;
    }

    /** A call that always goes to Redis (a ping). */
    async probe<T>(call: () => Promise<T>): Promise<T> {
        try {
            const result = await call();
            this.clear();
            return result;
        } catch (err) {
            this.trip(err);
            throw err;
        }
    }
}
