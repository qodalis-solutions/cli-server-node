/** The AI stores: one suite against the memory store and the SQL store (SQLite). */
import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { sqliteConnection } from '@qodalis/server-plugin-databases';
import { MemoryAiStore } from '../../plugins/ai/memory-store';
import { SqlAiStore, AI_TABLES } from '../../plugins/ai/sql-store';
import { qdTableName } from '@qodalis/server-abstractions';
import type { AiStore } from '../../plugins/ai/store';
import type { AiApproval, AiConversation, AiStoredMessage } from '../../plugins/ai/model';

const T0 = Date.UTC(2026, 11, 30, 10, 0, 0);
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const paging = (page = 1, size = 20) => ({ page, size, skip: (page - 1) * size });

interface Rig {
    store: AiStore;
    db?: Database.Database;
}
const open: Rig[] = [];
afterEach(() => {
    for (const r of open.splice(0)) r.db?.close();
});

async function make(kind: 'memory' | 'sql'): Promise<Rig> {
    let rig: Rig;
    if (kind === 'memory') rig = { store: new MemoryAiStore() };
    else {
        const db = new Database(':memory:');
        const store = new SqlAiStore({ connection: sqliteConnection(db) });
        await store.ready();
        rig = { store, db };
    }
    open.push(rig);
    return rig;
}

const conversation = (over: Partial<AiConversation> = {}): AiConversation => ({
    id: randomUUID(), userId: 'u1', userName: 'Ana', title: 'Hello', status: 'idle', auth: { userId: 'u1' }, providerType: 'test', model: 'test-model', grants: [], loadedTools: [],
    lastSeq: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, createdAt: at(0), updatedAt: at(0), ...over,
});
const message = (conversationId: string, over: Partial<AiStoredMessage> = {}): Omit<AiStoredMessage, 'index'> => ({
    id: randomUUID(), conversationId, role: 'user', parts: [{ kind: 'text', text: 'hi' }], createdAt: at(1), ...over,
});
const approval = (conversationId: string, over: Partial<AiApproval> = {}): AiApproval => ({
    id: randomUUID(), conversationId, callId: 'c1', tool: 'files_write', args: { path: '/a' }, argsHash: 'h', class: 'change', status: 'pending', ...over,
});

