import type { CaptureRecord, MessageAttachment, Channel, MessageEvent, MessageQuery, MessageRecord, MessageStatus, ProviderRecord, SuppressionRecord, TemplateRecord } from './model';
import { COUNTS_FOR_RATE_LIMIT, DuplicateIdempotencyKeyError, type MessageStats, type MessagingStore } from './store';

const clone = <T>(v: T): T => structuredClone(v);

/** The plugin's data in memory (lost on a restart): the default without a database, and the store of most tests. */
export class MemoryMessagingStore implements MessagingStore {
    readonly kind = 'memory' as const;
    readonly ready = Promise.resolve();
    private messages = new Map<string, MessageRecord>();
    private events: MessageEvent[] = [];
    private templates = new Map<string, TemplateRecord>();
    private suppressions = new Map<string, SuppressionRecord>();
    private providers = new Map<string, ProviderRecord>();
    private capture: CaptureRecord[] = [];
    /** Attachment content by owner (a message or a capture item). */
    private attachments = new Map<string, MessageAttachment[]>();

    async insertMessages(items: Array<{ message: MessageRecord; event: MessageEvent; attachments?: MessageAttachment[] }>) {
        for (const { message } of items) {
            if (message.idempotencyKey) for (const m of this.messages.values()) if (m.idempotencyKey === message.idempotencyKey) throw new DuplicateIdempotencyKeyError(message.idempotencyKey);
        }
        for (const { message, event, attachments } of items) await this.insertMessage(message, event, attachments);
    }

    async insertMessage(message: MessageRecord, event: MessageEvent, attachments?: MessageAttachment[]) {
        if (message.idempotencyKey) for (const m of this.messages.values()) if (m.idempotencyKey === message.idempotencyKey) throw new DuplicateIdempotencyKeyError(message.idempotencyKey);
        this.messages.set(message.id, clone(message));
        this.events.push(clone(event));
        if (attachments?.length) this.attachments.set(message.id, clone(attachments));
    }

    async getAttachments(ownerId: string) {
        return clone(this.attachments.get(ownerId) ?? []);
    }

    async getMessage(id: string) {
        const m = this.messages.get(id);
        return m ? clone(m) : undefined;
    }

    async findByIdempotencyKey(key: string, since: string) {
        for (const m of this.messages.values()) if (m.idempotencyKey === key && m.createdAt >= since) return clone(m);
        return undefined;
    }

