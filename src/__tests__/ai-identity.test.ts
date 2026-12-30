/** Who a turn runs as (spec 4.3): the stored identity, asked again before every model call and tool call. */
import { afterEach, describe, expect, it } from 'vitest';
import type { QdCaller } from '@qodalis/server-abstractions';
import { AiIdentity, UNREVALIDATED_MS, type IQdServerAuth, type QdServerAuthContext } from '../../plugins/ai/identity';
import type { AiToolService } from '../../plugins/ai/turn';
import type { AiChatEvent } from '../../plugins/ai/model';
import type { QdTools } from '../tools/qd-tools';
import { readFileSync } from 'fs';
import { join } from 'path';
import { aiHarness, type Harness, type HarnessOptions } from './ai-test-helpers';

const sentences = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json'), 'utf8')).turns.sentences as Record<string, string>;
const open: Harness[] = [];
afterEach(async () => {
    for (const h of open.splice(0)) await h.dispose();
});
async function harness(options: HarnessOptions = {}): Promise<Harness> {
    const h = await aiHarness(options);
    open.push(h);
    return h;
}

const END_STOP: AiChatEvent = { type: 'end', reason: 'stop' };
const END_CALLS: AiChatEvent = { type: 'end', reason: 'tool-calls' };
const call = (callId: string, name: string, args: Record<string, unknown> = {}): AiChatEvent => ({ type: 'tool-call', callId, name, args });
const text = (delta: string): AiChatEvent => ({ type: 'text', delta });
const message = (t: string) => ({ text: t });
const doneOf = async (h: Harness, id: string) => [...(await h.events(id))].reverse().find((e) => e.type === 'done')?.data as { status: string; code?: string; message?: string };
const toolResults = async (h: Harness, id: string) => (await h.messages(id)).filter((m) => m.role === 'tool').map((m) => m.result!);

const session = (over: Partial<QdServerAuthContext> = {}): QdServerAuthContext => ({ userId: 'u1', userName: 'Ann', sessionId: 's1', permissions: ['*'], ...over });
const ANON: QdServerAuthContext = { userId: 'anonymous', userName: 'Anonymous administrator', permissions: ['*'] };

/** A stand-in for the users plugin: `state.next` is what revalidation gives now. */
function fakeAuth(state: { next: QdServerAuthContext | undefined; asked?: number }): IQdServerAuth {
    return {
        protectServer: true,
        revalidate: async () => {
            state.asked = (state.asked ?? 0) + 1;
            return state.next;
        },
    };
}

/** The real tool service as a person with these permissions sees it: a tool is theirs when its name is among the permissions. `after` runs after each call. */
function limited(real: QdTools, hooks: { after?: (tool: string) => void; validate?: (tool: string) => string | undefined } = {}): AiToolService {
    const mine = (caller: QdCaller, name: string) => caller.permissions.includes('*') || caller.permissions.includes(name);
    return {
        list: async (caller) => (await real.list(caller)).filter((t) => mine(caller, t.name)),
        classify: (caller, name, args) => real.classify(caller, name, args),
        validate: async (caller, name, args) => hooks.validate?.(name) ?? real.validate(caller, name, args),
        preview: (caller, name, args, signal) => real.preview(caller, name, args, signal),
        call: async (caller, name, args, options) => {
            const result = await real.call(caller, name, args, options);
            hooks.after?.(name);
            return result;
        },
    };
}

