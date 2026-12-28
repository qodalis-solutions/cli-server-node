import { DataExplorerCaller } from '@qodalis/cli-server-abstractions';

/** A request the executor started: its abort signal and the call that ends it. */
export interface DataExplorerRunningTicket {
    /** Fires when `cancel` stops the request or the caller's own signal fires. */
    signal: AbortSignal;
    /** Removes the request from the registry. Call it when the request ends, success or not. */
    done(): void;
    /** Set when the request was refused (its id is already running for this owner); `done` then does nothing. */
    error?: string;
}

/** Who owns a request: the user, else the client address, else everyone anonymous. */
export function ownerOf(caller: DataExplorerCaller | undefined): string {
    return caller?.userId ?? caller?.remoteAddress ?? 'anonymous';
}

/**
 * The requests that are running, by the id the client gave them, so `POST /cancel` can stop one. Kept in the
 * process (a request on another copy of the server is not seen here). Only the owner of a request can cancel it.
 */
export class DataExplorerRunningRequests {
    private readonly entries = new Map<string, () => void>();
    /** Every running request by the source it reads, with or without an id (a removed source stops them). */
    private readonly bySource = new Map<string, Set<() => void>>();

    private key(requestId: string, caller: DataExplorerCaller | undefined): string {
        return `${ownerOf(caller)}\u0000${requestId}`;
    }

    /**
     * Registers a request. Without an id nothing is registered, but the ticket still has a signal that follows
     * the caller's. An id that the same owner already has running is refused (`error`) and replaces nothing.
     * @param requestId - The id the client made up, or undefined.
     * @param caller - Who runs it.
     * @param signal - The caller's own signal; aborting it aborts the ticket's.
     */
    start(requestId: string | undefined, caller: DataExplorerCaller | undefined, signal?: AbortSignal, source?: string): DataExplorerRunningTicket {
        const controller = new AbortController();
        const key = requestId ? this.key(requestId, caller) : undefined;
        if (key && this.entries.has(key)) {
            return { signal: controller.signal, done: () => undefined, error: `Request '${requestId}' is already running` };
        }
        const abort = () => controller.abort();
        if (signal?.aborted) controller.abort();
        else signal?.addEventListener('abort', abort, { once: true });
        if (key) this.entries.set(key, abort);
        if (source) {
            const set = this.bySource.get(source) ?? new Set<() => void>();
            set.add(abort);
            this.bySource.set(source, set);
        }
        return {
            signal: controller.signal,
            done: () => {
                signal?.removeEventListener('abort', abort);
                if (key && this.entries.get(key) === abort) this.entries.delete(key);
                if (source) {
                    const set = this.bySource.get(source);
                    set?.delete(abort);
                    if (set && set.size === 0) this.bySource.delete(source);
                }
            },
        };
    }

    /**
     * Aborts a running request.
     * @returns False when no request of this caller has that id (another owner's request is not seen).
     */
    cancel(requestId: string, caller: DataExplorerCaller | undefined): boolean {
        const abort = this.entries.get(this.key(requestId, caller));
        if (!abort) return false;
        abort();
        return true;
    }

    /** Aborts every running request that reads the source (it was changed or removed); returns how many. */
    cancelSource(source: string): number {
        const aborts = [...(this.bySource.get(source) ?? [])];
        for (const abort of aborts) abort();
        return aborts.length;
    }
}
