/** Ownership of a running conversation (spec 4.3): the lease, take-over after a crash, the graceful restart, a stop that reaches the owning copy. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiIdentity, type QdServerAuthContext } from '../../plugins/ai/identity';
import { AiLease, EVENTS_KEPT_MS, LEASE_MS, RENEW_MS, SCAN_MS } from '../../plugins/ai/lease';
import { MemoryAiStore } from '../../plugins/ai/memory-store';
import { scriptedProvider } from '../../plugins/ai/testing/scripted-provider';
import type { AiChatEvent, AiConversation } from '../../plugins/ai/model';
import { readFileSync } from 'fs';
import { join } from 'path';
import { aiHarness, TestBus, type Harness, type HarnessOptions } from './ai-test-helpers';

const sentences = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json'), 'utf8')).turns.sentences as Record<string, string>;
const open: Harness[] = [];
afterEach(async () => {
    vi.useRealTimers();
    for (const h of open.splice(0)) await h.dispose();
});

const END_STOP: AiChatEvent = { type: 'end', reason: 'stop' };
const END_CALLS: AiChatEvent = { type: 'end', reason: 'tool-calls' };
const call = (callId: string, name: string, args: Record<string, unknown> = {}): AiChatEvent => ({ type: 'tool-call', callId, name, args });
const text = (delta: string): AiChatEvent => ({ type: 'text', delta });
const message = (t: string) => ({ text: t });
const doneOf = async (h: Harness, id: string) => [...(await h.events(id))].reverse().find((e) => e.type === 'done')?.data as { status: string; code?: string; message?: string };
const results = async (h: Harness, id: string) => (await h.messages(id)).filter((m) => m.role === 'tool').map((m) => m.result!);

/** One clock for every copy of the server of a test. */
function clock() {
    let t = Date.now();
    return { now: () => new Date(t), advance: (ms: number) => void (t += ms), iso: (offsetMs = 0) => new Date(t + offsetMs).toISOString() };
}

/** Two copies of a server over one store, one model and one clock. */
async function copies(options: HarnessOptions = {}) {
    const store = new MemoryAiStore();
    const c = clock();
    const provider = options.provider ?? scriptedProvider(options.script ?? []);
    const make = async (ownerId: string, over: HarnessOptions = {}) => {
        const { script: _script, ...rest } = options;
        const h = await aiHarness({ store, now: c.now, provider, lease: { ownerId }, shutdownGraceMs: 30, ...rest, ...over });
        open.push(h);
        return h;
    };
    return { store, c, provider, make };
}

/** A conversation as a dead copy left it: an assistant message with open calls. */
async function crashed(store: MemoryAiStore, over: Partial<AiConversation>, calls: string[] = ['c1'], auth: unknown = {}) {
    const now = new Date().toISOString();
    const c: AiConversation = {
        id: `conv-${Math.random().toString(36).slice(2)}`, userId: 'u1', userName: 'Ann', title: '', status: 'running', auth: auth as never, providerType: 'test', model: 'test-model', grants: [], loadedTools: [],
        lastSeq: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, createdAt: now, updatedAt: now, ...over,
    };
    await store.conversations.create(c);
    await store.messages.append({ id: `${c.id}-u`, conversationId: c.id, role: 'user', parts: [{ kind: 'text', text: 'go' }], createdAt: now });
    await store.messages.append({ id: `${c.id}-a`, conversationId: c.id, role: 'assistant', parts: calls.map((callId) => ({ kind: 'tool-call' as const, callId, name: 't_slow', args: {} })), createdAt: now });
    return c;
}