describe('AiIdentity', () => {
    const t0 = new Date('2026-12-30T10:00:00Z');
    const at = (minutes: number) => () => new Date(t0.getTime() + minutes * 60_000);

    it('stores the context as the request had it (permissions, groups, server access, token) and the time', () => {
        const identity = new AiIdentity({ anonymous: () => ANON, now: at(0) });
        const context = session({ groups: ['ops'], serverAccess: true, tokenId: 't1', permissions: ['a:b', 'c:*'] });
        const stored = identity.capture(context);
        expect(stored).toEqual({ context, at: t0.toISOString() });
        // A copy: what the request later does to its context does not change the stored one
        context.permissions.push('x:y');
        expect(stored.context.permissions).toEqual(['a:b', 'c:*']);
    });

    it('an auth without revalidate: the stored context works at 14 minutes and ends at 16', async () => {
        const auth: IQdServerAuth = { protectServer: true };
        const stored = new AiIdentity({ auth, anonymous: () => ANON, now: at(0) }).capture(session());
        expect(UNREVALIDATED_MS).toBe(15 * 60_000);
        expect((await new AiIdentity({ auth, anonymous: () => ANON, now: at(14) }).current(stored))?.userId).toBe('u1');
        expect(await new AiIdentity({ auth, anonymous: () => ANON, now: at(16) }).current(stored)).toBeUndefined();
    });

    it('a host adapter identity (no session, no token) is not revalidated and follows the same 15 minutes', async () => {
        const state = { next: session(), asked: 0 };
        const auth = fakeAuth(state);
        const adapter = session({ sessionId: undefined });
        const stored = new AiIdentity({ auth, anonymous: () => ANON, now: at(0) }).capture(adapter);
        expect(await new AiIdentity({ auth, anonymous: () => ANON, now: at(14) }).current(stored)).toBeDefined();
        expect(await new AiIdentity({ auth, anonymous: () => ANON, now: at(16) }).current(stored)).toBeUndefined();
        expect(state.asked).toBe(0);
    });

    it('with revalidate, the answer is the person now: fresh permissions, or nothing', async () => {
        const state: { next: QdServerAuthContext | undefined } = { next: session({ permissions: ['t_read'] }) };
        const identity = new AiIdentity({ auth: fakeAuth(state), anonymous: () => ANON, now: at(0) });
        const stored = identity.capture(session());
        expect((await identity.current(stored))?.permissions).toEqual(['t_read']);
        // Long after the person's last request: a session that is still valid is still the person
        expect(await new AiIdentity({ auth: fakeAuth(state), anonymous: () => ANON, now: at(600) }).current(stored)).toBeDefined();
        state.next = undefined;
        expect(await identity.current(stored)).toBeUndefined();
        // An account that lost the server access permission is gone too
        state.next = session({ serverAccess: false });
        expect(await identity.current(stored)).toBeUndefined();
    });

    it('an API token context is accepted and asked again by its token', async () => {
        const state: { next: QdServerAuthContext | undefined } = { next: session({ sessionId: undefined, tokenId: 'tok1', permissions: ['t_read'] }) };
        const identity = new AiIdentity({ auth: fakeAuth(state), anonymous: () => ANON, now: at(0) });
        const stored = identity.capture(session({ sessionId: undefined, tokenId: 'tok1', permissions: ['t_read'] }));
        expect((await identity.current(stored))?.tokenId).toBe('tok1');
        state.next = undefined; // revoked
        expect(await identity.current(stored)).toBeUndefined();
    });

    it('no auth provider: the anonymous administrator owns the conversation and nothing is refused, however long ago', async () => {
        const stored = new AiIdentity({ anonymous: () => ANON, now: at(0) }).capture(undefined);
        expect(stored.context).toEqual(ANON);
        const later = new AiIdentity({ anonymous: () => ANON, now: at(60 * 24) });
        expect(await later.current(stored)).toEqual(ANON);
    });

    it('an auth provider that protects nothing (the users plugin in guard-only mode) still has real sessions: they are revalidated, and a signed-out person ends the turn', async () => {
        const state: { next: QdServerAuthContext | undefined } = { next: session({ permissions: ['t_read'] }) };
        const auth: IQdServerAuth = { protectServer: false, revalidate: async () => state.next };
        const identity = new AiIdentity({ auth, anonymous: () => ANON, now: at(0) });
        const stored = identity.capture(session());
        expect((await identity.current(stored))?.permissions).toEqual(['t_read']);
        state.next = undefined;
        expect(await identity.current(stored)).toBeUndefined();
        // Without a way to ask, the 15 minutes apply
        const blind = new AiIdentity({ auth: { protectServer: false }, anonymous: () => ANON, now: at(16) });
        expect(await blind.current(stored)).toBeUndefined();
    });
});

