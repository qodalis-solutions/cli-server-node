/** The conversation turn of the AI assistant: the scripted turns of the shared vectors file, then what only code can check (stop, limits, timeouts, secrets). */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { argsHash } from '../../plugins/ai/approvals';
import { AiError } from '../../plugins/ai/turn';
import { BUNDLED_GUIDE, runBuiltin } from '../../plugins/ai/builtin-tools';
import { AiProviderError, type AiChatEvent, type AiChatRequest } from '../../plugins/ai/model';
import { mcpObjectSchema, type McpTool, type McpToolProvider } from '../mcp';
import { redactDeep } from '../../plugins/ai/results';
import { aiHarness, customProvider, stepFromVector, SECRET_VALUE, type Harness, type HarnessOptions } from './ai-test-helpers';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json'), 'utf8'));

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
const message = (text: string) => ({ text });
const types = async (h: Harness, id: string) => (await h.events(id)).map((e) => e.type);
const failure = (run: Promise<unknown>): Promise<AiError | undefined> => run.then(() => undefined, (e) => e as AiError);
const doneOf = async (h: Harness, id: string) => [...(await h.events(id))].reverse().find((e) => e.type === 'done')?.data as { status: string; code?: string; message?: string };

/** `expected` is a partial match of `actual`; a key ending in `Contains` is a substring test of the key without it. */
function matches(actual: unknown, expected: unknown, path = ''): string | undefined {
    if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
        if (actual === null || typeof actual !== 'object') return `${path}: expected an object, got ${JSON.stringify(actual)}`;
        for (const [key, want] of Object.entries(expected as Record<string, unknown>)) {
            if (key.endsWith('Contains')) {
                const got = (actual as Record<string, unknown>)[key.slice(0, -'Contains'.length)];
                if (typeof got !== 'string' || !got.includes(want as string)) return `${path}.${key.slice(0, -8)}: ${JSON.stringify(got)} does not contain ${JSON.stringify(want)}`;
                continue;
            }
            const problem = matches((actual as Record<string, unknown>)[key], want, `${path}.${key}`);
            if (problem) return problem;
        }
        return undefined;
    }
    if (Array.isArray(expected)) {
        if (!Array.isArray(actual) || actual.length !== expected.length) return `${path}: expected ${expected.length} items, got ${JSON.stringify(actual)}`;
        for (const [i, want] of expected.entries()) {
            const problem = matches(actual[i], want, `${path}[${i}]`);
            if (problem) return problem;
        }
        return undefined;
    }
    return JSON.stringify(actual) === JSON.stringify(expected) ? undefined : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

describe('scripted turns (vectors turns)', () => {
    for (const c of vectors.turns.cases) {
        it(c.name, async () => {
            const h = await harness({ script: c.script.map(stepFromVector), settings: c.settings, ...(c.extraTools ? { extraTools: c.extraTools } : {}) });
            const conv = await h.conversation();
            for (const action of c.actions) {
                if ('send' in action) {
                    await h.runner.send(conv.id, h.caller, message(action.send));
                } else {
                    const callId = action.approve ?? action.deny;
                    const approval = await h.approvalOf(conv.id, callId);
                    expect(approval, `an approval for ${callId}`).toBeDefined();
                    const decide = h.runner.decide(conv.id, approval!.id, h.caller, {
                        decision: action.approve !== undefined ? 'approve' : 'deny',
                        ...(action.scope ? { scope: action.scope } : {}),
                        ...(action.args ? { args: action.args } : {}),
                        ...(action.reason ? { reason: action.reason } : {}),
                    });
                    if (action.expectError) {
                        const error = await failure(decide);
                        expect(error).toBeInstanceOf(AiError);
                        expect([error!.code, error!.status]).toEqual([action.expectError.code, action.expectError.status]);
                    } else {
                        await decide;
                    }
                }
                await h.runner.idle(conv.id);
            }
            const events = await h.events(conv.id);
            expect(events.map((e) => e.type)).toEqual(c.events.map((e: { type: string }) => e.type));
            for (const [i, want] of c.events.entries()) {
                if (want.data) expect(matches(events[i].data, want.data, `event ${i} (${want.type})`)).toBeUndefined();
            }
            const messages = await h.messages(conv.id);
            expect(messages.map((m) => m.role)).toEqual(c.messages.map((m: { role: string }) => m.role));
            for (const [i, want] of c.messages.entries()) expect(matches(messages[i], want, `message ${i}`)).toBeUndefined();
            expect((h.provider as unknown as { requests: AiChatRequest[] }).requests.length).toBe(c.providerCalls);
            for (const r of c.requests ?? []) {
                const request = (h.provider as unknown as { requests: AiChatRequest[] }).requests[r.call - 1];
                expect(matches(request.messages[request.messages.length - 1], r.lastMessage, 'last message')).toBeUndefined();
            }
            const last = events[events.length - 1];
            expect(last.type).toBe('done');
            expect((await h.store.conversations.get(conv.id))!.status).toBe((last.data as { status: string }).status === 'waiting_approval' ? 'waiting_approval' : 'idle');
            for (const e of events) expect(JSON.parse(JSON.stringify(e))).toEqual(e);
        });
    }
});