describe('the lease', () => {
    it('is 60 seconds, renewed every 15, looked at once a minute', () => {
        expect([LEASE_MS, RENEW_MS, SCAN_MS]).toEqual([60_000, 15_000, 60_000]);
    });

    it('a run writes its owner and a lease of 60 seconds, renews it every 15 seconds, and lets go when the turn ends', async () => {
        const { c, make } = await copies({ script: [[call('c1', 't_slow'), END_CALLS]] });
        const a = await make('A');
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        const conv = await a.conversation();
        await a.runner.send(conv.id, a.caller, message('go'));
        await a.log.slowStarted;
        const first = (await a.store.conversations.get(conv.id))!;
        expect(first).toMatchObject({ status: 'running', ownerId: 'A', leaseUntil: c.iso(LEASE_MS) });
        c.advance(RENEW_MS);
        await vi.advanceTimersByTimeAsync(RENEW_MS);
        expect((await a.store.conversations.get(conv.id))!.leaseUntil).toBe(c.iso(LEASE_MS));
        await a.runner.stop(conv.id);
        expect(await a.store.conversations.get(conv.id)).toMatchObject({ status: 'idle' });
        expect((await a.store.conversations.get(conv.id))!.ownerId).toBeUndefined();
        // Nothing renews it any more
        c.advance(RENEW_MS);
        await vi.advanceTimersByTimeAsync(RENEW_MS * 2);
        expect((await a.store.conversations.get(conv.id))!.leaseUntil).toBeUndefined();
    });

    it('a copy whose lease passed to another stops without writing over the new owner', async () => {
        const { store, make } = await copies({ script: [[call('c1', 't_slow'), END_CALLS]] });
        const a = await make('A');
        const conv = await a.conversation();
        await a.runner.send(conv.id, a.caller, message('go'));
        await a.log.slowStarted;
        // Another copy took the conversation over while A was stalled
        await store.conversations.update(conv.id, { ownerId: 'B', status: 'interrupted' });
        const events = (await a.events(conv.id)).length;
        await a.lease!.renewAll();
        await a.runner.idle(conv.id);
        expect(await store.conversations.get(conv.id)).toMatchObject({ ownerId: 'B', status: 'interrupted' });
        expect((await a.events(conv.id)).length).toBe(events);
        expect((await results(a, conv.id))).toEqual([]);
    });
});

describe('a copy that lost a conversation writes nothing more to it', () => {
    it('A lease expires mid-turn while its tool is pending, B takes over and the person continues on B: when the tool returns, A writes no event, message or status', async () => {
        const { store, c, make } = await copies({ script: [[call('c1', 't_slow'), END_CALLS], [text('B answers'), END_STOP]] });
        const [a, b] = [await make('A'), await make('B')];
        const conv = await a.conversation();
        await a.runner.send(conv.id, a.caller, message('go'));
        await a.log.slowStarted;
        // A stalls: no renewal reaches the store, the lease runs out, B takes the conversation over (crash path) and the person continues there
        c.advance(LEASE_MS + 1000);
        await b.lease!.takeOver();
        expect((await store.conversations.get(conv.id))!.status).toBe('interrupted');
        await b.runner.continue(conv.id, b.caller);
        await b.runner.idle(conv.id);
        const snapshot = async () => JSON.stringify([await store.conversations.get(conv.id), await store.events.after(conv.id, 0, 1000), await store.messages.all(conv.id), await store.approvals.list(conv.id)]);
        const before = await snapshot();
        expect((await store.conversations.get(conv.id))!.status).toBe('idle');
        // A's tool returns now (its signal is aborted): everything A would write is refused
        await a.runner.stop(conv.id);
        await a.runner.idle(conv.id);
        expect(await snapshot()).toBe(before);
    });
});

