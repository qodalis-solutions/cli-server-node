import type { PageRequest } from '@qodalis/server-abstractions';
import { billableTokens, type AiApproval, type AiConversation, type AiEvent, type AiStoredMessage, type AiUsageRow } from './model';
import type { AiApprovalStore, AiConversationPatch, AiConversationStore, AiDecision, AiEventStore, AiMessageStore, AiStore, AiUsageStore, AiUsageTotals, Page } from './store';

const copy = <T>(value: T): T => (value === undefined ? value : structuredClone(value));
const pageOf = <T>(all: T[], paging: PageRequest): Page<T> => ({ items: all.slice(paging.skip, paging.skip + paging.size), total: all.length });
const LIVE = ['running', 'waiting_approval', 'restarting'];

/** The AI data in memory (lost on a restart): the store of a plugin without a database. */
export class MemoryAiStore implements AiStore {
    readonly kind = 'memory' as const;
    private readonly convs = new Map<string, AiConversation>();
    private readonly msgs = new Map<string, AiStoredMessage[]>();
    private readonly apps = new Map<string, AiApproval>();
    private readonly evs = new Map<string, AiEvent[]>();
    /** Last number given per conversation (never goes back, whatever is pruned). */
    private readonly seqs = new Map<string, number>();
    private readonly rows: AiUsageRow[] = [];

    private removeAll(id: string): void {
        this.convs.delete(id);
        this.msgs.delete(id);
        this.evs.delete(id);
        this.seqs.delete(id);
        for (const [key, a] of this.apps) if (a.conversationId === id) this.apps.delete(key);
    }

