/**
 * Who owns a running conversation (spec section 4.3, "Rules"): the copy of the server that started a turn holds the conversation with an `ownerId` and a
 * `leaseUntil` it renews while the turn runs. Any copy takes over a `running` or `restarting` conversation whose lease ran out, at start and once a
 * minute. Every write the lease makes carries `expect.ownerId`, so a copy that lost the conversation can never write over the one that has it now.
 */
import { randomUUID } from 'crypto';
import { eventFields, type QdEventDeclaration } from '@qodalis/server-abstractions';
import type { AiConversation } from './model';
import type { AiStore } from './store';

/** The lease lasts a minute, is renewed every 15 seconds, and the conversations whose lease ran out are looked at once a minute. */
export const LEASE_MS = 60_000;
export const RENEW_MS = 15_000;
export const SCAN_MS = 60_000;
/** Events of a conversation whose turn is over are kept a day. */
export const EVENTS_KEPT_MS = 24 * 3_600_000;

/** `stop` was asked on a copy that does not run the turn: the copy that does stops it. */
export const AI_STOP_EVENT = 'ai:stop';
/** An approval was decided on a copy that may not own the turn: every copy looks whether the conversation can go on. */
export const AI_DECIDED_EVENT = 'ai:decided';

/** The events the ai plugin publishes (its event catalog entries; source `ai`). */
export const AI_EVENTS: QdEventDeclaration[] = [
    {
        type: AI_STOP_EVENT,
        description: 'A person stopped a conversation of the assistant on a copy of the server that does not run its turn: the copy that runs it stops the turn',
        group: 'AI assistant',
        audience: 'internal',
        triggers: false,
        history: false,
        sample: { conversationId: 'c1' },
        schema: eventFields({ conversationId: 'string' }),
    },
    {
        type: AI_DECIDED_EVENT,
        description: 'An approval of the assistant was decided: the copies of the server see whether the conversation that waited for it can go on',
        group: 'AI assistant',
        audience: 'internal',
        triggers: false,
        history: false,
        sample: { conversationId: 'c1', userId: 'u1' },
        schema: eventFields({ conversationId: 'string', userId: 'string' }),
    },
];

/** What the runner does with the conversations the lease gives it. */
export interface AiLeaseHandlers {
    /** The conversations this copy runs a turn of. */
    running(): string[];
    /** The lease of a turn this copy runs now belongs to another copy: the turn stops without writing. */
    lost(conversationId: string): void;
    /** A turn a crash left `running`: end it as `interrupted` (the conversation is already this copy's). */
    interrupted(conversation: AiConversation): Promise<void>;
    /** A turn a graceful shutdown left `restarting`: go on with it, or end it as `interrupted`. */
    restarted(conversation: AiConversation): Promise<void>;
    /** Graceful shutdown: stop the provider calls, give the tool calls their grace, set every turn this copy owns to `restarting`. */
    halt(): Promise<void>;
}

export interface AiLeaseDeps {
    store: AiStore;
    now: () => Date;
    /** An id made at process start (default: a random one). */
    ownerId?: string;
    /** Days after which an idle conversation is deleted; 0 or less: never. Read at every scan. */
    retentionDays?: () => number;
    logger?: { error(message: string): void };
}

export class AiLease {
    readonly ownerId: string;
    private readonly held = new Map<string, ReturnType<typeof setInterval>>();
    private handlers: AiLeaseHandlers | undefined;
    private scanTimer: ReturnType<typeof setInterval> | undefined;
    private scanning: Promise<void> | undefined;
    private shuttingDown = false;

    constructor(private readonly deps: AiLeaseDeps) {
        this.ownerId = deps.ownerId ?? randomUUID();
    }

    /** True once a graceful shutdown began: nothing takes a conversation over and no run starts. */
    get closing(): boolean {
        return this.shuttingDown;
    }

    bind(handlers: AiLeaseHandlers): void {
        this.handlers = handlers;
    }

    /** The owner and the end of the lease a conversation gets when this copy starts a turn on it. */
    fields(): { ownerId: string; leaseUntil: string } {
        return { ownerId: this.ownerId, leaseUntil: new Date(this.deps.now().getTime() + LEASE_MS).toISOString() };
    }

    /** What a write must find: the conversation is this copy's. */
    expect(): { ownerId: string } {
        return { ownerId: this.ownerId };
    }

