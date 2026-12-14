import type {
    CaptureRecord,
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
    insertMessage(message: MessageRecord, event: MessageEvent): Promise<void>;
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
    claim(id: string, now: string, options?: { ignoreDue?: boolean }): Promise<MessageRecord | undefined>;
    /** Replaces the mutable fields and appends the event (when given), together. */
    updateMessage(message: MessageRecord, event?: MessageEvent): Promise<void>;
    /** Puts messages stuck in `sending` since before `before` back in the queue (a crash); the count. */
    requeueStuck(before: string, now: string): Promise<number>;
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

    addCapture(record: CaptureRecord): Promise<void>;
    listCapture(limit: number): Promise<CaptureRecord[]>;
    clearCapture(): Promise<void>;
    /** Deletes capture items created before `before`; the count. */
    deleteCaptureOlderThan(before: string): Promise<number>;
}

export const COUNTS_FOR_RATE_LIMIT = (status: MessageStatus): boolean => status !== 'suppressed' && status !== 'rate_limited' && status !== 'cancelled';
