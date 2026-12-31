import type { PageRequest } from '@qodalis/server-abstractions';
import type { AiApproval, AiConversation, AiEvent, AiStoredMessage, AiUsageRow, AiApprovalStatus, AiToolClass } from './model';

export interface Page<T> {
    items: T[];
    total: number;
}

/** A change to a conversation: the fields to write; `null` clears an optional one. */
export type AiConversationPatch = {
    [K in Exclude<keyof AiConversation, 'id'>]?: AiConversation[K] extends infer V ? (undefined extends V ? Exclude<V, undefined> | null : V) : never;
};

export interface AiDecision {
    status: Exclude<AiApprovalStatus, 'pending' | 'expired'>;
    scope?: 'once' | 'conversation';
    reason?: string;
    decidedBy: string;
    decidedAt: string;
    /** The arguments the person edited (the hash comes with them). */
    args?: Record<string, unknown>;
    argsHash?: string;
    /** The class of the edited arguments. */
    class?: AiToolClass;
}

/** Tokens summed over rows (`billable` as {@link billableTokens} adds it per call). */
export interface AiUsageTotals {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    billable: number;
    /** The sum of the stored cost of the rows; null when no row has a cost. */
    cost: number | null;
}

/** What a write to a conversation requires of it first. */
export interface AiExpect {
    status?: AiConversation['status'];
    /** The owner copy; `null`: no owner. */
    ownerId?: string | null;
}

export interface AiConversationStore {
    create(conversation: AiConversation): Promise<void>;
    get(id: string): Promise<AiConversation | undefined>;
    /**
     * Writes the patch; with `expect`, only while the conversation has that status and that owner (`ownerId: null`: nobody owns it; a key left out is not
     * checked), compared under the same lock as the write, so a copy that lost its lease cannot renew over the copy that took the conversation over.
     * False: not found, or an expectation did not match (nothing written).
     */
    update(id: string, patch: AiConversationPatch, expect?: AiExpect): Promise<boolean>;
    /** One person's conversations, the most recently updated first; `q` matches the title (case-insensitive). */
    list(userId: string, paging: PageRequest, q?: string): Promise<Page<AiConversation>>;
    /** With its messages, approvals and events. */
    delete(id: string): Promise<boolean>;
    /** `running` or `restarting` conversations whose lease ended before `now`. */
    takeOverCandidates(now: string): Promise<AiConversation[]>;
    /** Removes the idle and interrupted conversations not updated since `before` (with their messages, approvals and events); the count. */
    deleteOlderThan(before: string): Promise<number>;
    /** Removes every conversation of the person (usage rows stay); the count. */
    deleteForUser(userId: string): Promise<number>;
    /** The name stored on each person's latest conversation (people without a conversation are left out). */
    latestUserNames(userIds: string[]): Promise<Map<string, string>>;
}

export interface AiMessageStore {
    /** Gives the message the next index of its conversation. */
    append(message: Omit<AiStoredMessage, 'index'>): Promise<AiStoredMessage>;
    list(conversationId: string, paging: PageRequest): Promise<Page<AiStoredMessage>>;
    all(conversationId: string): Promise<AiStoredMessage[]>;
}

export interface AiApprovalStore {
    create(approval: AiApproval): Promise<void>;
    get(id: string): Promise<AiApproval | undefined>;
    /** Decides a pending approval: true once, false when it is not pending (or does not exist). */
    decide(id: string, decision: AiDecision): Promise<boolean>;
    pending(conversationId: string): Promise<AiApproval[]>;
    /** Every approval of the conversation, whatever its status, in the order they were created. */
    list(conversationId: string): Promise<AiApproval[]>;
    /** Marks the pending approvals of the conversation `expired`; the count. */
    expire(conversationId: string): Promise<number>;
    /** Marks the approved approvals of these calls `expired` (the call never ran: the decision no longer stands); the count. */
    expireApproved(conversationId: string, callIds: string[]): Promise<number>;
}

export interface AiEventStore {
    /** Stores an event with the next number of the conversation (1, 2, 3...), never reused. */
    append(conversationId: string, type: string, data: unknown): Promise<number>;
    after(conversationId: string, seq: number, limit: number): Promise<AiEvent[]>;
    /** Removes the events recorded before `before` of conversations that are not running; the count. */
    prune(before: string): Promise<number>;
}

export interface AiUsageStore {
    add(row: AiUsageRow): Promise<void>;
    /** Billable tokens of one person (or of everyone) from `from` (inclusive) to `to` (exclusive). */
    sumBillable(userId: string | undefined, from: string, to: string): Promise<number>;
    /** One row per UTC day, oldest first. */
    byDay(userId: string, from: string, to: string): Promise<Array<{ day: string } & AiUsageTotals>>;
    /** One row per UTC day and model, oldest day first; `userId` undefined: everyone. */
    byDayModel(userId: string | undefined, from: string, to: string): Promise<Array<{ day: string; model: string } & AiUsageTotals>>;
    /** One row per person, the most tokens first. */
    byUser(from: string, to: string, paging: PageRequest): Promise<Page<{ userId: string } & AiUsageTotals>>;
}

/** What the plugin keeps: conversations with their messages, approvals and events, and the usage rows. */
export interface AiStore {
    readonly kind: 'memory' | 'sql';
    readonly conversations: AiConversationStore;
    readonly messages: AiMessageStore;
    readonly approvals: AiApprovalStore;
    readonly events: AiEventStore;
    readonly usage: AiUsageStore;
    ready(): Promise<void>;
    close(): Promise<void>;
}
