/**
 * The events of the assistant: the stream of a conversation as server-sent events (spec 4.6), and the event the Console's socket carries
 * (`ai:conversation-updated`). The stream reads the stored events of the conversation from the number the client names, so a client that left and
 * came back (`after=<seq>`) gets what it missed, once; it wakes at once for an event this copy wrote and polls the store for the ones another copy wrote.
 */
import { eventFields, type QdEventDeclaration } from '@qodalis/server-abstractions';
import type { Request, Response } from 'express';
import type { AiStore } from './store';

/** The event to the Console's socket: the history list and another open tab refresh. */
export const AI_CONVERSATION_UPDATED = 'ai:conversation-updated';

/** The events the plugin sends to clients (its event catalog entries, with the internal ones of `lease.ts`). */
export const AI_CLIENT_EVENTS: QdEventDeclaration[] = [
    {
        type: AI_CONVERSATION_UPDATED,
        description: 'A conversation of the assistant was created, renamed, deleted or changed state; sent to its owner only',
        group: 'AI assistant',
        audience: { user: true },
        sample: { conversationId: 'c1' },
        schema: eventFields({ conversationId: 'string' }),
    },
];

/** Every Nth second of silence a comment line keeps the connection open (spec: 20 seconds). */
export const SSE_COMMENT_MS = 20_000;
/** How often the stored events are read again for the ones another copy of the server wrote. */
export const SSE_POLL_MS = 1000;
/** Events read at once. */
const BATCH = 200;

/** Wakes the streams of a conversation when an event of this copy was written. */
export class AiEventHub {
    private readonly waiters = new Map<string, Set<() => void>>();

    wake(conversationId: string): void {
        const set = this.waiters.get(conversationId);
        if (!set) return;
        for (const wake of [...set]) wake();
    }

    /** Resolves after `ms`, at a wake-up of the conversation or when the signal aborts, whichever is first. */
    wait(conversationId: string, ms: number, signal: AbortSignal): Promise<void> {
        return new Promise((resolve) => {
            const set = this.waiters.get(conversationId) ?? new Set<() => void>();
            this.waiters.set(conversationId, set);
            const done = () => {
                clearTimeout(timer);
                set.delete(done);
                if (set.size === 0 && this.waiters.get(conversationId) === set) this.waiters.delete(conversationId);
                signal.removeEventListener('abort', done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            set.add(done);
            if (signal.aborted) done();
            else signal.addEventListener('abort', done, { once: true });
        });
    }
}

export interface AiStreamOptions {
    commentMs?: number;
    pollMs?: number;
}

/** The streams that are open, so that a shutdown can end them. */
export class AiStreams {
    private readonly open = new Set<AbortController>();

    constructor(
        private readonly store: AiStore,
        private readonly hub: AiEventHub,
        private readonly options: AiStreamOptions = {},
    ) {}

    /** Serves the events of a conversation from `after` (exclusive) until the client leaves or the plugin shuts down. */
    async serve(req: Request, res: Response, conversationId: string, after: number): Promise<void> {
        const controller = new AbortController();
        this.open.add(controller);
        const leave = () => controller.abort();
        res.on('close', leave);
        req.on('close', leave);
        res.status(200).set({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        const commentMs = this.options.commentMs ?? SSE_COMMENT_MS;
        const pollMs = this.options.pollMs ?? SSE_POLL_MS;
        let cursor = after;
        let lastWrite = Date.now();
        try {
            while (!controller.signal.aborted) {
                const events = await this.store.events.after(conversationId, cursor, BATCH);
                for (const event of events) {
                    if (controller.signal.aborted) break;
                    res.write(`event: ${event.type.replace(/[\r\n]/g, '')}\nid: ${event.seq}\ndata: ${JSON.stringify(event.data ?? null)}\n\n`);
                    cursor = event.seq;
                    lastWrite = Date.now();
                }
                if (events.length === BATCH) continue;
                const quiet = Date.now() - lastWrite;
                if (quiet >= commentMs) {
                    res.write(': keep-alive\n\n');
                    lastWrite = Date.now();
                }
                await this.hub.wait(conversationId, Math.max(1, Math.min(pollMs, commentMs - (Date.now() - lastWrite))), controller.signal);
            }
        } catch {
            // the client went away or the store failed: the stream ends, the client reconnects with the last id it saw
        } finally {
            this.open.delete(controller);
            res.off('close', leave);
            req.off('close', leave);
            if (!res.writableEnded) res.end();
        }
    }

    /** Ends every open stream (the clients reconnect to another copy or to this one when it is back). */
    closeAll(): void {
        for (const controller of [...this.open]) controller.abort();
    }
}