describe('approvals in detail', () => {
    it('a change asks first: the tool has not run, the stored approval holds the arguments and their hash', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        expect(h.log.calls.filter((c) => c.tool === 't_change')).toEqual([]);
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        expect(approval).toMatchObject({ tool: 't_change', class: 'change', status: 'pending', args: { v: '1' }, argsHash: argsHash({ v: '1' }) });
        expect((await h.store.conversations.get(conv.id))!.status).toBe('waiting_approval');
        // the model is not called again until the decision
        expect((h.provider as unknown as { requests: unknown[] }).requests).toHaveLength(1);
    });

    it('approve with edited arguments binds the approval to the edited arguments and the tool gets them', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        await h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve', args: { v: '2' } });
        await h.runner.idle(conv.id);
        expect(h.log.calls.filter((c) => c.tool === 't_change').map((c) => c.args)).toEqual([{ v: '2' }]);
        expect(await h.store.approvals.get(approval.id)).toMatchObject({ status: 'approved', scope: 'once', args: { v: '2' }, argsHash: argsHash({ v: '2' }), decidedBy: 'u1' });
    });

    it('edited arguments never carry the mask back: a value that is the redacted form of the original goes back to the original, what the person changed stays', async () => {
        const h = await harness({
            script: [[call('c1', 't_change', { v: SECRET_VALUE, note: 'first', nested: { key: SECRET_VALUE, keep: 'a' } }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]],
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        // What the approval view showed: the secret masked. The person edits only `note`
        const shown = redactDeep(approval.args) as Record<string, unknown>;
        expect(JSON.stringify(shown)).not.toContain(SECRET_VALUE);
        await h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve', args: { ...shown, note: 'second', nested: { ...(shown.nested as object), keep: 'b' } } });
        await h.runner.idle(conv.id);
        expect(h.log.calls.filter((c) => c.tool === 't_change').map((c) => c.args)).toEqual([{ v: SECRET_VALUE, note: 'second', nested: { key: SECRET_VALUE, keep: 'b' } }]);
        expect(await h.store.approvals.get(approval.id)).toMatchObject({ args: { v: SECRET_VALUE, note: 'second' }, argsHash: argsHash({ v: SECRET_VALUE, note: 'second', nested: { key: SECRET_VALUE, keep: 'b' } }) });
    });

    it('edited arguments where the person typed a new value over the mask keep the typed value', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: SECRET_VALUE }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        await h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve', args: { v: 'typed' } });
        await h.runner.idle(conv.id);
        expect(h.log.calls.filter((c) => c.tool === 't_change').map((c) => c.args)).toEqual([{ v: 'typed' }]);
    });

    it('approve with edited arguments that fail the schema is a 400 and the approval stays pending', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        const error = await failure(h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve', args: { v: 5 } }));
        expect(error).toMatchObject({ code: 'bad_request', status: 400 });
        expect((await h.store.approvals.get(approval.id))!.status).toBe('pending');
        expect((await h.store.conversations.get(conv.id))!.status).toBe('waiting_approval');
    });

    it('edited arguments that target the assistant\'s own settings are refused', async () => {
        const h = await harness({ script: [[call('c1', 'plugins_settings_set', { plugin: 'flows', changes: {} }), END_CALLS]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        const error = await failure(h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve', args: { plugin: 'ai-ollama', changes: {} } }));
        expect(error).toMatchObject({ code: 'bad_request', status: 400 });
        expect(h.log.calls.filter((c) => c.tool === 'plugins_settings_set')).toEqual([]);
    });

    it('a conversation grant is kept on the conversation, covers change, never destructive or the shell', async () => {
        const h = await harness({ settings: { shell: true }, script: [[call('c1', 't_change', { v: '1' }), call('c2', 't_delete', { id: '1' }), call('c3', 'shell_run', { command: 'ls' }), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const [a1, a2, a3] = await Promise.all(['c1', 'c2', 'c3'].map((id) => h.approvalOf(conv.id, id)));
        expect(await failure(h.runner.decide(conv.id, a2!.id, h.caller, { decision: 'approve', scope: 'conversation' }))).toMatchObject({ code: 'bad_request', status: 400 });
        expect(await failure(h.runner.decide(conv.id, a3!.id, h.caller, { decision: 'approve', scope: 'conversation' }))).toMatchObject({ code: 'bad_request', status: 400 });
        await h.runner.decide(conv.id, a1!.id, h.caller, { decision: 'approve', scope: 'conversation' });
        expect((await h.store.conversations.get(conv.id))!.grants).toEqual(['t_change']);
        // the batch goes on only when every approval is decided: nothing ran yet
        expect(h.log.calls.map((c) => c.tool)).toEqual([]);
        await h.runner.decide(conv.id, a2!.id, h.caller, { decision: 'deny' });
        await h.runner.decide(conv.id, a3!.id, h.caller, { decision: 'deny', reason: 'no shell' });
        await h.runner.idle(conv.id);
        expect(h.log.calls.map((c) => c.tool)).toEqual(['t_change']);
        const messages = await h.messages(conv.id);
        // the results come in the order of the calls
        expect(messages.filter((m) => m.role === 'tool').map((m) => m.result!.callId)).toEqual(['c1', 'c2', 'c3']);
    });

    it('the shell tools ask and cannot be granted even for a read-looking call', async () => {
        const h = await harness({ settings: { shell: true }, script: [[call('c1', 'shell_read'), call('c2', 'shell_run', { command: 'ls' }), END_CALLS]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        expect(h.log.calls.map((c) => c.tool)).toEqual(['shell_read']);
        const approval = (await h.approvalOf(conv.id, 'c2'))!;
        expect(approval.class).toBe('destructive');
        expect((await h.events(conv.id)).find((e) => e.type === 'approval' && (e.data as { callId: string }).callId === 'c2')!.data).toMatchObject({ canGrant: false });
    });

    it('approving and denying are audited with the tool and the hash of the arguments', async () => {
        const audit: Array<{ action: string; tool: string; argsHash: string; conversationId: string; userId: string }> = [];
        const h = await harness({ audit: (e) => audit.push(e as never), script: [[call('c1', 't_change', { v: '1' }), call('c2', 't_change', { v: '2' }), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        await h.runner.decide(conv.id, (await h.approvalOf(conv.id, 'c1'))!.id, h.caller, { decision: 'approve', args: { v: '9' } });
        await h.runner.decide(conv.id, (await h.approvalOf(conv.id, 'c2'))!.id, h.caller, { decision: 'deny' });
        await h.runner.idle(conv.id);
        expect(audit.map((e) => [e.action, e.tool, e.argsHash, e.conversationId, e.userId])).toEqual([
            ['ai.approval.approved', 't_change', argsHash({ v: '9' }), conv.id, 'u1'],
            ['ai.approval.denied', 't_change', argsHash({ v: '2' }), conv.id, 'u1'],
        ]);
    });

    it('a decision of someone else\'s conversation, or on an approval of another conversation, is not found', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS]] });
        const conv = await h.conversation();
        const other = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        expect(await failure(h.runner.decide(other.id, approval.id, h.caller, { decision: 'approve' }))).toMatchObject({ code: 'not_found', status: 404 });
        expect(await failure(h.runner.decide(conv.id, approval.id, { ...h.caller, userId: 'u2' }, { decision: 'approve' }))).toMatchObject({ code: 'not_found', status: 404 });
        expect((await h.store.approvals.get(approval.id))!.status).toBe('pending');
    });

    it('a new message while approvals wait closes the open calls and starts a new turn', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS], [{ type: 'text', delta: 'fresh' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        await h.runner.send(conv.id, h.caller, message('never mind'));
        await h.runner.idle(conv.id);
        expect((await h.approvalOf(conv.id, 'c1'))!.status).toBe('expired');
        const messages = await h.messages(conv.id);
        expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
        expect(messages[2].result).toMatchObject({ callId: 'c1', isError: true });
        expect(h.log.calls.filter((c) => c.tool === 't_change')).toEqual([]);
        expect((await h.store.conversations.get(conv.id))!.status).toBe('idle');
    });
});

describe('stop', () => {
    it('during a tool: its signal aborts, the turn ends stopped, the conversation is idle and the pending approvals expired', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), call('c2', 't_slow'), call('c3', 't_read'), END_CALLS]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.log.slowStarted;
        const slow = h.log.calls.find((c) => c.tool === 't_slow')!;
        expect(slow.signal!.aborted).toBe(false);
        await h.runner.stop(conv.id);
        expect(slow.signal!.aborted).toBe(true);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'stopped' });
        expect((await h.store.conversations.get(conv.id))!.status).toBe('idle');
        expect((await h.approvalOf(conv.id, 'c1'))!.status).toBe('expired');
        // t_read after the slow one never ran, and every call has a result so the next request is valid
        expect(h.log.calls.map((c) => c.tool)).toEqual(['t_slow']);
        const results = (await h.messages(conv.id)).filter((m) => m.role === 'tool').map((m) => m.result!.callId).sort();
        expect(results).toEqual(['c1', 'c2', 'c3']);
        expect(await types(h, conv.id)).toContain('done');
    });

    it('during the model call: what was produced is stored and the turn ends stopped', async () => {
        let started!: () => void;
        const begun = new Promise<void>((r) => (started = r));
        const provider = customProvider(async function* (_request, _connection, signal) {
            yield { type: 'text', delta: 'partial' };
            started();
            await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        });
        const h = await harness({ provider });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await begun;
        await h.runner.stop(conv.id);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'stopped' });
        expect((await h.messages(conv.id)).map((m) => [m.role, m.parts])).toEqual([['user', [{ kind: 'text', text: 'go' }]], ['assistant', [{ kind: 'text', text: 'partial' }]]]);
        expect((await h.store.conversations.get(conv.id))!.status).toBe('idle');
    });

    it('a conversation that waits for approvals: stop expires them and closes the open calls', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        await h.runner.stop(conv.id);
        expect((await h.approvalOf(conv.id, 'c1'))!.status).toBe('expired');
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'stopped' });
        expect((await h.store.conversations.get(conv.id))!.status).toBe('idle');
        expect((await h.messages(conv.id)).filter((m) => m.role === 'tool')).toHaveLength(1);
        // stopping an idle conversation does nothing
        const events = (await h.events(conv.id)).length;
        await h.runner.stop(conv.id);
        expect((await h.events(conv.id)).length).toBe(events);
    });
});