    /** The fields of a conversation this copy lets go of while its lease is already over (`restarting`: the next copy takes it at once). */
    expired(): { ownerId: null; leaseUntil: string } {
        return { ownerId: null, leaseUntil: new Date(this.deps.now().getTime() - 1).toISOString() };
    }

    /** Renews the lease of a conversation every {@link RENEW_MS} until the returned function is called. Holding it again replaces the earlier hold. */
    hold(conversationId: string): () => void {
        this.held.get(conversationId) && clearInterval(this.held.get(conversationId)!);
        const timer = setInterval(() => void this.renew(conversationId), RENEW_MS);
        timer.unref();
        this.held.set(conversationId, timer);
        return () => {
            if (this.held.get(conversationId) !== timer) return;
            clearInterval(timer);
            this.held.delete(conversationId);
        };
    }

    /** Renews the lease of every held conversation now (what the timers do; the tests call it). */
    async renewAll(): Promise<void> {
        await Promise.all([...this.held.keys()].map((id) => this.renew(id)));
    }

    private async renew(conversationId: string): Promise<void> {
        try {
            const kept = await this.deps.store.conversations.update(conversationId, { leaseUntil: this.fields().leaseUntil }, { ownerId: this.ownerId });
            // Not ours any more (a copy took it over while this one was stalled): the turn must stop without writing
            if (!kept) this.handlers?.lost(conversationId);
        } catch (error) {
            this.deps.logger?.error(`ai: the lease of conversation ${conversationId} could not be renewed: ${(error as Error)?.message ?? error}`);
        }
    }

    /** Takes over the `running` and `restarting` conversations whose lease ran out and are not this copy's. */
    async takeOver(): Promise<void> {
        const handlers = this.handlers;
        if (!handlers || this.shuttingDown) return;
        const now = this.deps.now();
        const candidates = await this.deps.store.conversations.takeOverCandidates(now.toISOString());
        for (const c of candidates) {
            if (this.shuttingDown) return;
            if (handlers.running().includes(c.id)) continue;
            const mine = this.fields();
            // Only one copy wins: the write finds the conversation as it was read
            const won = await this.deps.store.conversations.update(c.id, mine, { status: c.status, ownerId: c.ownerId ?? null });
            if (!won) continue;
            const release = this.hold(c.id);
            try {
                const taken: AiConversation = { ...c, ...mine };
                await (c.status === 'restarting' ? handlers.restarted(taken) : handlers.interrupted(taken));
            } catch (error) {
                this.deps.logger?.error(`ai: taking over conversation ${c.id} failed: ${(error as Error)?.message ?? error}`);
            } finally {
                release();
            }
        }
    }

    /** What the minute timer does: takes over, deletes the conversations past their retention (never a running one) and the events of finished turns older than a day. */
    async maintain(): Promise<void> {
        await this.takeOver();
        const now = this.deps.now().getTime();
        const days = this.deps.retentionDays?.() ?? 0;
        if (days > 0) await this.deps.store.conversations.deleteOlderThan(new Date(now - days * 86_400_000).toISOString());
        await this.deps.store.events.prune(new Date(now - EVENTS_KEPT_MS).toISOString());
    }

    /** Looks at once, then every {@link SCAN_MS}. The timer never keeps the process alive. */
    start(): void {
        if (this.scanTimer) return;
        const scan = () => {
            this.scanning ??= this.maintain()
                .catch((error) => this.deps.logger?.error(`ai: the scan of the conversations failed: ${(error as Error)?.message ?? error}`))
                .finally(() => {
                    this.scanning = undefined;
                });
            return this.scanning;
        };
        this.scanTimer = setInterval(() => void scan(), SCAN_MS);
        this.scanTimer.unref();
        void scan();
    }

    /** Graceful shutdown: the turns this copy owns become `restarting` for the copy that takes them over, then nothing of the lease runs. */
    async shutdown(): Promise<void> {
        // First of all: no scan takes a conversation (this copy's own `restarting` ones included) and no request starts a run
        this.shuttingDown = true;
        if (this.scanTimer) clearInterval(this.scanTimer);
        this.scanTimer = undefined;
        await this.handlers?.halt();
        await this.scanning;
        this.dispose();
    }

    /** Stops every timer without touching a conversation. */
    dispose(): void {
        if (this.scanTimer) clearInterval(this.scanTimer);
        this.scanTimer = undefined;
        for (const timer of this.held.values()) clearInterval(timer);
        this.held.clear();
    }
}