    readonly conversations: AiConversationStore = {
        create: async (c) => {
            if (this.convs.has(c.id)) throw new Error(`conversation ${c.id} exists`);
            this.convs.set(c.id, copy(c));
        },
        get: async (id) => copy(this.convs.get(id)),
        update: async (id, patch: AiConversationPatch, expect) => {
            const current = this.convs.get(id);
            if (!current || (expect?.status !== undefined && current.status !== expect.status) || (expect?.ownerId !== undefined && (current.ownerId ?? null) !== expect.ownerId)) return false;
            const next: Record<string, unknown> = { ...current };
            for (const [key, value] of Object.entries(patch)) {
                if (value === undefined) continue;
                if (value === null) delete next[key];
                else next[key] = copy(value);
            }
            this.convs.set(id, next as unknown as AiConversation);
            return true;
        },
        list: async (userId, paging, q) => {
            const needle = q?.trim().toLowerCase();
            const all = [...this.convs.values()]
                .filter((c) => c.userId === userId && (!needle || c.title.toLowerCase().includes(needle)))
                .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? 1 : -1));
            const page = pageOf(all, paging);
            return { items: page.items.map(copy), total: page.total };
        },
        delete: async (id) => {
            const had = this.convs.has(id);
            this.removeAll(id);
            return had;
        },
        takeOverCandidates: async (now) =>
            [...this.convs.values()].filter((c) => (c.status === 'running' || c.status === 'restarting') && c.leaseUntil !== undefined && c.leaseUntil < now).map(copy),
        deleteOlderThan: async (before) => {
            const old = [...this.convs.values()].filter((c) => !LIVE.includes(c.status) && c.updatedAt < before);
            for (const c of old) this.removeAll(c.id);
            return old.length;
        },
        deleteForUser: async (userId) => {
            const mine = [...this.convs.values()].filter((c) => c.userId === userId);
            for (const c of mine) this.removeAll(c.id);
            return mine.length;
        },
        latestUserNames: async (userIds) => {
            const out = new Map<string, { at: string; name: string }>();
            for (const c of this.convs.values()) {
                if (!userIds.includes(c.userId) || !c.userName) continue;
                const had = out.get(c.userId);
                if (!had || c.updatedAt > had.at) out.set(c.userId, { at: c.updatedAt, name: c.userName });
            }
            return new Map([...out].map(([id, v]) => [id, v.name]));
        },
    };

    readonly messages: AiMessageStore = {
        append: async (message) => {
            const list = this.msgs.get(message.conversationId) ?? [];
            const stored: AiStoredMessage = { ...copy(message), index: list.length };
            list.push(stored);
            this.msgs.set(message.conversationId, list);
            return copy(stored);
        },
        list: async (conversationId, paging) => {
            const page = pageOf(this.msgs.get(conversationId) ?? [], paging);
            return { items: page.items.map(copy), total: page.total };
        },
        all: async (conversationId) => (this.msgs.get(conversationId) ?? []).map(copy),
    };

    readonly approvals: AiApprovalStore = {
        create: async (a) => {
            if (this.apps.has(a.id)) throw new Error(`approval ${a.id} exists`);
            this.apps.set(a.id, copy(a));
        },
        get: async (id) => copy(this.apps.get(id)),
        decide: async (id, d: AiDecision) => {
            const a = this.apps.get(id);
            if (!a || a.status !== 'pending') return false;
            a.status = d.status;
            if (d.scope !== undefined) a.scope = d.scope;
            if (d.reason !== undefined) a.reason = d.reason;
            if (d.args !== undefined) a.args = copy(d.args);
            if (d.argsHash !== undefined) a.argsHash = d.argsHash;
            if (d.class !== undefined) a.class = d.class;
            a.decidedBy = d.decidedBy;
            a.decidedAt = d.decidedAt;
            return true;
        },
        pending: async (conversationId) => [...this.apps.values()].filter((a) => a.conversationId === conversationId && a.status === 'pending').map(copy),
        list: async (conversationId) => [...this.apps.values()].filter((a) => a.conversationId === conversationId).map(copy),
        expireApproved: async (conversationId, callIds) => {
            let count = 0;
            for (const a of this.apps.values()) {
                if (a.conversationId === conversationId && a.status === 'approved' && callIds.includes(a.callId)) {
                    a.status = 'expired';
                    count++;
                }
            }
            return count;
        },
        expire: async (conversationId) => {
            let count = 0;
            for (const a of this.apps.values()) {
                if (a.conversationId === conversationId && a.status === 'pending') {
                    a.status = 'expired';
                    count++;
                }
            }
            return count;
        },
    };

    readonly events: AiEventStore = {
        append: async (conversationId, type, data) => {
            const list = this.evs.get(conversationId) ?? [];
            const seq = Math.max(this.seqs.get(conversationId) ?? 0, this.convs.get(conversationId)?.lastSeq ?? 0) + 1;
            this.seqs.set(conversationId, seq);
            list.push({ conversationId, seq, type, data: copy(data), at: new Date().toISOString() });
            this.evs.set(conversationId, list);
            const conv = this.convs.get(conversationId);
            if (conv && conv.lastSeq < seq) conv.lastSeq = seq;
            return seq;
        },
        after: async (conversationId, seq, limit) => (this.evs.get(conversationId) ?? []).filter((e) => e.seq > seq).slice(0, limit).map(copy),
        prune: async (before) => {
            let count = 0;
            for (const [id, list] of this.evs) {
                const conv = this.convs.get(id);
                if (conv && LIVE.includes(conv.status)) continue;
                const keep = list.filter((e) => e.at >= before);
                count += list.length - keep.length;
                this.evs.set(id, keep);
            }
            return count;
        },
    };

    readonly usage: AiUsageStore = {
        add: async (row) => {
            this.rows.push(copy(row));
        },
        sumBillable: async (userId, from, to) => this.range(userId, from, to).reduce((sum, r) => sum + billableTokens(r), 0),
        byDay: async (userId, from, to) => {
            const days = new Map<string, AiUsageTotals>();
            for (const r of this.range(userId, from, to)) add(days, r.at.slice(0, 10), r);
            return [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, t]) => ({ day, ...t }));
        },
        byDayModel: async (userId, from, to) => {
            const keys = new Map<string, AiUsageTotals>();
            for (const r of this.range(userId, from, to)) add(keys, `${r.at.slice(0, 10)}\u0000${r.model}`, r);
            return [...keys.entries()]
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([key, t]) => {
                    const [day, model] = key.split('\u0000');
                    return { day, model, ...t };
                });
        },
        byUser: async (from, to, paging) => {
            const users = new Map<string, AiUsageTotals>();
            for (const r of this.range(undefined, from, to)) add(users, r.userId, r);
            const all = [...users.entries()].sort(([ak, a], [bk, b]) => b.billable - a.billable || (ak < bk ? -1 : 1)).map(([userId, t]) => ({ userId, ...t }));
            return pageOf(all, paging);
        },
    };

    private range(userId: string | undefined, from: string, to: string): AiUsageRow[] {
        return this.rows.filter((r) => (userId === undefined || r.userId === userId) && r.at >= from && r.at < to);
    }

    async ready(): Promise<void> {}
    async close(): Promise<void> {}
}

function add(map: Map<string, AiUsageTotals>, key: string, r: AiUsageRow): void {
    const t = map.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, billable: 0, cost: null };
    t.input += r.input;
    t.output += r.output;
    t.cacheRead += r.cacheRead;
    t.cacheWrite += r.cacheWrite;
    t.billable += billableTokens(r);
    if (r.cost !== undefined && r.cost !== null) t.cost = (t.cost ?? 0) + r.cost;
    map.set(key, t);
}