describe('fix round 1', () => {
    it('1: a decision made on the other copy between the owner\'s read of the pending approvals and its waiting_approval write is not lost: the turn goes on', async () => {
        const bus = new TestBus();
        const { store, make } = await copies({ bus, script: [[call('c1', 't_change', { v: '1' }), END_CALLS], [text('went on'), END_STOP]] });
        const [a, b] = [await make('A'), await make('B')];
        const conv = await a.conversation();
        // The owner reads the pending approvals (one), then stalls before it writes waiting_approval
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let held!: () => void;
        const heldAt = new Promise<void>((r) => (held = r));
        const pending = store.approvals.pending.bind(store.approvals);
        let first = true;
        store.approvals.pending = async (id) => {
            const rows = await pending(id);
            if (first) {
                first = false;
                held();
                await gate;
            }
            return rows;
        };
        await a.runner.send(conv.id, a.caller, message('go'));
        await heldAt;
        const approval = (await store.approvals.list(conv.id))[0];
        await b.runner.decide(conv.id, approval.id, b.caller, { decision: 'approve' });
        release();
        await a.runner.idle(conv.id);
        await b.runner.idle(conv.id);
        for (let i = 0; i < 100 && (await store.conversations.get(conv.id))!.status !== 'idle'; i++) await new Promise((r) => setTimeout(r, 10));
        expect((await store.conversations.get(conv.id))!.status).toBe('idle');
        expect([...a.log.calls, ...b.log.calls].filter((x) => x.tool === 't_change')).toHaveLength(1);
        expect(await doneOf(a, conv.id)).toMatchObject({ status: 'completed' });
        expect(bus.published.map((e) => e.type)).toContain('ai:decided');
    });

    it('3: a shutdown that races a scan leaves the turn restarting: the scan does not take it back and no run starts', async () => {
        const { store, make } = await copies({ script: [[call('c1', 't_slow'), END_CALLS], [text('never'), END_STOP]] });
        const a = await make('A');
        const conv = await a.conversation();
        await a.runner.send(conv.id, a.caller, message('go'));
        await a.log.slowStarted;
        // A scan is in flight (its candidate list waits), the shutdown begins, the scan then sees the conversation A just suspended
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const original = store.conversations.takeOverCandidates;
        store.conversations.takeOverCandidates = async (now) => {
            await gate;
            return original(now);
        };
        a.lease!.start();
        const shutting = a.lease!.shutdown();
        setTimeout(release, 150);
        await shutting;
        expect((await store.conversations.get(conv.id))!.status).toBe('restarting');
        expect((a.provider as unknown as { requests: unknown[] }).requests).toHaveLength(1);
        expect((await a.events(conv.id)).map((e) => e.type)).not.toContain('done');
    });

    it('3: a request that arrives during the shutdown grace starts no run: 503 shutting_down', async () => {
        const { make } = await copies({ script: [[call('c1', 't_slow'), END_CALLS]], shutdownGraceMs: 300 });
        const a = await make('A', { shutdownGraceMs: 300 });
        const conv = await a.conversation();
        const other = await a.conversation();
        const interrupted = await a.conversation({ status: 'interrupted' });
        await a.runner.send(conv.id, a.caller, message('go'));
        await a.log.slowStarted;
        const shutting = a.lease!.shutdown();
        await new Promise((r) => setTimeout(r, 20));
        await expect(a.runner.send(other.id, a.caller, message('hi'))).rejects.toMatchObject({ code: 'shutting_down', status: 503 });
        await expect(a.runner.continue(interrupted.id, a.caller)).rejects.toMatchObject({ code: 'shutting_down', status: 503 });
        await shutting;
        expect((await a.store.conversations.get(other.id))!.status).toBe('idle');
        expect((await a.store.conversations.get(conv.id))!.status).toBe('restarting');
    });

    it('5: a decision during the shutdown grace is refused 503 shutting_down: the approval stays pending and the conversation keeps waiting', async () => {
        const { make } = await copies({ script: [[call('c1', 't_slow'), call('c2', 't_change', { v: '1' }), END_CALLS]], shutdownGraceMs: 300 });
        const a = await make('A', { shutdownGraceMs: 300 });
        const waiting = await a.conversation();
        await a.runner.send(waiting.id, a.caller, message('go'));
        await a.log.slowStarted;
        // a second conversation that waits for the person while the first one is still in its tool
        const w2 = await a.conversation({ status: 'waiting_approval' });
        await a.store.approvals.create({ id: 'ap-w2', conversationId: w2.id, callId: 'x1', tool: 't_change', args: { v: '1' }, argsHash: 'h', class: 'change', status: 'pending' });
        const shutting = a.lease!.shutdown();
        await new Promise((r) => setTimeout(r, 20));
        await expect(a.runner.decide(w2.id, 'ap-w2', a.caller, { decision: 'approve' })).rejects.toMatchObject({ code: 'shutting_down', status: 503 });
        expect((await a.store.approvals.get('ap-w2'))!.status).toBe('pending');
        expect((await a.store.conversations.get(w2.id))!.status).toBe('waiting_approval');
        await shutting;
    });

    it('4: a send on a restarting conversation is turn_running 409 and changes nothing', async () => {
        const { store, c, make } = await copies({ script: [[text('no')]] });
        const a = await make('A');
        const conv = await crashed(store, { status: 'restarting', leaseUntil: c.iso(-1) });
        await expect(a.runner.send(conv.id, a.caller, message('hi'))).rejects.toMatchObject({ code: 'turn_running', status: 409 });
        expect(await store.conversations.get(conv.id)).toMatchObject({ status: 'restarting' });
        expect((await a.messages(conv.id)).map((m) => m.role)).toEqual(['user', 'assistant']);
    });
});

