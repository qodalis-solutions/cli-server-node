import { createHash, randomBytes } from 'crypto';

/** Lifetime of a shell ticket in seconds (also sent as `expiresIn`). */
export const SHELL_TICKET_TTL_SECONDS = 30;
/** Most outstanding tickets kept at once. */
export const SHELL_TICKET_MAX = 10_000;

/**
 * Single-use WebSocket tickets for a shell protected by a static token (no users plugin).
 * In memory, per process; kept by the SHA-256 of the ticket, never the ticket itself.
 */
export class QdShellTickets {
    private readonly _expires = new Map<string, number>();

    /** Clock in ms (injectable for tests). */
    now: () => number = () => Date.now();
    /** Cap on outstanding tickets (injectable for tests). */
    max = SHELL_TICKET_MAX;

    /** Issues a ticket, or `undefined` when the store is still full after sweeping expired ones. */
    issue(): string | undefined {
        this.sweep();
        if (this._expires.size >= this.max) return undefined;
        const ticket = randomBytes(32).toString('hex');
        this._expires.set(hash(ticket), this.now() + SHELL_TICKET_TTL_SECONDS * 1000);
        return ticket;
    }

    /** Removes the ticket, then reports whether it was known and unexpired (a second call fails). */
    consume(ticket: string): boolean {
        const key = hash(ticket);
        const expires = this._expires.get(key);
        this._expires.delete(key);
        return expires !== undefined && expires > this.now();
    }

    private sweep(): void {
        const now = this.now();
        for (const [key, expires] of this._expires) if (expires <= now) this._expires.delete(key);
    }
}

function hash(ticket: string): string {
    return createHash('sha256').update(ticket, 'utf8').digest('hex');
}
