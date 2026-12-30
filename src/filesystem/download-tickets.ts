import { createHash, randomBytes } from 'crypto';
import type { IQdCache } from '@qodalis/server-abstractions';
import type { IQdServerAuth, QdServerAuthContext } from '../auth/qd-server-auth';

/** How long a download ticket lives, in seconds. */
export const DOWNLOAD_TICKET_TTL_SECONDS = 300;

interface TicketEntry {
    expiresAt: number;
    /** Who the ticket was issued to (copied from the signed-in caller; permissions are checked afresh on every use). */
    ctx: QdServerAuthContext;
}

/**
 * Short-lived tickets that let `<img>`, `<video>`, `<audio>` and PDF viewers load `GET /fs/download?path&inline=1&ticket=` with a plain
 * URL. A ticket is 256 random bits, kept only as its SHA-256 in the server's cache (the shared store when several copies run, so any copy
 * accepts it), valid {@link DOWNLOAD_TICKET_TTL_SECONDS} for the user it was issued to and reusable within that time. On every use the
 * identity is re-validated by the sign-in provider (an ended session or a disabled user ends the ticket) and the caller re-checks the
 * permission. Never logged.
 */
export class DownloadTickets {
    constructor(
        private readonly cache: IQdCache,
        private readonly getAuth: () => IQdServerAuth | undefined,
        private readonly now: () => number = Date.now,
    ) {
        // Keys are hashes; the namespace is private so no page shows the identity stored with them
        this.store = cache.namespace('fs-download-tickets', { private: true });
    }

    private readonly store: IQdCache;

    private static key(ticket: string): string {
        return createHash('sha256').update(ticket).digest('hex');
    }

    /** Issues a ticket for the caller (`undefined` on an unprotected server: the ticket is returned and nothing is stored). */
    async issue(ctx: QdServerAuthContext | undefined): Promise<{ ticket: string; expiresIn: number }> {
        const ticket = randomBytes(32).toString('hex');
        if (ctx) {
            const entry: TicketEntry = { expiresAt: this.now() + DOWNLOAD_TICKET_TTL_SECONDS * 1000, ctx };
            await this.store.set(DownloadTickets.key(ticket), entry, { ttl: DOWNLOAD_TICKET_TTL_SECONDS });
        }
        return { ticket, expiresIn: DOWNLOAD_TICKET_TTL_SECONDS };
    }

    /** The live identity behind a ticket, or undefined when it is wrong, expired, or its session or user ended. */
    async resolve(ticket: string): Promise<QdServerAuthContext | undefined> {
        if (typeof ticket !== 'string' || ticket.length === 0 || ticket.length > 256) return undefined;
        const entry = await this.store.get<TicketEntry>(DownloadTickets.key(ticket));
        if (!entry || this.now() > entry.expiresAt) return undefined;
        const auth = this.getAuth();
        if (!auth) return entry.ctx;
        try {
            return (await auth.revalidate?.(entry.ctx)) ?? undefined;
        } catch {
            return undefined;
        }
    }
}