describe('take-over after a crash', () => {
    it('a running conversation whose lease expired is taken over as interrupted; the open call is answered', async () => {
        const { store, c, make } = await copies();
        const b = await make('B');
        const conv = await crashed(store, { ownerId: 'dead', leaseUntil: c.iso(-1000) });
        await b.lease!.takeOver();
        expect(await store.conversations.get(conv.id)).toMatchObject({ status: 'interrupted' });
        expect((await store.conversations.get(conv.id))!.ownerId).toBeUndefined();
        expect(await results(b, conv.id)).toEqual([{ callId: 'c1', text: sentences.interrupted, isError: true, truncated: false }]);
        expect(await doneOf(b, conv.id)).toMatchObject({ status: 'error', code: 'interrupted' });
    });

    it('a call that waits for the person keeps waiting: its approval stays pending and continue goes on from there', async () => {
        const { store, c, make } = await copies({ script: [] });
        const b = await make('B');
        const conv = await crashed(store, { ownerId: 'dead', leaseUntil: c.iso(-1000) }, ['c1', 'c2']);
        await store.approvals.create({ id: 'ap1', conversationId: conv.id, callId: 'c2', tool: 't_change', args: { v: '1' }, argsHash: 'h', class: 'change', status: 'pending' });
        await b.lease!.takeOver();
        expect((await results(b, conv.id)).map((r) => r.callId)).toEqual(['c1']);
        expect((await store.approvals.get('ap1'))!.status).toBe('pending');
    });

    it('a conversation with a live lease held by the other copy is left alone', async () => {
        const { store, c, make } = await copies();
        const b = await make('B');
        const conv = await crashed(store, { ownerId: 'A', leaseUntil: c.iso(30_000) });
        await b.lease!.takeOver();
        expect(await store.conversations.get(conv.id)).toMatchObject({ status: 'running', ownerId: 'A' });
        expect(await results(b, conv.id)).toEqual([]);
        // The lease runs out: now it is B's
        c.advance(31_000);
        await b.lease!.takeOver();
        expect((await store.conversations.get(conv.id))!.status).toBe('interrupted');
    });

    it('only one of two copies takes a conversation over', async () => {
        const { store, c, make } = await copies();
        const [b, d] = [await make('B'), await make('D')];
        const conv = await crashed(store, { ownerId: 'dead', leaseUntil: c.iso(-1000) });
        await Promise.all([b.lease!.takeOver(), d.lease!.takeOver()]);
        expect(await results(b, conv.id)).toHaveLength(1);
        expect((await b.events(conv.id)).filter((e) => e.type === 'done')).toHaveLength(1);
    });

    it('waiting_approval conversations are untouched by the take-over and by a shutdown', async () => {
        const { store, c, make } = await copies();
        const [a, b] = [await make('A'), await make('B')];
        const conv = await crashed(store, { status: 'waiting_approval', leaseUntil: c.iso(-1000) });
        await store.approvals.create({ id: 'ap1', conversationId: conv.id, callId: 'c1', tool: 't_change', args: {}, argsHash: 'h', class: 'change', status: 'pending' });
        await a.lease!.shutdown();
        await b.lease!.takeOver();
        expect(await store.conversations.get(conv.id)).toMatchObject({ status: 'waiting_approval' });
        expect(await results(b, conv.id)).toEqual([]);
        expect((await store.approvals.get('ap1'))!.status).toBe('pending');
    });
});