describe('a turn runs as the stored identity', () => {
    it('the conversation stores the context of the request (all of it), replaced by each request', async () => {
        const h = await harness({ script: [[text('a'), END_STOP], [text('b'), END_STOP]] });
        const conv = await h.conversation();
        const first = session({ groups: ['ops'], permissions: ['*'] });
        await h.runner.send(conv.id, first as unknown as QdCaller, message('one'));
        await h.runner.idle(conv.id);
        expect((await h.store.conversations.get(conv.id))!.auth).toMatchObject({ context: { userId: 'u1', groups: ['ops'], sessionId: 's1' } });
        await h.runner.send(conv.id, session({ sessionId: 's2' }) as unknown as QdCaller, message('two'));
        await h.runner.idle(conv.id);
        expect((await h.store.conversations.get(conv.id))!.auth).toMatchObject({ context: { sessionId: 's2' } });
    });

    it('permissions removed between two tool calls: the second call is an Unknown tool error result (the tool is no longer visible)', async () => {
        const state: { next: QdServerAuthContext | undefined } = { next: session({ permissions: ['t_read'] }) };
        const caller = session({ permissions: ['t_read'] });
        const h = await harness({
            caller: caller as unknown as QdCaller,
            identity: new AiIdentity({ auth: fakeAuth(state), anonymous: () => ANON, now: () => new Date() }),
            wrapTools: (real) => limited(real, { after: () => (state.next = session({ permissions: [] })) }),
            script: [[call('c1', 't_read', { q: 'a' }), call('c2', 't_read', { q: 'b' }), END_CALLS], [text('done'), END_STOP]],
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const results = await toolResults(h, conv.id);
        expect(results.map((r) => [r.callId, r.isError, r.text])).toEqual([
            ['c1', false, 'read:a'],
            ['c2', true, 'Unknown tool'],
        ]);
        expect(h.log.calls.map((c) => c.tool)).toEqual(['t_read']);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
    });

    it('revalidate returning nothing: done(error, identity_ended), status interrupted, pending approvals still pending; a later continue with a fresh caller runs the turn on', async () => {
        const state: { next: QdServerAuthContext | undefined } = { next: session() };
        const h = await harness({
            identity: new AiIdentity({ auth: fakeAuth(state), anonymous: () => ANON, now: () => new Date() }),
            // The person signs out while the first call (which needs approval) waits and the second has not been looked at yet
            wrapTools: (real) => ({ ...limited(real), preview: async (c, n, a, s) => ((state.next = undefined), real.preview(c, n, a, s)) }),
            script: [[call('c1', 't_change', { v: '1' }), call('c2', 't_read', { q: 'z' }), END_CALLS], [text('all done'), END_STOP]],
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, session() as unknown as QdCaller, message('go'));
        await h.runner.idle(conv.id);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'error', code: 'identity_ended' });
        expect((await h.store.conversations.get(conv.id))!.status).toBe('interrupted');
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        expect(approval.status).toBe('pending');
        // The call nobody decided is closed; the one that waits for the person is not
        expect((await toolResults(h, conv.id)).map((r) => r.callId)).toEqual(['c2']);
        expect(h.log.calls).toHaveLength(0);

        // The person comes back, approves, and continues: the approved call runs as the person now and the model goes on
        state.next = session();
        await h.runner.decide(conv.id, approval.id, session() as unknown as QdCaller, { decision: 'approve' });
        expect((await h.store.conversations.get(conv.id))!.status).toBe('interrupted');
        await h.runner.continue(conv.id, session() as unknown as QdCaller);
        await h.runner.idle(conv.id);
        expect(h.log.calls.map((c) => c.tool)).toEqual(['t_change']);
        expect((await toolResults(h, conv.id)).map((r) => [r.callId, r.text])).toEqual([['c2', sentences.identityEndedCall], ['c1', 'changed:1']]);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
        expect((await h.store.conversations.get(conv.id))!.status).toBe('idle');
    });

    it('an identity that ends before the model call stops the turn the same way, and continue runs the turn on', async () => {
        const state: { next: QdServerAuthContext | undefined } = { next: session() };
        const h = await harness({
            identity: new AiIdentity({ auth: fakeAuth(state), anonymous: () => ANON, now: () => new Date() }),
            wrapTools: (real) => limited(real, { after: () => (state.next = undefined) }),
            script: [[call('c1', 't_read', { q: 'a' }), END_CALLS], [text('back'), END_STOP]],
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, session() as unknown as QdCaller, message('go'));
        await h.runner.idle(conv.id);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'error', code: 'identity_ended' });
        expect((h.provider as unknown as { requests: unknown[] }).requests).toHaveLength(1);
        // Without a fresh identity there is nothing to continue as: the next request brings one
        state.next = session();
        await h.runner.continue(conv.id, session() as unknown as QdCaller);
        await h.runner.idle(conv.id);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
        expect((h.provider as unknown as { requests: unknown[] }).requests).toHaveLength(2);
        // A conversation that is not interrupted has nothing to continue
        await expect(h.runner.continue(conv.id, session() as unknown as QdCaller)).rejects.toMatchObject({ code: 'bad_request' });
    });

    it('an auth without revalidate: the turn goes on at 14 minutes and stops at 16 after the last request', async () => {
        let minutes = 0;
        const t0 = new Date('2026-12-30T10:00:00Z');
        const now = () => new Date(t0.getTime() + minutes * 60_000);
        const h = await harness({
            now,
            identity: new AiIdentity({ auth: { protectServer: true }, anonymous: () => ANON, now }),
            wrapTools: (real) => limited(real, { after: () => (minutes += 14) }),
            script: [[call('c1', 't_read'), END_CALLS], [call('c2', 't_read'), END_CALLS], [text('never'), END_STOP]],
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, session() as unknown as QdCaller, message('go'));
        await h.runner.idle(conv.id);
        // c1 ran at minute 0 (the clock then reads 14: the second model call and c2 are still within 15), c2 ran, the clock reads 28: over
        expect(h.log.calls.map((c) => c.tool)).toEqual(['t_read', 't_read']);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'error', code: 'identity_ended' });
        expect((h.provider as unknown as { requests: unknown[] }).requests).toHaveLength(2);
    });

    it('no auth provider: the turn runs for the anonymous administrator and nothing is refused', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS], [text('ok'), END_STOP]] });
        const conv = await h.conversation({ userId: 'anonymous', userName: 'Anonymous administrator' });
        const admin = { ...ANON } as unknown as QdCaller;
        await h.runner.send(conv.id, admin, message('go'));
        await h.runner.idle(conv.id);
        await h.runner.decide(conv.id, (await h.approvalOf(conv.id, 'c1'))!.id, admin, { decision: 'approve' });
        await h.runner.idle(conv.id);
        expect(h.log.calls.map((c) => c.tool)).toEqual(['t_change']);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
    });
});

