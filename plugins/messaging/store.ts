import type {
    CaptureRecord,
    MessageAttachment,
    Channel,
    MessageEvent,
    MessageQuery,
    MessageRecord,
    MessageStatus,
    ProviderRecord,
    SuppressionRecord,
    TemplateRecord,
} from './model';

export interface MessageStats {
    byStatus: Record<string, number>;
    byProvider: Array<{ provider: string; sent: number; delivered: number; failed: number; bounced: number }>;
}

/** Where the plugin keeps its data: in memory, or the tables of a database. */
export interface MessagingStore {
    readonly kind: 'memory' | 'database';
    /** Resolves once the store can be used (the tables exist). */
    readonly ready: Promise<void>;

    /** Saves a new message with its first event and the recipients (for the rate limit and the `to` filter), together. */
    insertMessage(message: MessageRecord, event: MessageEvent, attachments?: MessageAttachment[]): Promise<void>;
    /** Removes a message with its events and recipients (the loser of a concurrent duplicate send). */
    deleteMessage(id: string): Promise<void>;
    /** Saves several new messages (the split recipients of one push or chat send) together, or none; a duplicate idempotency key refuses all. */
    insertMessages(items: Array<{ message: MessageRecord; event: MessageEvent; attachments?: MessageAttachment[] }>): Promise<void>;
    /** Frees idempotency keys held by messages created before `before` (older than the 24 h window), so the key can be used again. */
    releaseIdempotencyKeys(keys: string[], before: string): Promise<void>;
    /** The content of a message's (or a capture item's) attachments, in order; empty when it has none or they are gone. */
    getAttachments(ownerId: string): Promise<MessageAttachment[]>;
    getMessage(id: string): Promise<MessageRecord | undefined>;
    /** The message with this idempotency key created at or after `since`. */
    findByIdempotencyKey(key: string, since: string): Promise<MessageRecord | undefined>;
    /** Queued messages due at `now` (sendAt and nextAttemptAt passed), oldest first. */
    listDue(now: string, limit: number): Promise<MessageRecord[]>;
    /**
     * Moves a message to `sending` when it is still `queued` and (unless `ignoreDue`) due (`SendAt` and `NextAttemptAt` not
     * after `now`), and returns the row as claimed (re-read); undefined when another worker, a cancel or a retry schedule
     * got there first. One conditional statement: two workers never both get the same message.
     */
    claim(id: string, now: string, options: { token: string; leaseUntil: string; ignoreDue?: boolean }): Promise<MessageRecord | undefined>;
    /**
     * Replaces the mutable fields and appends the event (when given), together, only while the guard holds: `claimToken` =
     * the message is still `sending` under that claim; `onlyFrom` = its status is one of those. False (nothing written) when
     * it does not, e.g. the lease was lost, or a webhook, a cancel or a retry changed the status first.
     */
    updateMessage(message: MessageRecord, event: MessageEvent | undefined, guard: { claimToken: string } | { onlyFrom: MessageStatus[] }): Promise<boolean>;
    /** Puts messages whose lease ended before `now` (a crashed worker) back in the queue; the count. */
    requeueStuck(now: string): Promise<number>;
    listMessages(query: MessageQuery): Promise<{ items: MessageRecord[]; total: number }>;
    listEvents(messageId: string): Promise<MessageEvent[]>;
    /** Messages to this address on this channel created at or after `since` that count for the rate limit (not suppressed, rate limited or cancelled). */
    countRecent(channel: Channel, address: string, since: string): Promise<number>;
    findByProviderMessageId(provider: string, providerMessageId: string): Promise<MessageRecord | undefined>;
    stats(since: string): Promise<MessageStats>;
    /** Deletes sent, delivered and failed messages (and bounced, complained, suppressed, rate limited, cancelled) last changed before `before`; the count. */
    deleteOlderThan(before: string): Promise<number>;

    getTemplate(key: string, channel: Channel, language: string): Promise<TemplateRecord | undefined>;
    listTemplates(): Promise<TemplateRecord[]>;
    saveTemplate(template: TemplateRecord): Promise<void>;
    deleteTemplate(key: string, channel: Channel, language: string): Promise<boolean>;

    getSuppression(channel: Channel, address: string): Promise<SuppressionRecord | undefined>;
    listSuppressions(filter: { channel?: Channel; q?: string; skip: number; take: number }): Promise<{ items: SuppressionRecord[]; total: number }>;
    /** Adds the suppression (a second one for the same address keeps the first). True when it was added. */
    addSuppression(record: SuppressionRecord): Promise<boolean>;
    removeSuppression(channel: Channel, address: string): Promise<boolean>;

    listProviders(): Promise<ProviderRecord[]>;
    saveProvider(provider: ProviderRecord): Promise<void>;
    deleteProvider(id: string): Promise<boolean>;

    addCapture(record: CaptureRecord, attachments?: MessageAttachment[]): Promise<void>;
    getCapture(id: string): Promise<CaptureRecord | undefined>;
    listCapture(skip: number, take: number): Promise<{ items: CaptureRecord[]; total: number }>;
    clearCapture(): Promise<void>;
    /** Deletes capture items created before `before`; the count. */
    deleteCaptureOlderThan(before: string): Promise<number>;
}

/** `insertMessage` found another message with the same idempotency key (the unique index): the send is a duplicate. */
export class DuplicateIdempotencyKeyError extends Error {
    constructor(readonly key: string) {
        super('a message with this idempotency key exists');
        this.name = 'DuplicateIdempotencyKeyError';
    }
}

export const COUNTS_FOR_RATE_LIMIT = (status: MessageStatus): boolean => status !== 'suppressed' && status !== 'rate_limited' && status !== 'cancelled';