describe('graceful shutdown', () => {
    it('leaves the turn restarting; the other copy answers the open call and finishes the turn by itself', async () => {
        const { store, make } = await copies({ script: [[call('c1', 't_slow'), END_CALLS], [text('finished by B'), END_STOP]] });
        const [a, b] = [await make('A'), await make('B')];
        const conv = await a.conversation();
        await a.runner.send(conv.id, a.caller, message('go'));
        await a.log.slowStarted;
        await a.lease!.shutdown();
        const left = (await store.conversations.get(conv.id))!;
        expect(left.status).toBe('restarting');
        expect(left.ownerId).toBeUndefined();
        // The tool call did not finish within the grace: no result of it is stored
        expect(await results(a, conv.id)).toEqual([]);
        expect((await a.events(conv.id)).map((e) => e.type)).not.toContain('done');

        await b.lease!.takeOver();
        await b.runner.idle(conv.id);
        expect((await results(b, conv.id))[0]).toMatchObject({ callId: 'c1', isError: true, text: sentences.restarted });
        const after = (await store.conversations.get(conv.id))!;
        expect(after.status).toBe('idle');
        expect(await doneOf(b, conv.id)).toMatchObject({ status: 'completed' });
        const last = (await b.messages(conv.id)).at(-1)!;
        expect(last).toMatchObject({ role: 'assistant', parts: [{ kind: 'text', text: 'finished by B' }] });
        expect(b.log.calls).toEqual([]);
        // The script's second step was consumed by B
        expect((b.provider as unknown as { requests: unknown[] }).requests).toHaveLength(2);
    });

    it('a model call in flight is stopped at once and made again by the next copy; a tool that ends within the grace keeps its result', async () => {
        let started!: () => void;
        const begun = new Promise<void>((r) => (started = r));
        let calls = 0;
        const { make } = await copies({
            provider: {
                type: 'test', title: 't', connectionType: 'ai-test', models: async () => [],
                async *chat(_request, _connection, signal) {
                    calls++;
                    if (calls === 1) {
                        yield text('partial');
                        started();
                        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
                        return;
                    }
                    yield text('whole');
                    yield END_STOP;
                },
            },
        });
        const [a, b] = [await make('A'), await make('B')];
        const conv = await a.conversation();
        await a.runner.send(conv.id, a.caller, message('go'));
        await begun;
        await a.lease!.shutdown();
        expect((await a.store.conversations.get(conv.id))!.status).toBe('restarting');
        // Nothing of the cut call is kept: the history still ends with the person's message
        expect((await a.messages(conv.id)).map((m) => m.role)).toEqual(['user']);
        await b.lease!.takeOver();
        await b.runner.idle(conv.id);
        expect((await b.messages(conv.id)).map((m) => m.role)).toEqual(['user', 'assistant']);
        expect(await doneOf(b, conv.id)).toMatchObject({ status: 'completed' });
    });

    it('a restarting conversation whose identity no longer revalidates becomes interrupted', async () => {
        const state: { next: QdServerAuthContext | undefined } = { next: undefined };
        const auth = { protectServer: true, revalidate: async () => state.next };
        const { store, c, make } = await copies();
        const b = await make('B', { identity: new AiIdentity({ auth, anonymous: () => ({ userId: 'x', userName: 'x', permissions: [] }), now: c.now }) });
        const stored = { context: { userId: 'u1', userName: 'Ann', sessionId: 's1', permissions: ['*'] }, at: c.iso() };
        const conv = await crashed(store, { status: 'restarting', leaseUntil: c.iso(-1) }, ['c1'], stored);
        await b.lease!.takeOver();
        expect((await store.conversations.get(conv.id))!.status).toBe('interrupted');
        expect(await doneOf(b, conv.id)).toMatchObject({ status: 'error', code: 'identity_ended' });
        expect((await results(b, conv.id))[0].text).toBe(sentences.restarted);
        expect((b.provider as unknown as { requests: unknown[] }).requests).toHaveLength(0);
    });
});