    async listDue(now: string, limit: number) {
        return [...this.messages.values()]
            .filter((m) => m.status === 'queued' && (m.sendAt ?? '') <= now && (m.nextAttemptAt ?? '') <= now)
            .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1))
            .slice(0, limit)
            .map(clone);
    }

    async claim(id: string, now: string, options: { token: string; leaseUntil: string; ignoreDue?: boolean }) {
        const m = this.messages.get(id);
        if (!m || m.status !== 'queued') return undefined;
        if (!options.ignoreDue && ((m.sendAt && m.sendAt > now) || (m.nextAttemptAt && m.nextAttemptAt > now))) return undefined;
        m.status = 'sending';
        m.updatedAt = now;
        m.claimToken = options.token;
        m.leaseUntil = options.leaseUntil;
        return clone(m);
    }

    async updateMessage(message: MessageRecord, event: MessageEvent | undefined, guard: { claimToken: string } | { onlyFrom: MessageStatus[] }) {
        const current = this.messages.get(message.id);
        if (!current) return false;
        const holds = 'claimToken' in guard ? current.status === 'sending' && current.claimToken === guard.claimToken : guard.onlyFrom.includes(current.status);
        if (!holds) return false;
        this.messages.set(message.id, clone(message));
        if (event) this.events.push(clone(event));
        return true;
    }

    async requeueStuck(now: string) {
        let n = 0;
        for (const m of this.messages.values()) {
            if (m.status === 'sending' && (!m.leaseUntil || m.leaseUntil < now)) {
                m.status = 'queued';
                m.updatedAt = now;
                m.claimToken = null;
                m.leaseUntil = null;
                n++;
            }
        }
        return n;
    }

    async listMessages(q: MessageQuery) {
        let items = [...this.messages.values()];
        if (q.status) items = items.filter((m) => m.status === q.status);
        if (q.channel) items = items.filter((m) => m.channel === q.channel);
        if (q.to) items = items.filter((m) => m.to.some((a) => a.toLowerCase().includes(q.to!.toLowerCase())));
        if (q.template) items = items.filter((m) => m.template === q.template);
        if (q.tag) items = items.filter((m) => m.tags.includes(q.tag!));
        if (q.since) items = items.filter((m) => m.createdAt >= q.since!);
        if (q.until) items = items.filter((m) => m.createdAt <= q.until!);
        items.sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1));
        return { items: items.slice(q.skip, q.skip + q.take).map(clone), total: items.length };
    }

    async listEvents(messageId: string) {
        return this.events.filter((e) => e.messageId === messageId).map(clone);
    }

    async countRecent(channel: Channel, address: string, since: string) {
        const a = address.toLowerCase();
        return [...this.messages.values()].filter((m) => m.channel === channel && m.createdAt >= since && COUNTS_FOR_RATE_LIMIT(m.status) && m.to.some((t) => t.toLowerCase() === a)).length;
    }

    async findByProviderMessageId(provider: string, providerMessageId: string) {
        for (const m of this.messages.values()) if (m.provider === provider && m.providerMessageId === providerMessageId) return clone(m);
        return undefined;
    }

    async stats(since: string): Promise<MessageStats> {
        const byStatus: Record<string, number> = {};
        const providers = new Map<string, { provider: string; sent: number; delivered: number; failed: number; bounced: number }>();
        for (const m of this.messages.values()) {
            if (m.createdAt < since) continue;
            byStatus[m.status] = (byStatus[m.status] ?? 0) + 1;
            if (!m.provider) continue;
            const p = providers.get(m.provider) ?? providers.set(m.provider, { provider: m.provider, sent: 0, delivered: 0, failed: 0, bounced: 0 }).get(m.provider)!;
            if (m.status === 'sent') p.sent++;
            else if (m.status === 'delivered') p.delivered++;
            else if (m.status === 'failed') p.failed++;
            else if (m.status === 'bounced' || m.status === 'complained') p.bounced++;
        }
        return { byStatus, byProvider: [...providers.values()].sort((a, b) => (a.provider < b.provider ? -1 : 1)) };
    }

    async releaseIdempotencyKeys(keys: string[], before: string) {
        for (const m of this.messages.values()) if (m.idempotencyKey && keys.includes(m.idempotencyKey) && m.createdAt < before) m.idempotencyKey = null;
    }

    async deleteMessage(id: string) {
        this.messages.delete(id);
        this.attachments.delete(id);
        this.events = this.events.filter((e) => e.messageId !== id);
    }

    async deleteOlderThan(before: string) {
        let n = 0;
        for (const [id, m] of this.messages) {
            if (m.updatedAt < before && m.status !== 'queued' && m.status !== 'sending') {
                this.messages.delete(id);
                this.attachments.delete(id);
                n++;
            }
        }
        this.events = this.events.filter((e) => this.messages.has(e.messageId));
        return n;
    }

    private static tkey = (key: string, channel: string, language: string) => `${key}\u0000${channel}\u0000${language}`;

    async getTemplate(key: string, channel: Channel, language: string) {
        const t = this.templates.get(MemoryMessagingStore.tkey(key, channel, language));
        return t ? clone(t) : undefined;
    }

    async listTemplates() {
        return [...this.templates.values()].map(clone);
    }

    async saveTemplate(t: TemplateRecord) {
        this.templates.set(MemoryMessagingStore.tkey(t.key, t.channel, t.language), clone(t));
    }

    async deleteTemplate(key: string, channel: Channel, language: string) {
        return this.templates.delete(MemoryMessagingStore.tkey(key, channel, language));
    }

    async getSuppression(channel: Channel, address: string) {
        const s = this.suppressions.get(`${channel}\u0000${address}`);
        return s ? clone(s) : undefined;
    }

    async listSuppressions(f: { channel?: Channel; q?: string; skip: number; take: number }) {
        let items = [...this.suppressions.values()];
        if (f.channel) items = items.filter((s) => s.channel === f.channel);
        if (f.q) items = items.filter((s) => s.address.includes(f.q!.toLowerCase()));
        items.sort((a, b) => (a.createdAt === b.createdAt ? (a.address < b.address ? -1 : 1) : a.createdAt < b.createdAt ? 1 : -1));
        return { items: items.slice(f.skip, f.skip + f.take).map(clone), total: items.length };
    }

    async addSuppression(r: SuppressionRecord) {
        const key = `${r.channel}\u0000${r.address}`;
        if (this.suppressions.has(key)) return false;
        this.suppressions.set(key, clone(r));
        return true;
    }

    async removeSuppression(channel: Channel, address: string) {
        return this.suppressions.delete(`${channel}\u0000${address}`);
    }

    async listProviders() {
        return [...this.providers.values()].map(clone);
    }

    async saveProvider(p: ProviderRecord) {
        this.providers.set(p.id, clone(p));
    }

    async deleteProvider(id: string) {
        return this.providers.delete(id);
    }

    async addCapture(r: CaptureRecord, attachments?: MessageAttachment[]) {
        this.capture.push(clone(r));
        if (attachments?.length) this.attachments.set(r.id, clone(attachments));
        if (this.capture.length > 500) for (const old of this.capture.splice(0, this.capture.length - 500)) this.attachments.delete(old.id);
    }

    async getCapture(id: string) {
        const c = this.capture.find((x) => x.id === id);
        return c ? clone(c) : undefined;
    }

    async listCapture(skip: number, take: number) {
        const newestFirst = [...this.capture].reverse();
        return { items: newestFirst.slice(skip, skip + take).map(clone), total: newestFirst.length };
    }

    async clearCapture() {
        for (const c of this.capture) this.attachments.delete(c.id);
        this.capture = [];
    }

    async deleteCaptureOlderThan(before: string) {
        const n = this.capture.length;
        for (const c of this.capture) if (c.createdAt < before) this.attachments.delete(c.id);
        this.capture = this.capture.filter((c) => c.createdAt >= before);
        return n - this.capture.length;
    }
}