describe.each(['memory', 'sql'] as const)('AI store (%s)', (kind) => {
    it('numbers events 1, 2, 3 per conversation and reads the ones after a number in order', async () => {
        const { store } = await make(kind);
        const a = conversation();
        const b = conversation();
        await store.conversations.create(a);
        await store.conversations.create(b);
        expect(await store.events.append(a.id, 'text', { delta: 'x' })).toBe(1);
        expect(await store.events.append(a.id, 'text', { delta: 'y' })).toBe(2);
        expect(await store.events.append(a.id, 'end', { reason: 'stop' })).toBe(3);
        expect(await store.events.append(b.id, 'text', {})).toBe(1);
        const after = await store.events.after(a.id, 1, 10);
        expect(after.map((e) => [e.seq, e.type, e.data])).toEqual([[2, 'text', { delta: 'y' }], [3, 'end', { reason: 'stop' }]]);
        expect((await store.events.after(a.id, 0, 2)).map((e) => e.seq)).toEqual([1, 2]);
        expect((await store.conversations.get(a.id))?.lastSeq).toBe(3);
        // events of a finished conversation older than the cut are pruned, others stay
        expect(await store.events.prune(new Date(Date.now() + 60_000).toISOString())).toBe(4);
        expect(await store.events.after(a.id, 0, 10)).toEqual([]);
        // and the numbers do not start again
        expect(await store.events.append(a.id, 'text', {})).toBe(4);
    });

    it('update with an expectation that does not match changes nothing and answers false', async () => {
        const { store } = await make(kind);
        const c = conversation();
        await store.conversations.create(c);
        expect(await store.conversations.update(c.id, { status: 'running', ownerId: 'o1', leaseUntil: at(60) }, { status: 'idle' })).toBe(true);
        expect(await store.conversations.update(c.id, { title: 'Changed', status: 'idle' }, { status: 'idle' })).toBe(false);
        expect(await store.conversations.get(c.id)).toMatchObject({ title: 'Hello', status: 'running', ownerId: 'o1', leaseUntil: at(60) });
        expect(await store.conversations.update(c.id, { ownerId: null, leaseUntil: null, status: 'idle', grants: ['a'], tokens: { input: 5, output: 6, cacheRead: 1, cacheWrite: 2 } })).toBe(true);
        const after = await store.conversations.get(c.id);
        expect(after).toMatchObject({ status: 'idle', grants: ['a'], tokens: { input: 5, output: 6, cacheRead: 1, cacheWrite: 2 } });
        expect(after?.ownerId).toBeUndefined();
        expect(await store.conversations.update('missing', { title: 'x' })).toBe(false);
    });

    it('update can require the owner too: a renewal by a stale owner answers false and writes nothing', async () => {
        const { store } = await make(kind);
        const c = conversation();
        await store.conversations.create(c);
        // nobody owns it: only an expectation of no owner passes
        expect(await store.conversations.update(c.id, { leaseUntil: at(5) }, { status: 'idle', ownerId: 'A' })).toBe(false);
        expect(await store.conversations.update(c.id, { status: 'running', ownerId: 'B', leaseUntil: at(60) }, { status: 'idle', ownerId: null })).toBe(true);
        // copy A, whose lease ran out, renews: the owner is B now
        expect(await store.conversations.update(c.id, { leaseUntil: at(120), ownerId: 'A' }, { status: 'running', ownerId: 'A' })).toBe(false);
        expect(await store.conversations.get(c.id)).toMatchObject({ status: 'running', ownerId: 'B', leaseUntil: at(60) });
        // 'no owner' does not match an owned conversation; the owner alone (no status) is enough
        expect(await store.conversations.update(c.id, { title: 'x' }, { ownerId: null })).toBe(false);
        expect(await store.conversations.update(c.id, { leaseUntil: at(120) }, { ownerId: 'B' })).toBe(true);
        expect((await store.conversations.get(c.id))?.leaseUntil).toBe(at(120));
    });

    it('decides an approval once: true, then false', async () => {
        const { store } = await make(kind);
        const c = conversation();
        await store.conversations.create(c);
        const ap = approval(c.id, { preview: [{ type: 'text', text: 'p' }] });
        await store.approvals.create(ap);
        expect(await store.approvals.get(ap.id)).toMatchObject({ status: 'pending', args: { path: '/a' }, preview: [{ type: 'text', text: 'p' }] });
        expect((await store.approvals.list(c.id)).map((a) => [a.id, a.status])).toEqual([[ap.id, 'pending']]);
        expect((await store.approvals.pending(c.id)).map((a) => a.id)).toEqual([ap.id]);
        expect(await store.approvals.decide(ap.id, { status: 'approved', scope: 'once', decidedBy: 'u2', decidedAt: at(5) })).toBe(true);
        expect(await store.approvals.decide(ap.id, { status: 'denied', decidedBy: 'u3', decidedAt: at(6) })).toBe(false);
        expect(await store.approvals.get(ap.id)).toMatchObject({ status: 'approved', scope: 'once', decidedBy: 'u2', decidedAt: at(5) });
        expect(await store.approvals.pending(c.id)).toEqual([]);
        const reclassed = approval(c.id, { callId: 'c9' });
        await store.approvals.create(reclassed);
        await store.approvals.decide(reclassed.id, { status: 'approved', decidedBy: 'u2', decidedAt: at(7), class: 'destructive', args: { path: '/b' }, argsHash: 'h2' });
        expect(await store.approvals.get(reclassed.id)).toMatchObject({ class: 'destructive', args: { path: '/b' }, argsHash: 'h2' });
        const other = approval(c.id, { callId: 'c2' });
        await store.approvals.create(other);
        expect(await store.approvals.expire(c.id)).toBe(1);
        expect((await store.approvals.get(other.id))?.status).toBe('expired');
        expect((await store.approvals.list(c.id)).map((a) => a.status).sort()).toEqual(['approved', 'approved', 'expired']);
        // An approved decision whose call never ran expires; one of another call, or a pending one, does not
        expect(await store.approvals.expireApproved(c.id, [])).toBe(0);
        expect(await store.approvals.expireApproved(c.id, ['c9', 'nope'])).toBe(1);
        expect((await store.approvals.get(reclassed.id))?.status).toBe('expired');
        expect((await store.approvals.get(ap.id))?.status).toBe('approved');
    });

    it('deleteForUser removes conversations, messages, approvals and events and keeps usage rows', async () => {
        const { store } = await make(kind);
        const mine = conversation({ userId: 'gone' });
        const other = conversation({ userId: 'stays' });
        for (const c of [mine, other]) {
            await store.conversations.create(c);
            await store.messages.append(message(c.id));
            await store.approvals.create(approval(c.id));
            await store.events.append(c.id, 'text', {});
            await store.usage.add({ userId: c.userId, conversationId: c.id, purpose: 'assistant', providerType: 'test', model: 'm', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, at: at(2) });
        }
        expect(await store.conversations.deleteForUser('gone')).toBe(1);
        expect(await store.conversations.get(mine.id)).toBeUndefined();
        expect(await store.messages.all(mine.id)).toEqual([]);
        expect(await store.approvals.pending(mine.id)).toEqual([]);
        expect(await store.events.after(mine.id, 0, 10)).toEqual([]);
        expect((await store.usage.sumBillable('gone', at(0), at(100)))).toBe(15);
        // the other person's data is untouched
        expect(await store.conversations.get(other.id)).toBeDefined();
        expect(await store.messages.all(other.id)).toHaveLength(1);
        expect(await store.events.after(other.id, 0, 10)).toHaveLength(1);
    });

    it('sums billable tokens as input + output + cacheWrite + ceil(cacheRead / 10), per user or for everyone, in a time range', async () => {
        const { store } = await make(kind);
        const row = (userId: string, secs: number, input: number, output: number, cacheRead: number, cacheWrite: number) =>
            store.usage.add({ userId, purpose: 'assistant', providerType: 'test', model: 'm', input, output, cacheRead, cacheWrite, at: at(secs) });
        await row('u1', 0, 100, 50, 25, 10); // 100 + 50 + 10 + 3 = 163
        await row('u1', 10, 1, 1, 1, 0); // 1 + 1 + 0 + 1 = 3
        await row('u2', 20, 7, 3, 0, 0); // 10
        expect(await store.usage.sumBillable('u1', at(0), at(100))).toBe(166);
        expect(await store.usage.sumBillable(undefined, at(0), at(100))).toBe(176);
        // from is inclusive, to is exclusive
        expect(await store.usage.sumBillable('u1', at(1), at(100))).toBe(3);
        expect(await store.usage.sumBillable('u1', at(0), at(10))).toBe(163);
        expect(await store.usage.sumBillable('nobody', at(0), at(100))).toBe(0);
        const days = await store.usage.byDay('u1', at(0), at(100));
        expect(days).toEqual([{ day: '2026-12-30', input: 101, output: 51, cacheRead: 26, cacheWrite: 10, billable: 166, cost: null }]);
        await store.usage.add({ userId: 'u1', purpose: 'title', providerType: 'test', model: 'other', input: 2, output: 2, cacheRead: 0, cacheWrite: 0, at: at(30) });
        const perModel = await store.usage.byDayModel('u1', at(0), at(100));
        expect(perModel).toEqual([
            { day: '2026-12-30', model: 'm', input: 101, output: 51, cacheRead: 26, cacheWrite: 10, billable: 166, cost: null },
            { day: '2026-12-30', model: 'other', input: 2, output: 2, cacheRead: 0, cacheWrite: 0, billable: 4, cost: null },
        ]);
        expect((await store.usage.byDayModel(undefined, at(0), at(100))).map((r) => [r.model, r.billable])).toEqual([['m', 176], ['other', 4]]);
        const users = await store.usage.byUser(at(0), at(100), paging(1, 1));
        expect(users.total).toBe(2);
        expect(users.items).toEqual([{ userId: 'u1', input: 103, output: 53, cacheRead: 26, cacheWrite: 10, billable: 170, cost: null }]);
        expect((await store.usage.byUser(at(0), at(100), paging(2, 1))).items.map((u) => u.userId)).toEqual(['u2']);
    });

    it('pages conversations of one person newest first with a title search, and messages by index', async () => {
        const { store } = await make(kind);
        for (let i = 0; i < 5; i++) await store.conversations.create(conversation({ id: `c${i}`, title: i % 2 ? `Odd ${i}` : `Even ${i}`, updatedAt: at(i) }));
        await store.conversations.create(conversation({ id: 'x', userId: 'u2' }));
        const first = await store.conversations.list('u1', paging(1, 2));
        expect(first.total).toBe(5);
        expect(first.items.map((c) => c.id)).toEqual(['c4', 'c3']);
        expect((await store.conversations.list('u1', paging(3, 2))).items.map((c) => c.id)).toEqual(['c0']);
        expect((await store.conversations.list('u1', paging(), 'odd'))).toMatchObject({ total: 2 });
        const m = [];
        for (let i = 0; i < 3; i++) m.push(await store.messages.append(message('c0', { createdAt: at(i), parts: [{ kind: 'text', text: `m${i}` }] })));
        expect(m.map((x) => x.index)).toEqual([0, 1, 2]);
        const page = await store.messages.list('c0', paging(2, 2));
        expect(page.total).toBe(3);
        expect(page.items.map((x) => x.index)).toEqual([2]);
        const tool = await store.messages.append(message('c0', { role: 'tool', parts: [], result: { callId: 'k', text: 'out', isError: false, truncated: true, structured: { a: 1 } }, providerData: { type: 'test', data: [1] }, context: { page: 'x' } }));
        expect((await store.messages.all('c0')).at(-1)).toEqual(tool);
        expect(tool).toMatchObject({ index: 3, result: { callId: 'k', truncated: true }, providerData: { type: 'test', data: [1] }, context: { page: 'x' } });
    });

    it('finds the conversations to take over (running or restarting with a lease that ran out) and deletes the old ones', async () => {
        const { store } = await make(kind);
        await store.conversations.create(conversation({ id: 'dead', status: 'running', ownerId: 'o', leaseUntil: at(10) }));
        await store.conversations.create(conversation({ id: 'alive', status: 'running', ownerId: 'o', leaseUntil: at(100) }));
        await store.conversations.create(conversation({ id: 'restart', status: 'restarting', leaseUntil: at(5) }));
        await store.conversations.create(conversation({ id: 'idle', status: 'idle', leaseUntil: at(5) }));
        expect((await store.conversations.takeOverCandidates(at(50))).map((c) => c.id).sort()).toEqual(['dead', 'restart']);
        await store.conversations.update('idle', { updatedAt: at(-1000) });
        await store.conversations.update('dead', { updatedAt: at(-1000) });
        await store.messages.append(message('idle'));
        // a running conversation is never retention's
        expect(await store.conversations.deleteOlderThan(at(0))).toBe(1);
        expect(await store.conversations.get('idle')).toBeUndefined();
        expect(await store.messages.all('idle')).toEqual([]);
        expect(await store.conversations.get('dead')).toBeDefined();
        expect(await store.conversations.delete('alive')).toBe(true);
        expect(await store.conversations.delete('alive')).toBe(false);
    });
});

describe('AI store tables', () => {
    it('are named QdAiConversations, QdAiMessages, QdAiApprovals, QdAiEvents and QdAiUsage', async () => {
        expect(AI_TABLES.map((b) => qdTableName(`Ai${b}`))).toEqual(['QdAiConversations', 'QdAiMessages', 'QdAiApprovals', 'QdAiEvents', 'QdAiUsage']);
        const { db } = await make('sql');
        const names = (db!.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
        for (const n of ['QdAiConversations', 'QdAiMessages', 'QdAiApprovals', 'QdAiEvents', 'QdAiUsage']) expect(names).toContain(n);
    });
});