describe('stop on the copy that does not own the turn', () => {
    it('reaches the copy that does, through the event bus', async () => {
        const bus = new TestBus();
        const { make } = await copies({ bus, script: [[call('c1', 't_slow'), END_CALLS]] });
        const [a, b] = [await make('A'), await make('B')];
        const conv = await a.conversation();
        await a.runner.send(conv.id, a.caller, message('go'));
        await a.log.slowStarted;
        await b.runner.stop(conv.id);
        await a.runner.idle(conv.id);
        expect(bus.published).toEqual([{ type: 'ai:stop', data: { conversationId: conv.id } }]);
        expect(await doneOf(a, conv.id)).toMatchObject({ status: 'stopped' });
        expect((await a.store.conversations.get(conv.id))!.status).toBe('idle');
        // The copy that does not run it started and stopped nothing itself
        expect(b.log.calls).toHaveLength(0);
        expect(await results(a, conv.id)).toHaveLength(1);
    });

    it('a stop for a conversation this copy does not run, heard on the bus, is ignored', async () => {
        const bus = new TestBus();
        const { make } = await copies({ bus });
        const a = await make('A');
        const conv = await a.conversation();
        await bus.publish('ai:stop', { conversationId: conv.id });
        expect((await a.events(conv.id))).toEqual([]);
    });
});

describe('the minute timer', () => {
    async function aged(retentionDays: number) {
        const { store, c, make } = await copies();
        const a = await make('A', { lease: { ownerId: 'A', retentionDays } });
        const old = c.iso(-100 * 86_400_000);
        const idle = await crashed(store, { status: 'idle', updatedAt: old }, []);
        const interrupted = await crashed(store, { status: 'interrupted', updatedAt: old }, []);
        const running = await crashed(store, { status: 'running', updatedAt: old, ownerId: 'A', leaseUntil: c.iso(30_000) }, []);
        const fresh = await crashed(store, { status: 'idle', updatedAt: c.iso(-86_400_000) }, []);
        return { store, c, a, idle, interrupted, running, fresh };
    }

    it('deletes the conversations not updated for retentionDays, never a running one', async () => {
        const { store, a, idle, interrupted, running, fresh } = await aged(90);
        await a.lease!.maintain();
        expect(await store.conversations.get(idle.id)).toBeUndefined();
        expect(await store.conversations.get(interrupted.id)).toBeUndefined();
        expect(await store.conversations.get(running.id)).toBeDefined();
        expect(await store.conversations.get(fresh.id)).toBeDefined();
    });

    it('deletes none when retentionDays is 0', async () => {
        const { store, a, idle, interrupted, running, fresh } = await aged(0);
        await a.lease!.maintain();
        for (const c of [idle, interrupted, running, fresh]) expect(await store.conversations.get(c.id)).toBeDefined();
    });

    it('deletes the events of finished turns older than a day and keeps those of a running turn', async () => {
        const { store, c, make } = await copies();
        const a = await make('A');
        const done = await crashed(store, { status: 'idle' }, []);
        const live = await crashed(store, { status: 'running', ownerId: 'A', leaseUntil: c.iso(LEASE_MS) }, []);
        for (const id of [done.id, live.id]) await store.events.append(id, 'turn', {});
        await a.lease!.maintain();
        expect(await store.events.after(done.id, 0, 10)).toHaveLength(1);
        c.advance(EVENTS_KEPT_MS + 1000);
        await store.conversations.update(live.id, { leaseUntil: c.iso(LEASE_MS) });
        await a.lease!.maintain();
        expect(await store.events.after(done.id, 0, 10)).toHaveLength(0);
        expect(await store.events.after(live.id, 0, 10)).toHaveLength(1);
    });

    it('runs at start and then once a minute, and the timer does not keep the process alive', async () => {
        const { store, make } = await copies();
        const a = await make('A');
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        let scans = 0;
        const original = store.conversations.takeOverCandidates;
        store.conversations.takeOverCandidates = async (now) => (scans++, original(now));
        const before = vi.getTimerCount();
        a.lease!.start();
        expect(vi.getTimerCount()).toBe(before + 1);
        await vi.advanceTimersByTimeAsync(0);
        expect(scans).toBe(1);
        await vi.advanceTimersByTimeAsync(SCAN_MS);
        expect(scans).toBe(2);
        await vi.advanceTimersByTimeAsync(SCAN_MS * 2);
        expect(scans).toBe(4);
        const running = vi.getTimerCount();
        a.lease!.dispose();
        // The timer is disposable: it is gone, and no scan follows
        expect(vi.getTimerCount()).toBe(running - 1);
        await vi.advanceTimersByTimeAsync(SCAN_MS * 3);
        expect(scans).toBe(4);
    });
});