describe('an approved call is checked again when it runs (review focus 5)', () => {
    async function approvedWith(options: HarnessOptions) {
        const h = await harness({ script: [[call('c1', 't_change', { v: 'x' }), END_CALLS], [text('went on'), END_STOP]], ...options });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        return { h, conv, approval };
    }

    it('the tool was unregistered after the approval: an error result, nothing runs, the turn continues', async () => {
        const gone = new Set<string>();
        const { h, conv, approval } = await approvedWith({ wrapTools: (real) => ({ ...limited(real), list: async (c) => (await real.list(c)).filter((t) => !gone.has(t.name)) }) });
        gone.add('t_change');
        await h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve' });
        await h.runner.idle(conv.id);
        expect((await toolResults(h, conv.id))[0]).toMatchObject({ callId: 'c1', isError: true, text: 'Unknown tool' });
        expect(h.log.calls).toHaveLength(0);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
    });

    it('the schema changed so the stored arguments fail: an error result naming the property, nothing runs, the turn continues', async () => {
        let schema: string | undefined;
        const { h, conv, approval } = await approvedWith({ wrapTools: (real) => limited(real, { validate: () => schema }) });
        schema = 'property count is required';
        await h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve' });
        await h.runner.idle(conv.id);
        expect((await toolResults(h, conv.id))[0]).toMatchObject({ callId: 'c1', isError: true, text: 'Invalid arguments for tool t_change: property count is required' });
        expect(h.log.calls).toHaveLength(0);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
    });

    it('the person lost the tool permission after the approval: the same, as Unknown tool', async () => {
        const state: { next: QdServerAuthContext | undefined } = { next: session({ permissions: ['t_change'] }) };
        const caller = session({ permissions: ['t_change'] });
        const { h, conv, approval } = await approvedWith({
            caller: caller as unknown as QdCaller,
            identity: new AiIdentity({ auth: fakeAuth(state), anonymous: () => ANON, now: () => new Date() }),
            wrapTools: (real) => limited(real),
        });
        state.next = session({ permissions: ['t_read'] });
        await h.runner.decide(conv.id, approval.id, caller as unknown as QdCaller, { decision: 'approve' });
        await h.runner.idle(conv.id);
        expect((await toolResults(h, conv.id))[0]).toMatchObject({ callId: 'c1', isError: true, text: 'Unknown tool' });
        expect(h.log.calls).toHaveLength(0);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
    });
});

describe('the commands a conversation started', () => {
    it('stop with the identity of the conversation (identity_ended) and are left alone when a turn ends plainly', async () => {
        const stopped: Array<{ kind: string; id: string }> = [];
        const shell = { stopStartedBy: async (origin: { kind: string; id: string }) => (stopped.push(origin), 1) };
        const state: { next: QdServerAuthContext | undefined } = { next: session() };
        const h = await harness({
            shell: shell as never,
            identity: new AiIdentity({ auth: fakeAuth(state), anonymous: () => ANON, now: () => new Date() }),
            wrapTools: (real) => limited(real, { after: () => (state.next = undefined) }),
            script: [[call('c1', 't_read'), END_CALLS], [text('x'), END_STOP]],
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, session() as unknown as QdCaller, message('go'));
        await h.runner.idle(conv.id);
        expect(stopped).toEqual([{ kind: 'ai', id: conv.id }]);

        const h2 = await harness({ shell: shell as never, script: [[text('fine'), END_STOP]] });
        const c2 = await h2.conversation();
        await h2.runner.send(c2.id, h2.caller, message('go'));
        await h2.runner.idle(c2.id);
        expect(stopped).toHaveLength(1);
    });
});