describe('limits', () => {
    it('the daily budget of the person refuses a new turn: budget_user, 429; the server month: budget_server', async () => {
        const now = new Date('2026-12-30T12:00:00Z');
        const h = await harness({ now: () => now, settings: { dailyTokensPerUser: 100, monthlyTokens: 0 }, script: [[END_STOP]] });
        const conv = await h.conversation();
        const row = { conversationId: conv.id, purpose: 'assistant', providerType: 'test', model: 'test-model', cacheRead: 0, cacheWrite: 0, output: 0 };
        await h.store.usage.add({ ...row, userId: 'u1', input: 100, at: '2026-12-30T01:00:00.000Z' });
        expect(await failure(h.runner.send(conv.id, h.caller, message('go')))).toMatchObject({ code: 'budget_user', status: 429 });
        // yesterday's use does not count, nor does another person's
        const h2 = await harness({ now: () => now, settings: { dailyTokensPerUser: 100 }, script: [[END_STOP]] });
        const c2 = await h2.conversation();
        await h2.store.usage.add({ ...row, conversationId: c2.id, userId: 'u1', input: 500, at: '2026-12-29T23:59:59.000Z' });
        await h2.store.usage.add({ ...row, conversationId: c2.id, userId: 'u2', input: 500, at: '2026-12-30T01:00:00.000Z' });
        await expect(h2.runner.send(c2.id, h2.caller, message('go'))).resolves.toBeDefined();
        await h2.runner.idle(c2.id);
        const h3 = await harness({ now: () => now, settings: { dailyTokensPerUser: 0, monthlyTokens: 1000 }, script: [[END_STOP]] });
        const c3 = await h3.conversation();
        await h3.store.usage.add({ ...row, conversationId: c3.id, userId: 'u9', input: 1000, at: '2026-12-02T01:00:00.000Z' });
        expect(await failure(h3.runner.send(c3.id, h3.caller, message('go')))).toMatchObject({ code: 'budget_server', status: 429 });
        // nothing was stored by the refused turns
        expect(await h3.messages(c3.id)).toEqual([]);
        expect((await h3.store.conversations.get(c3.id))!.status).toBe('idle');
    });

    it('the budget is checked before each model call: a turn that passes it ends with done(error, budget_user)', async () => {
        const h = await harness({
            settings: { dailyTokensPerUser: 100 },
            script: [[call('c1', 't_read'), { type: 'usage', input: 100, output: 20 }, END_CALLS], [END_STOP]],
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'error', code: 'budget_user' });
        expect((h.provider as unknown as { requests: unknown[] }).requests).toHaveLength(1);
        expect(await h.store.usage.sumBillable('u1', '2026-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z')).toBe(120);
        expect((await h.store.conversations.get(conv.id))!.tokens).toMatchObject({ input: 100, output: 20 });
    });

    it('usage rows are written per model call', async () => {
        const h = await harness({ script: [[call('c1', 't_read'), { type: 'usage', input: 10, output: 5, cacheRead: 100, cacheWrite: 2 }, END_CALLS], [{ type: 'usage', input: 20, output: 1 }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const total = await h.store.usage.byDay('u1', '2000-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z');
        expect(total.reduce((s, d) => s + d.input, 0)).toBe(30);
        expect(total.reduce((s, d) => s + d.billable, 0)).toBe(10 + 5 + 2 + 10 + 20 + 1);
    });

    it('a second send on a running conversation is turn_running (409); a third concurrent turn of one person is too_many_turns (429)', async () => {
        const gates: Array<() => void> = [];
        const provider = customProvider(async function* () {
            await new Promise<void>((resolve) => gates.push(resolve));
            yield { type: 'text', delta: 'ok' };
            yield END_STOP;
        });
        const h = await harness({ provider });
        const [a, b, c] = [await h.conversation(), await h.conversation(), await h.conversation()];
        await h.runner.send(a.id, h.caller, message('1'));
        expect(await failure(h.runner.send(a.id, h.caller, message('again')))).toMatchObject({ code: 'turn_running', status: 409 });
        await h.runner.send(b.id, h.caller, message('2'));
        expect(await failure(h.runner.send(c.id, h.caller, message('3')))).toMatchObject({ code: 'too_many_turns', status: 429 });
        expect(await h.messages(c.id)).toEqual([]);
        // another person is not limited by it
        await expect(h.runner.send((await h.conversation({ userId: 'u2' })).id, { ...h.caller, userId: 'u2' }, message('x'))).resolves.toBeDefined();
        while (gates.length < 3) await new Promise((r) => setTimeout(r, 5));
        gates.forEach((g) => g());
        await Promise.all([a.id, b.id].map((id) => h.runner.idle(id)));
        // finished turns free the slot
        await expect(h.runner.send(c.id, h.caller, message('3'))).resolves.toBeDefined();
        gates.length = 0;
        while (gates.length < 1) await new Promise((r) => setTimeout(r, 5));
        gates.forEach((g) => g());
        await h.runner.idle(c.id);
    });

    it('a conversation of someone else is not found; an unconfigured assistant is not_configured; a model without tools is refused', async () => {
        const h = await harness({ script: [[END_STOP]] });
        const conv = await h.conversation({ userId: 'u2' });
        expect(await failure(h.runner.send(conv.id, h.caller, message('hi')))).toMatchObject({ code: 'not_found', status: 404 });
        expect(await failure(h.runner.send('missing', h.caller, message('hi')))).toMatchObject({ code: 'not_found', status: 404 });
        const mine = await h.conversation();
        h.settings.model = '';
        expect(await failure(h.runner.send(mine.id, h.caller, message('hi')))).toMatchObject({ code: 'not_configured' });
        h.settings.model = 'plain';
        h.settings.models = [{ id: 'plain', listed: 'manual', capabilities: { tools: false, parallelTools: false, streaming: true, images: false, files: false, reasoning: false, structuredOutput: false, promptCaching: false, contextWindow: 8000, maxOutput: 1000 } }];
        expect(await failure(h.runner.send(mine.id, h.caller, message('hi')))).toMatchObject({ code: 'capability_missing', status: 400, extra: { capability: 'tools' } });
        h.settings.model = 'test-model';
        expect(await failure(h.runner.send(mine.id, h.caller, message('   ')))).toMatchObject({ code: 'bad_request', status: 400 });
    });
});

describe('the provider fails (review focus 1)', () => {
    it('a provider that throws after two text deltas: done(error), the two deltas stored as the assistant message, idle, and the next send works', async () => {
        let n = 0;
        const provider = customProvider(async function* () {
            if (n++ === 0) {
                yield { type: 'text', delta: 'one ' };
                yield { type: 'text', delta: 'two' };
                throw new AiProviderError('overloaded', 'https://secret.example/v1 said no');
            }
            yield { type: 'text', delta: 'again' };
            yield END_STOP;
        });
        const h = await harness({ provider });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('first'));
        await h.runner.idle(conv.id);
        const done = await doneOf(h, conv.id);
        expect(done).toMatchObject({ status: 'error', code: 'provider_unavailable' });
        // no retry once something was shown, and the provider's own message (it may name a URL) is not passed on
        expect(n).toBe(1);
        expect(JSON.stringify(await h.events(conv.id))).not.toContain('secret.example');
        const messages = await h.messages(conv.id);
        expect(messages.map((m) => [m.role, m.parts])).toEqual([['user', [{ kind: 'text', text: 'first' }]], ['assistant', [{ kind: 'text', text: 'one two' }]]]);
        expect((await h.store.conversations.get(conv.id))!.status).toBe('idle');
        await h.runner.send(conv.id, h.caller, message('second'));
        await h.runner.idle(conv.id);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
    });

    it('a provider that never yields, with idleTimeoutMs 50: the same, within a second', async () => {
        const provider = customProvider(async function* () {
            await new Promise<void>(() => undefined);
            yield END_STOP;
        });
        const h = await harness({ provider, idleTimeoutMs: 50 });
        const conv = await h.conversation();
        const started = Date.now();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        expect(Date.now() - started).toBeLessThan(1000);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'error', code: 'provider_unavailable', message: 'The model provider did not answer in time.' });
        expect((await h.store.conversations.get(conv.id))!.status).toBe('idle');
        // the person's message is kept, no assistant message for nothing
        expect((await h.messages(conv.id)).map((m) => m.role)).toEqual(['user']);
    });

    it('a stream that ends without an end event, and one that ends with error, are final errors', async () => {
        const h = await harness({ script: [[{ type: 'text', delta: 'half' }], [{ type: 'end', reason: 'error', message: 'https://x.example broke' }]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('a'));
        await h.runner.idle(conv.id);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'error', code: 'provider_unavailable' });
        await h.runner.send(conv.id, h.caller, message('b'));
        await h.runner.idle(conv.id);
        const done = await doneOf(h, conv.id);
        expect(done).toMatchObject({ status: 'error', code: 'provider_unavailable' });
        expect(JSON.stringify(await h.events(conv.id))).not.toContain('x.example');
    });

    it('a refusal is stored as the answer and the turn completes', async () => {
        const h = await harness({ script: [[{ type: 'end', reason: 'refused', message: 'I cannot help with that' }]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('a'));
        await h.runner.idle(conv.id);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
        expect((await h.messages(conv.id))[1].parts).toEqual([{ kind: 'text', text: 'I cannot help with that' }]);
    });

    it('rate limits wait as long as the provider says (retryAfterMs reaches the delay function)', async () => {
        const seen: Array<[number, number | undefined]> = [];
        const h = await harness({
            script: [new AiProviderError('rate_limited', 'slow down', 1234), [{ type: 'text', delta: 'ok' }, END_STOP]],
            retryDelayMs: (attempt, error) => (seen.push([attempt, error.retryAfterMs]), 0),
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('a'));
        await h.runner.idle(conv.id);
        expect(seen).toEqual([[1, 1234]]);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
    });

    it('dispose aborts a running turn and leaves nothing running', async () => {
        const provider = customProvider(async function* (_r, _c, signal) {
            if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        });
        const h = await harness({ provider });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.dispose();
        await h.runner.idle(conv.id);
        expect((await h.store.conversations.get(conv.id))!.status).toBe('idle');
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'stopped' });
    });
});

describe('tool calls (review focus 2 and 3)', () => {
    it('a huge result: at most 20000 characters with the cut line to the model, 1 MiB stored and flagged, 4000 in the event, and every event is JSON', async () => {
        const h = await harness({ script: [[call('c1', 't_big'), END_CALLS], [{ type: 'text', delta: 'seen' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const requests = (h.provider as unknown as { requests: AiChatRequest[] }).requests;
        const toolMessage = requests[1].messages.find((m) => m.role === 'tool') as { text: string };
        expect(toolMessage.text.length).toBeLessThanOrEqual(20000);
        expect(toolMessage.text).toMatch(/\n\[\.\.\. \d+ characters cut \.\.\.\]\n/);
        const stored = (await h.messages(conv.id)).find((m) => m.role === 'tool')!;
        expect(stored.result!.text.length).toBeLessThanOrEqual(1024 * 1024);
        expect(stored.result!.text.length).toBeGreaterThan(20000);
        expect(stored.result!.truncated).toBe(true);
        const events = await h.events(conv.id);
        const result = events.find((e) => e.type === 'tool-result')!.data as { text: string; truncated: boolean };
        expect(result.text.length).toBeLessThanOrEqual(4000);
        expect(result.truncated).toBe(true);
        for (const e of events) expect(JSON.parse(JSON.stringify(e))).toEqual(e);
    });

    it('a short result is not marked truncated; blocks of a result are kept', async () => {
        const h = await harness({ script: [[call('c1', 't_read', { q: 'x' }), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        expect((await h.messages(conv.id)).find((m) => m.role === 'tool')!.result).toMatchObject({ truncated: false, isError: false });
    });

    it('a secret in a tool result never reaches the provider, the stored message or the events: the mask is there instead', async () => {
        const h = await harness({ script: [[call('c1', 't_secret'), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const requests = JSON.stringify((h.provider as unknown as { requests: unknown[] }).requests);
        expect(requests).not.toContain(SECRET_VALUE);
        expect(JSON.stringify(await h.messages(conv.id))).not.toContain(SECRET_VALUE);
        expect(JSON.stringify(await h.events(conv.id))).not.toContain(SECRET_VALUE);
        expect(requests).toContain('the key is ••••');
        expect((await h.messages(conv.id)).find((m) => m.role === 'tool')!.result!.text).toBe('the key is ••••');
    });

    it('tools run as the person, with the origin of the assistant and the conversation', async () => {
        const h = await harness({ script: [[call('c1', 't_read'), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        expect(h.log.calls[0].origin).toEqual({ kind: 'ai', id: conv.id });
    });

    it('a tool that throws or reports an error gives the model an error result and the turn goes on', async () => {
        const h = await harness({ script: [[call('c1', 't_slow'), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.log.slowStarted;
        await h.runner.stop(conv.id);
        expect((await h.messages(conv.id)).find((m) => m.role === 'tool')!.result).toMatchObject({ callId: 'c1', isError: true, text: 'aborted' });
    });
});

describe('which tools the model gets', () => {
    const names = (h: Harness, call: number) => (((h.provider as unknown as { requests: AiChatRequest[] }).requests[call - 1]).tools).map((t) => t.name);

    it('tools_search finds a tool by a word of its description and loads it for the next model call', async () => {
        const h = await harness({ extraTools: 50, script: [[call('c1', 'tools_search', { query: 'lunar' }), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const result = (await h.messages(conv.id)).find((m) => m.role === 'tool')!.result!;
        expect(result.isError).toBe(false);
        expect(result.text).toContain('f_30');
        expect(result.text).toContain('Reports the lunar phase');
        expect((await h.store.conversations.get(conv.id))!.loadedTools).toEqual(['f_30']);
        expect(names(h, 1)).not.toContain('f_30');
        expect(names(h, 1)).toEqual(expect.arrayContaining(['tools_search', 'guide_search', 'guide_read', 'server_info']));
        expect(names(h, 2)).toContain('f_30');
        expect(names(h, 2)).toEqual([...names(h, 2)].sort());
        // with more than 40 tools the list is short
        expect(names(h, 1).length).toBeLessThan(20);
    });

    it('with more than 40 tools the instructions name the areas of the tools; with fewer they do not', async () => {
        const many = await harness({ extraTools: 50, script: [[END_STOP]] });
        const conv = await many.conversation();
        await many.runner.send(conv.id, many.caller, message('go'));
        await many.runner.idle(conv.id);
        const system = (many.provider as unknown as { requests: AiChatRequest[] }).requests[0].system;
        expect(system).toContain('Tools of this server by area (find and load them with tools_search): ');
        expect(system.indexOf('Tools of this server by area')).toBeGreaterThan(system.indexOf('The server is'));
        expect(system.indexOf('Tools of this server by area')).toBeLessThan(system.indexOf('The person is'));
        const few = await harness({ script: [[END_STOP]] });
        const c2 = await few.conversation();
        await few.runner.send(c2.id, few.caller, message('go'));
        await few.runner.idle(c2.id);
        expect((few.provider as unknown as { requests: AiChatRequest[] }).requests[0].system).not.toContain('Tools of this server by area');
    });

    it('on a server with many tools the tools that fit the message are loaded before the first step, with no event; a message that fits none loads none', async () => {
        const h = await harness({ extraTools: 50, script: [[{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('Run the tool 30 for me'));
        await h.runner.idle(conv.id);
        const loaded = (await h.store.conversations.get(conv.id))!.loadedTools;
        expect(loaded).toEqual(['f_30']);
        expect(names(h, 1)).toEqual(expect.arrayContaining(loaded));
        expect((await h.events(conv.id)).map((e) => e.type)).toEqual(['turn', 'text', 'done']);
        const none = await harness({ extraTools: 50, script: [[{ type: 'text', delta: 'ok' }, END_STOP]] });
        const c2 = await none.conversation();
        await none.runner.send(c2.id, none.caller, message('go'));
        await none.runner.idle(c2.id);
        expect((await none.store.conversations.get(c2.id))!.loadedTools).toEqual([]);
        const few = await harness({ script: [[{ type: 'text', delta: 'ok' }, END_STOP]] });
        const c3 = await few.conversation();
        await few.runner.send(c3.id, few.caller, message('Run the tool 30 for me'));
        await few.runner.idle(c3.id);
        expect((await few.store.conversations.get(c3.id))!.loadedTools).toEqual([]);
    });

    it('the preload runs once, when a message starts the turn: a turn that goes on after an approval does not preload again', async () => {
        // t_change is not in the first list: the first call loads it, the second asks for the approval
        const h = await harness({ extraTools: 50, script: [[call('c0', 't_change', { v: '1' }), END_CALLS], [call('c1', 't_change', { v: '1' }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('Run the tool 30 for me'));
        await h.runner.idle(conv.id);
        expect((await h.store.conversations.get(conv.id))!.loadedTools).toContain('f_30');
        // what the model loaded and lost since is not put back by the resumed turn
        await h.store.conversations.update(conv.id, { loadedTools: [] });
        await h.runner.decide(conv.id, (await h.approvalOf(conv.id, 'c1'))!.id, h.caller, { decision: 'approve' });
        await h.runner.idle(conv.id);
        expect((await h.store.conversations.get(conv.id))!.loadedTools).toEqual([]);
    });

    it('the preload never pushes a tool out: a conversation at the cap keeps its loaded tools through the preload of a new turn', async () => {
        const pad = (n: number): string => `f_${String(n).padStart(2, '0')}`;
        const loadedTools = [...Array.from({ length: 29 }, (_, i) => pad(i + 1)), ...Array.from({ length: 11 }, (_, i) => pad(i + 31))];
        expect(loadedTools).toHaveLength(40);
        const h = await harness({ extraTools: 50, script: [[{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation({ loadedTools });
        await h.runner.send(conv.id, h.caller, message('Run the tool 30 for me'));
        await h.runner.idle(conv.id);
        expect((await h.store.conversations.get(conv.id))!.loadedTools).toEqual(loadedTools);
        // below the cap the preloaded names are added after the loaded ones
        const room = await harness({ extraTools: 50, script: [[{ type: 'text', delta: 'ok' }, END_STOP]] });
        const c2 = await room.conversation({ loadedTools: loadedTools.slice(0, 38) });
        await room.runner.send(c2.id, room.caller, message('Run the tool 30 for me'));
        await room.runner.idle(c2.id);
        expect((await room.store.conversations.get(c2.id))!.loadedTools).toEqual([...loadedTools.slice(0, 38), 'f_30']);
    });

    it('a tool that is hidden (by the exclude setting, or by a permission the person lacks) is never preloaded, by a message or by a guide topic, and a call of it is an unknown tool', async () => {
        const mk = (name: string, requiredPermissions: string[]): McpTool => ({ name, description: `The ${name} of the vault secret`, inputSchema: mcpObjectSchema({}, []), requiredPermissions, annotations: { readOnlyHint: true }, call: async () => ({ text: 'ran' }) });
        const extraProviders: McpToolProvider[] = [{ name: 'vault', getTools: () => [mk('vault_peek', ['vault:read']), mk('secret_list', []), mk('vault_names', [])] }];
        const guide = [{ topic: 'vault', title: 'Vault', text: 'Call vault_peek, secret_list and vault_names.' }];
        const h = await harness({
            extraTools: 50,
            extraProviders,
            guide,
            // the person lacks the permission of vault_peek: the tool service does not list it (this test server is not protected, so the wrapper does what a protected one does)
            wrapTools: (real) => ({
                list: async (caller) => (await real.list(caller)).filter((t) => t.name !== 'vault_peek'),
                classify: (caller, name, args) => real.classify(caller, name, args),
                validate: (caller, name, args) => real.validate(caller, name, args),
                preview: (caller, name, args, signal) => real.preview(caller, name, args, signal),
                call: (caller, name, args, options) => real.call(caller, name, args, options),
            }),
            settings: { tools: ['f_*', 'vault_*', 'secret_*', 'server_info'], exclude: ['secret_list'] },
            script: [[call('c1', 'secret_list'), call('c2', 'vault_peek'), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]],
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('Look in the vault for the secret'));
        await h.runner.idle(conv.id);
        // the visible tool of the area and of the guide topic is preloaded; the two hidden ones are not
        const loaded = (await h.store.conversations.get(conv.id))!.loadedTools;
        expect(loaded).toContain('vault_names');
        expect(loaded).not.toContain('secret_list');
        expect(loaded).not.toContain('vault_peek');
        for (const n of names(h, 1)) expect(['secret_list', 'vault_peek']).not.toContain(n);
        const results = (await h.messages(conv.id)).filter((m) => m.role === 'tool').map((m) => m.result);
        expect(results.map((r) => [r!.callId, r!.isError, r!.text])).toEqual([['c1', true, 'Unknown tool'], ['c2', true, 'Unknown tool']]);
        expect((await h.store.conversations.get(conv.id))!.loadedTools).toEqual(loaded);
    });

    it('the tools the guide topic names and the feature tools of an area the message names are loaded before the first step; "them" loads nothing by itself', async () => {
        const mk = (name: string, description: string, readOnly: boolean): McpTool => ({ name, description, inputSchema: mcpObjectSchema({}, []), requiredPermissions: [], annotations: readOnly ? { readOnlyHint: true } : {}, call: async () => ({ text: 'ok' }) });
        const extraProviders: McpToolProvider[] = [
            { name: 'site', getTools: () => [mk('site_sites_list', 'Lists the sites', true), mk('site_page_create', 'Creates a page', false)] },
            { name: 'commands', getTools: () => [mk('site_themes_add', 'Adds a theme to a site', false)] },
        ];
        const guide = [{ topic: 'site', title: 'Site', text: 'Call site_sites_list first.' }];
        const options = { extraTools: 50, extraProviders, guide, settings: { tools: ['f_*', 'site_*', 'server_info'] }, script: [[{ type: 'text', delta: 'ok' } as const, END_STOP]] };
        const h = await harness(options);
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('Which sites do I have and what pages are on them?'));
        await h.runner.idle(conv.id);
        const loaded = (await h.store.conversations.get(conv.id))!.loadedTools;
        expect(loaded.slice(0, 2)).toEqual(['site_sites_list', 'site_page_create']);
        expect(names(h, 1)).toEqual(expect.arrayContaining(['site_sites_list', 'site_page_create']));
        const them = await harness(options);
        const c2 = await them.conversation();
        await them.runner.send(c2.id, them.caller, message('them'));
        await them.runner.idle(c2.id);
        expect((await them.store.conversations.get(c2.id))!.loadedTools).toEqual([]);
    });

    it('the guide topic of the request is the last part of the instructions of every call; nothing when none fits', async () => {
        const h = await harness({ script: [[call('c1', 't_read'), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('Create a flow that runs every day'));
        await h.runner.idle(conv.id);
        const requests = (h.provider as unknown as { requests: AiChatRequest[] }).requests;
        for (const r of requests) expect(r.system).toContain('Guide for this request (topic flows), follow it:');
        expect(requests[0].system.indexOf('Guide for this request')).toBeGreaterThan(requests[0].system.indexOf('The person is'));
        const none = await harness({ script: [[{ type: 'text', delta: 'ok' }, END_STOP]] });
        const c2 = await none.conversation();
        await none.runner.send(c2.id, none.caller, message('hello there'));
        await none.runner.idle(c2.id);
        expect((none.provider as unknown as { requests: AiChatRequest[] }).requests[0].system).not.toContain('Guide for this request');
    });

    it('a call that failed is not run again in the same turn, but the same call may run in the next turn; a successful call repeats freely; built-ins count', async () => {
        const h = await harness({ script: [[call('c1', 't_fail', { q: 'x', nested: { a: 1, b: 2 } }), END_CALLS], [call('c2', 't_fail', { nested: { b: 2, a: 1 }, q: 'x' }), call('c3', 't_read', { q: 'a' }), call('c4', 't_read', { q: 'a' }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP], [call('c5', 't_fail', { q: 'x', nested: { a: 1, b: 2 } }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const results = (await h.messages(conv.id)).filter((m) => m.role === 'tool').map((m) => m.result!);
        expect(results.map((r) => [r.callId, r.isError])).toEqual([['c1', true], ['c2', true], ['c3', false], ['c4', false]]);
        expect(results[1].text).toBe('You already made this exact call in this turn and it failed with: failed:x. Change the arguments, use another tool, or tell the person what is missing.');
        expect(h.log.calls.filter((c) => c.tool === 't_fail')).toHaveLength(1);
        expect(h.log.calls.filter((c) => c.tool === 't_read')).toHaveLength(2);
        await h.runner.send(conv.id, h.caller, message('again'));
        await h.runner.idle(conv.id);
        expect(h.log.calls.filter((c) => c.tool === 't_fail')).toHaveLength(2);
    });

    it('a refusal (invalid arguments, unknown tool) is remembered too, a denial by the person is not', async () => {
        const h = await harness({ script: [[call('c1', 't_read', { definition: {} }), call('c2', 'no_such_tool', { a: 1 }), END_CALLS], [call('c3', 't_read', { definition: {} }), call('c4', 'no_such_tool', { a: 1 }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const results = (await h.messages(conv.id)).filter((m) => m.role === 'tool').map((m) => m.result!);
        expect(results.map((r) => r.callId)).toEqual(['c1', 'c2', 'c3', 'c4']);
        expect(results[0].text).toBe("Invalid arguments for tool t_read: unknown argument 'definition'");
        expect(results[2].text).toBe(`You already made this exact call in this turn and it failed with: ${results[0].text}. Change the arguments, use another tool, or tell the person what is missing.`);
        expect(results[3].text).toBe('You already made this exact call in this turn and it failed with: Unknown tool. Change the arguments, use another tool, or tell the person what is missing.');
        expect(results.every((r) => r.isError)).toBe(true);
        // a denied call may be asked again
        const d = await harness({ script: [[call('d1', 't_change', { v: '1' }), END_CALLS], [call('d2', 't_change', { v: '1' }), END_CALLS]] });
        const dc = await d.conversation();
        await d.runner.send(dc.id, d.caller, message('go'));
        await d.runner.idle(dc.id);
        await d.runner.decide(dc.id, (await d.approvalOf(dc.id, 'd1'))!.id, d.caller, { decision: 'deny' });
        await d.runner.idle(dc.id);
        expect(await d.approvalOf(dc.id, 'd2')).toBeDefined();
    });

    it('a failed built-in call is not run again either', async () => {
        const h = await harness({ script: [[call('c1', 'guide_read', { topic: 'nope' }), END_CALLS], [call('c2', 'guide_read', { topic: 'nope' }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const results = (await h.messages(conv.id)).filter((m) => m.role === 'tool').map((m) => m.result!);
        expect(results[1].text).toContain('You already made this exact call in this turn and it failed with: Unknown topic: nope');
    });

    it('an empty answer gets one more step with a note that is not stored; its text is the answer', async () => {
        const h = await harness({ script: [[call('c1', 't_read'), END_CALLS], [END_STOP], [{ type: 'text', delta: 'Here it is.' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const requests = (h.provider as unknown as { requests: AiChatRequest[] }).requests;
        expect(requests).toHaveLength(3);
        const note = requests[2].messages[requests[2].messages.length - 1];
        expect(note).toEqual({ role: 'user', parts: [{ kind: 'text', text: 'Your last step had no answer and no tool call. If the tool you need is not in your list, call tools_search with its name now. Otherwise call the tool, or write the answer for the person.' }] });
        expect(JSON.stringify(requests[1].messages)).not.toContain('Your last step had no answer');
        const stored = await h.messages(conv.id);
        expect(JSON.stringify(stored)).not.toContain('Your last step had no answer');
        expect(stored.filter((m) => m.role === 'user')).toHaveLength(1);
        expect(JSON.stringify(stored[stored.length - 1])).toContain('Here it is.');
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
    });

    it('two empty answers end the turn with a visible text', async () => {
        const h = await harness({ script: [[END_STOP], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const stored = await h.messages(conv.id);
        const last = stored[stored.length - 1];
        expect(last.role).toBe('assistant');
        expect(last.parts).toEqual([{ kind: 'text', text: 'The model returned no answer. Ask again or rephrase the request.' }]);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
        expect((h.provider as unknown as { requests: unknown[] }).requests).toHaveLength(2);
    });

    it('the extra step counts toward maxSteps', async () => {
        const h = await harness({ settings: { maxSteps: 1 }, script: [[END_STOP], [{ type: 'text', delta: 'x' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'limit' });
        expect((h.provider as unknown as { requests: unknown[] }).requests).toHaveLength(1);
    });

    it('the tools of the page the person is on are listed when there are more than 40', async () => {
        const h = await harness({ extraTools: 50, script: [[END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, { text: 'go', context: { route: '/x/filler', page: { plugin: 'filler', kind: 'thing', id: '1', title: 'A thing' } } });
        await h.runner.idle(conv.id);
        expect(names(h, 1).filter((n) => n.startsWith('f_'))).toHaveLength(50);
        const request = (h.provider as unknown as { requests: AiChatRequest[] }).requests[0];
        expect(request.system).toContain('A thing');
        expect((await h.messages(conv.id))[0].context).toMatchObject({ page: { plugin: 'filler' } });
    });

    it('a page context over 2 KiB is refused', async () => {
        const h = await harness({ script: [[END_STOP]] });
        const conv = await h.conversation();
        expect(await failure(h.runner.send(conv.id, h.caller, { text: 'go', context: { route: 'x'.repeat(3000) } }))).toMatchObject({ code: 'bad_request', status: 400 });
    });

    it('without shell no shell tool is listed and one the model calls anyway is unknown; with shell they are listed', async () => {
        const h = await harness({ script: [[call('c1', 'shell_read'), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        expect(names(h, 1).some((n) => n.startsWith('shell_'))).toBe(false);
        expect(names(h, 2).some((n) => n.startsWith('shell_'))).toBe(false);
        expect((await h.messages(conv.id)).find((m) => m.role === 'tool')!.result).toMatchObject({ isError: true, text: 'Unknown tool' });
        expect(h.log.calls).toEqual([]);
        const on = await harness({ settings: { shell: true }, script: [[END_STOP]] });
        const c2 = await on.conversation();
        await on.runner.send(c2.id, on.caller, message('go'));
        await on.runner.idle(c2.id);
        expect(names(on, 1)).toEqual(expect.arrayContaining(['shell_run', 'shell_read']));
    });

    it('the exclude list removes tools from the list and from what the model may call', async () => {
        const h = await harness({ settings: { exclude: ['t_*'] }, script: [[call('c1', 't_read'), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        expect(names(h, 1).some((n) => n.startsWith('t_'))).toBe(false);
        expect(names(h, 1)).toContain('plugins_settings_set');
        expect((await h.messages(conv.id)).find((m) => m.role === 'tool')!.result!.text).toBe('Unknown tool');
        expect(h.log.calls).toEqual([]);
    });

    it('guide_search and guide_read read the bundled guide', async () => {
        const guide = [{ topic: 'flows', title: 'Flows', text: 'Make a flow with flows_save_draft.' }];
        const h = await harness({ guide, script: [[call('c1', 'guide_search', { query: 'flow' }), call('c2', 'guide_read', { topic: 'flows' }), call('c3', 'guide_read', { topic: 'nope' }), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const results = (await h.messages(conv.id)).filter((m) => m.role === 'tool').map((m) => m.result!);
        expect(results[0].text).toContain('flows: Flows');
        expect(results[1].text).toContain('flows_save_draft');
        expect(results[2]).toMatchObject({ isError: true });
    });

    it('the bundled operator guide: searching for publish finds the flows topic first, an unknown topic lists the topics', () => {
        const context = { visible: [], guide: BUNDLED_GUIDE };
        expect(BUNDLED_GUIDE.map((g) => g.topic)).toEqual(['overview', 'plugins', 'flows', 'jobs', 'reports', 'data', 'tasks', 'messaging', 'commands', 'shell', 'connections-and-secrets', 'site']);
        const found = runBuiltin('guide_search', { query: 'publish flow' }, context);
        expect(found.isError).toBe(false);
        expect(found.text.split('\n')[0]).toMatch(/^flows: /);
        const unknown = runBuiltin('guide_read', { topic: 'nope' }, context);
        expect(unknown.isError).toBe(true);
        for (const g of BUNDLED_GUIDE) expect(unknown.text).toContain(g.topic);
        expect(runBuiltin('guide_read', { topic: 'flows' }, context).text).toContain('flows_check_yaml');
    });

    it('a server tool named docs_read is listed next to the built-in guide_read and a call of it reaches the server tool', async () => {
        const served: Record<string, unknown>[] = [];
        const docsRead = { name: 'docs_read', description: 'Reads a page of the docs plugin', inputSchema: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'], additionalProperties: false }, requiredPermissions: [], annotations: { readOnlyHint: true }, provider: 'docs', hasPreview: false } as never;
        const h = await harness({
            script: [[call('c0', 'tools_search', { query: 'docs_read' }), END_CALLS], [call('c1', 'docs_read', { slug: 'intro' }), call('c2', 'guide_read', { topic: 'flows' }), END_CALLS], [END_STOP]],
            guide: [{ topic: 'flows', title: 'Flows', text: 'Make a flow.' }],
            extraTools: 50,
            settings: { tools: ['t_*', 'f_*', 'server_info', 'docs_read'] },
            wrapTools: (real) => ({
                list: async (caller) => [...(await real.list(caller)), docsRead],
                classify: async (caller, name, args) => (name === 'docs_read' ? 'read' : real.classify(caller, name, args)),
                validate: async (caller, name, args) => (name === 'docs_read' ? undefined : real.validate(caller, name, args)),
                preview: (caller, name, args, signal) => real.preview(caller, name, args, signal),
                call: async (caller, name, args, options) => {
                    if (name !== 'docs_read') return real.call(caller, name, args, options);
                    served.push(args);
                    return { text: 'the page intro', isError: false };
                },
            }),
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        expect(names(h, 1)).not.toContain('docs_read');
        expect(names(h, 2)).toEqual(expect.arrayContaining(['docs_read', 'guide_read', 'guide_search']));
        expect(served).toEqual([{ slug: 'intro' }]);
        const results = (await h.messages(conv.id)).filter((m) => m.role === 'tool').map((m) => m.result!);
        expect(results[1]).toMatchObject({ text: 'the page intro', isError: false });
        expect(results[2].text).toContain('Make a flow.');
    });

    it('the request carries the model, the effort only for a model that reasons, the provider data only back to its own provider, and the system text', async () => {
        const h = await harness({ settings: { effort: 'high', instructions: 'Answer in haiku.' }, script: [[{ type: 'text', delta: 'a' }, { type: 'end', reason: 'stop', providerData: { sig: 1 } }], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('one'));
        await h.runner.idle(conv.id);
        await h.runner.send(conv.id, h.caller, message('two'));
        await h.runner.idle(conv.id);
        const requests = (h.provider as unknown as { requests: AiChatRequest[] }).requests;
        expect(requests[0].model).toBe('test-model');
        expect(requests[0].system).toContain('Answer in haiku.');
        expect(requests[0].system).toContain('Ann');
        const assistant = requests[1].messages.find((m) => m.role === 'assistant') as { providerData?: unknown };
        expect(assistant.providerData).toEqual({ type: 'test', data: { sig: 1 } });
    });
});

describe('fix round 1', () => {
    const firstUserText = (request: AiChatRequest): string => {
        const user = request.messages.find((m) => m.role === 'user') as { parts: Array<{ text?: string }> };
        return user.parts[0].text ?? '';
    };

    it('1: a send issued while decide sits between its check and its registration ends with one run: turn_running, and the approved call runs once', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        // pause decide inside its locked section, after its first look at the runs
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let paused!: () => void;
        const pausedAt = new Promise<void>((r) => (paused = r));
        const pending = h.store.approvals.pending.bind(h.store.approvals);
        h.store.approvals.pending = async (id) => {
            paused();
            await gate;
            return pending(id);
        };
        const deciding = h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve' });
        await pausedAt;
        expect(await failure(h.runner.send(conv.id, h.caller, message('meanwhile')))).toMatchObject({ code: 'turn_running', status: 409 });
        release();
        await deciding;
        await h.runner.idle(conv.id);
        expect(h.log.calls.filter((c) => c.tool === 't_change')).toHaveLength(1);
        const events = await types(h, conv.id);
        expect(events.filter((t) => t === 'turn')).toHaveLength(1);
        expect(events.filter((t) => t === 'done')).toEqual(['done', 'done']);
        expect((await h.messages(conv.id)).filter((m) => m.role === 'user')).toHaveLength(1);
        expect((h.provider as unknown as { requests: unknown[] }).requests).toHaveLength(2);
    });

    it('2: a turn resumed by decide counts against the two running turns of the person: 429, the approval stays pending, and it works once a slot is free', async () => {
        const gates: Array<() => void> = [];
        const provider = customProvider(async function* (request) {
            const last = request.messages[request.messages.length - 1];
            if (last.role === 'tool') {
                yield { type: 'text', delta: 'done' };
                yield END_STOP;
                return;
            }
            if (firstUserText(request) === 'ask') {
                yield call('c1', 't_change', { v: '1' });
                yield END_CALLS;
                return;
            }
            await new Promise<void>((resolve) => gates.push(resolve));
            yield { type: 'text', delta: 'ok' };
            yield END_STOP;
        });
        const h = await harness({ provider });
        const [a, b, c] = [await h.conversation(), await h.conversation(), await h.conversation()];
        await h.runner.send(c.id, h.caller, message('ask'));
        await h.runner.idle(c.id);
        await h.runner.send(a.id, h.caller, message('wait'));
        await h.runner.send(b.id, h.caller, message('wait'));
        const approval = (await h.approvalOf(c.id, 'c1'))!;
        expect(await failure(h.runner.decide(c.id, approval.id, h.caller, { decision: 'approve' }))).toMatchObject({ code: 'too_many_turns', status: 429 });
        expect((await h.store.approvals.get(approval.id))!.status).toBe('pending');
        expect((await h.store.conversations.get(c.id))!.status).toBe('waiting_approval');
        while (gates.length < 2) await new Promise((r) => setTimeout(r, 5));
        gates.forEach((g) => g());
        await Promise.all([a.id, b.id].map((id) => h.runner.idle(id)));
        await h.runner.decide(c.id, approval.id, h.caller, { decision: 'approve' });
        await h.runner.idle(c.id);
        expect(await doneOf(h, c.id)).toMatchObject({ status: 'completed' });
        expect(h.log.calls.filter((x) => x.tool === 't_change')).toHaveLength(1);
    });

    it('3: a call id from an earlier step is renamed in the stored message and its approved call runs; later requests have one result per call', async () => {
        const h = await harness({ script: [[call('call_0', 't_change', { v: '1' }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP], [call('call_0', 't_change', { v: '2' }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('one'));
        await h.runner.idle(conv.id);
        await h.runner.decide(conv.id, (await h.approvalOf(conv.id, 'call_0'))!.id, h.caller, { decision: 'approve' });
        await h.runner.idle(conv.id);
        await h.runner.send(conv.id, h.caller, message('two'));
        await h.runner.idle(conv.id);
        const second = (await h.approvalOf(conv.id, 'call_0~2'))!;
        expect(second).toBeDefined();
        await h.runner.decide(conv.id, second.id, h.caller, { decision: 'approve' });
        await h.runner.idle(conv.id);
        expect(h.log.calls.filter((c) => c.tool === 't_change').map((c) => c.args)).toEqual([{ v: '1' }, { v: '2' }]);
        const requests = (h.provider as unknown as { requests: AiChatRequest[] }).requests;
        const last = requests[requests.length - 1].messages;
        const calls = last.flatMap((m) => (m.role === 'assistant' ? m.parts.filter((p) => p.kind === 'tool-call').map((p) => (p as { callId: string }).callId) : []));
        const results = last.filter((m) => m.role === 'tool').map((m) => (m as { callId: string }).callId);
        expect(calls).toEqual(['call_0', 'call_0~2']);
        expect(results).toEqual(['call_0', 'call_0~2']);
    });

    it('4: edited arguments are classified again: destructive + conversation scope is a 400 and the approval stays pending; once, it runs and the stored class and the audit say destructive', async () => {
        const audit: Array<{ class?: string; argsHash: string }> = [];
        const h = await harness({ audit: (e) => audit.push(e as never), script: [[call('c1', 't_flex', { mode: 'edit' }), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const approval = (await h.approvalOf(conv.id, 'c1'))!;
        expect(approval.class).toBe('change');
        expect(await failure(h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve', scope: 'conversation', args: { mode: 'delete' } }))).toMatchObject({ code: 'bad_request', status: 400 });
        expect((await h.store.approvals.get(approval.id))!.status).toBe('pending');
        expect((await h.store.conversations.get(conv.id))!.grants).toEqual([]);
        await h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve', args: { mode: 'delete' } });
        await h.runner.idle(conv.id);
        expect(h.log.calls.filter((c) => c.tool === 't_flex').map((c) => c.args)).toEqual([{ mode: 'delete' }]);
        expect(await h.store.approvals.get(approval.id)).toMatchObject({ class: 'destructive', args: { mode: 'delete' }, argsHash: argsHash({ mode: 'delete' }) });
        expect(audit).toEqual([expect.objectContaining({ class: 'destructive', argsHash: argsHash({ mode: 'delete' }) })]);
    });

    it('5: an unexpected failure is logged with the conversation id and no message content, and the turn still ends as internal_error', async () => {
        const logged: string[] = [];
        const h = await harness({ logger: { error: (m: string) => void logged.push(m), debug: () => undefined }, script: [[END_STOP]] });
        const conv = await h.conversation();
        const all = h.store.messages.all.bind(h.store.messages);
        let fail = true;
        h.store.messages.all = async (id) => {
            if (fail) {
                fail = false;
                throw new Error('disk gone');
            }
            return all(id);
        };
        await h.runner.send(conv.id, h.caller, message('very private words'));
        await h.runner.idle(conv.id);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'error', code: 'internal_error' });
        expect(logged).toHaveLength(1);
        expect(logged[0]).toContain(conv.id);
        expect(logged[0]).toContain('disk gone');
        expect(logged[0]).not.toContain('very private words');
    });

    it('6: the stored result as a whole is at most 1 MiB of UTF-8: blocks go first, then the text is cut by bytes', async () => {
        const h = await harness({ script: [[call('c1', 't_wide'), call('c2', 't_utf8'), END_CALLS], [END_STOP]] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        const stored = (await h.messages(conv.id)).filter((m) => m.role === 'tool').map((m) => m.result!);
        const bytes = (r: (typeof stored)[number]) => Buffer.byteLength(r.text, 'utf8') + Buffer.byteLength(JSON.stringify(r.blocks ?? []), 'utf8') + Buffer.byteLength(JSON.stringify(r.structured ?? {}), 'utf8');
        const wide = stored.find((r) => r.callId === 'c1')!;
        expect(wide.blocks).toBeUndefined();
        expect(wide.truncated).toBe(true);
        expect(wide.text).toHaveLength(600_000);
        expect(bytes(wide)).toBeLessThanOrEqual(1024 * 1024);
        const utf8 = stored.find((r) => r.callId === 'c2')!;
        expect(utf8.truncated).toBe(true);
        expect(Buffer.byteLength(utf8.text, 'utf8')).toBeLessThanOrEqual(1024 * 1024);
        expect(Buffer.byteLength(utf8.text, 'utf8')).toBeGreaterThan(1024 * 1024 - 100);
    });
});

describe('fix round 2: stop and a send against a decision (A6)', () => {
    /** Holds the first call of `fn` of the object until the returned release function is called; `reached` resolves when it is held. */
    function hold<T extends object, K extends keyof T>(target: T, key: K): { reached: Promise<void>; release: () => void } {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let reachedNow!: () => void;
        const reached = new Promise<void>((r) => (reachedNow = r));
        const original = (target[key] as unknown as (...a: unknown[]) => Promise<unknown>).bind(target);
        let held = false;
        (target as Record<K, unknown>)[key] = async (...args: unknown[]) => {
            if (!held) {
                held = true;
                reachedNow();
                await gate;
            }
            return original(...args);
        };
        return { reached, release };
    }

    async function waiting(h: Harness, script: AiChatEvent[][]) {
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, message('go'));
        await h.runner.idle(conv.id);
        return { conv, approval: (await h.approvalOf(conv.id, 'c1'))! };
    }

    it('a: a stop that arrives while decide holds the run slot ends the turn stopped and the approved call never runs', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS]] });
        const { conv, approval } = await waiting(h, []);
        const gate = hold(h.store.approvals, 'pending');
        const deciding = h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve' });
        await gate.reached;
        const stopping = h.runner.stop(conv.id);
        gate.release();
        await deciding;
        await stopping;
        await h.runner.idle(conv.id);
        expect(h.log.calls.filter((c) => c.tool === 't_change')).toHaveLength(0);
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'stopped' });
        expect((await h.store.conversations.get(conv.id))!.status).toBe('idle');
        // The call never ran: its decision no longer stands, and the next request is valid
        expect((await h.store.approvals.get(approval.id))!.status).toBe('expired');
        const result = (await h.messages(conv.id)).find((m) => m.role === 'tool')!.result!;
        expect(result).toMatchObject({ callId: 'c1', isError: true, text: vectors.turns.sentences.stopped });
        expect((h.provider as unknown as { requests: unknown[] }).requests).toHaveLength(1);
    });

    it('b: a send that registered first wins over a late decision: the decided call has its own sentence and its approval ends expired', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const { conv, approval } = await waiting(h, []);
        const gate = hold(h.store.usage, 'sumBillable');
        const sending = h.runner.send(conv.id, h.caller, message('again'));
        await gate.reached;
        await h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve' });
        gate.release();
        await sending;
        await h.runner.idle(conv.id);
        expect(h.log.calls.filter((c) => c.tool === 't_change')).toHaveLength(0);
        const result = (await h.messages(conv.id)).find((m) => m.role === 'tool')!.result!;
        expect(result).toMatchObject({ callId: 'c1', isError: true, text: vectors.turns.sentences.supersededDecided });
        expect((await h.store.approvals.get(approval.id))!.status).toBe('expired');
        expect(await doneOf(h, conv.id)).toMatchObject({ status: 'completed' });
        // A call nobody had decided keeps the sentence of an undecided one
        const h2 = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS], [END_STOP]] });
        const w2 = await waiting(h2, []);
        await h2.runner.send(w2.conv.id, h2.caller, message('again'));
        await h2.runner.idle(w2.conv.id);
        expect((await h2.messages(w2.conv.id)).find((m) => m.role === 'tool')!.result!.text).toBe(vectors.turns.sentences.superseded);
        expect((await h2.store.approvals.get(w2.approval.id))!.status).toBe('expired');
    });

    it('b: a send that fails after it claimed the slot does not leave the conversation waiting with nothing pending: the decided turn goes on', async () => {
        const h = await harness({ script: [[call('c1', 't_change', { v: '1' }), END_CALLS], [{ type: 'text', delta: 'ok' }, END_STOP]] });
        const { conv, approval } = await waiting(h, []);
        const gate = hold(h.store.usage, 'sumBillable');
        const sending = failure(h.runner.send(conv.id, h.caller, message('again')));
        await gate.reached;
        // The budget runs out while the send holds the slot
        await h.store.usage.add({ userId: 'u1', conversationId: conv.id, purpose: 'assistant', providerType: 'test', model: 'm', input: 5_000_000, output: 0, cacheRead: 0, cacheWrite: 0, at: new Date().toISOString() });
        await h.runner.decide(conv.id, approval.id, h.caller, { decision: 'approve' });
        gate.release();
        expect(await sending).toMatchObject({ code: 'budget_user', status: 429 });
        await h.runner.idle(conv.id);
        const status = (await h.store.conversations.get(conv.id))!.status;
        expect(status).toBe('idle');
        // The approved call ran (the person decided it), and nothing waits
        expect(h.log.calls.filter((c) => c.tool === 't_change')).toHaveLength(1);
        expect(await h.store.approvals.pending(conv.id)).toEqual([]);
        expect((await h.messages(conv.id)).filter((m) => m.role === 'user')).toHaveLength(1);
    });
});
