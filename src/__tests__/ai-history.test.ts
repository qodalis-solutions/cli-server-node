/** History fitting (spec 4.7) and the title of a conversation (4.3 step 6): the pure step, then the turn that uses it. */
import { afterEach, describe, expect, it } from 'vitest';
import { fitHistory, toModelMessages } from '../../plugins/ai/history';
import { AiProviderError, type AiChatEvent, type AiChatRequest, type AiStoredMessage } from '../../plugins/ai/model';
import { aiHarness, type Harness, type HarnessOptions } from './ai-test-helpers';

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
const text = (t: string): AiChatEvent => ({ type: 'text', delta: t });
const caps = (over: Record<string, unknown> = {}) => ({ tools: true, parallelTools: true, streaming: true, images: false, files: false, reasoning: false, structuredOutput: false, promptCaching: false, contextWindow: 1000, maxOutput: 100, ...over });
const SMALL_WINDOW = { models: [{ id: 'test-model', capabilities: caps(), listed: 'manual' as const }] };

let index = 0;
const user = (t: string): AiStoredMessage => ({ id: `m${index}`, conversationId: 'c', index: index++, role: 'user', parts: [{ kind: 'text', text: t }], createdAt: '2026-01-01T00:00:00.000Z' });
const assistant = (t: string, calls: Array<{ callId: string; name: string }> = []): AiStoredMessage => ({
    id: `m${index}`, conversationId: 'c', index: index++, role: 'assistant', createdAt: '2026-01-01T00:00:00.000Z',
    parts: [{ kind: 'text', text: t }, ...calls.map((c) => ({ kind: 'tool-call' as const, callId: c.callId, name: c.name, args: {} }))],
});
const result = (callId: string, t: string): AiStoredMessage => ({ id: `m${index}`, conversationId: 'c', index: index++, role: 'tool', parts: [], result: { callId, text: t, isError: false, truncated: false }, createdAt: '2026-01-01T00:00:00.000Z' });
const long = (n: number, c = 'x') => c.repeat(n * 4);

/** Four turns of about 300 tokens each; the second has a tool call and its result. */
function conversation(): AiStoredMessage[] {
    index = 0;
    return [
        user(long(100, 'a')), assistant(long(200, 'A')),
        user(long(50, 'b')), assistant(long(50, 'B'), [{ callId: 'k1', name: 't_read' }]), result('k1', long(100, 'R')), assistant(long(100, 'C')),
        user(long(100, 'c')), assistant(long(200, 'D')),
        user(long(100, 'd')), assistant(long(200, 'E')),
    ];
}

describe('fitHistory', () => {
    it('under 70% of the window the messages pass unchanged and nothing is summarised', async () => {
        const messages = conversation();
        let called = 0;
        const out = await fitHistory({ messages, contextWindow: 10_000, summarise: async () => (called++, 'S') });
        expect(called).toBe(0);
        expect(out.summary).toBeUndefined();
        expect(out.summaryUpTo).toBeUndefined();
        expect(out.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    });

    it('over it the oldest whole turns become one summary message and summaryUpTo advances; a tool call is never parted from its result', async () => {
        const messages = conversation();
        const seen: string[] = [];
        const out = await fitHistory({ messages, contextWindow: 1000, summarise: async (t) => (seen.push(t), 'THE SUMMARY') });
        expect(seen).toHaveLength(1);
        expect(out.summary).toBe('THE SUMMARY');
        // every kept message index is above summaryUpTo, and the cut is just before a user message
        expect(out.summaryUpTo).toBeGreaterThanOrEqual(1);
        expect(messages[out.summaryUpTo! + 1].role).toBe('user');
        const kept = messages.filter((m) => m.index > out.summaryUpTo!);
        expect(out.messages).toHaveLength(kept.length);
        // the summary is in the first message, a user message, before the person's own words
        const first = out.messages[0] as { role: string; parts: Array<{ kind: string; text: string }> };
        expect(first.role).toBe('user');
        expect(first.parts[0].text).toContain('THE SUMMARY');
        // the summarised transcript has the oldest turn and not the newest
        expect(seen[0]).toContain('aaaa');
        expect(seen[0]).not.toContain('dddd');
        // no result without its call, no call without its result
        const callIds = out.messages.flatMap((m) => (m.role === 'assistant' ? m.parts.filter((p) => p.kind === 'tool-call').map((p) => (p as { callId: string }).callId) : []));
        const resultIds = out.messages.flatMap((m) => (m.role === 'tool' ? [m.callId] : []));
        expect(callIds.sort()).toEqual(resultIds.sort());
        // the newest turn is always kept whole
        expect(out.messages.at(-1)!.role).toBe('assistant');
    });

    it('a tool call turn is summarised whole or kept whole, whichever cut is chosen', async () => {
        for (const window of [700, 900, 1200, 1500]) {
            const out = await fitHistory({ messages: conversation(), contextWindow: window, summarise: async () => 'S' });
            const calls = out.messages.filter((m) => m.role === 'assistant').flatMap((m) => (m.role === 'assistant' ? m.parts.filter((p) => p.kind === 'tool-call') : []));
            const results = out.messages.filter((m) => m.role === 'tool');
            expect(calls.length).toBe(results.length);
        }
    });

    it('an earlier summary stays in front when under the limit, and is summarised again with the new turns when over', async () => {
        const messages = conversation();
        const quiet = await fitHistory({ messages, summary: 'EARLIER', summaryUpTo: 5, contextWindow: 100_000, summarise: async () => 'never' });
        expect(quiet.summary).toBe('EARLIER');
        expect(quiet.summaryUpTo).toBe(5);
        expect(quiet.messages).toHaveLength(4);
        expect((quiet.messages[0] as { parts: Array<{ text: string }> }).parts[0].text).toContain('EARLIER');
        let transcript = '';
        const loud = await fitHistory({ messages, summary: 'EARLIER', summaryUpTo: 1, contextWindow: 600, summarise: async (t) => ((transcript = t), 'LATER') });
        expect(transcript).toContain('EARLIER');
        expect(loud.summary).toBe('LATER');
        expect(loud.summaryUpTo!).toBeGreaterThan(1);
    });

    it('a single huge turn cannot be cut: nothing is summarised', async () => {
        index = 0;
        const one = [user(long(2000)), assistant(long(10))];
        let called = 0;
        const out = await fitHistory({ messages: one, contextWindow: 1000, summarise: async () => (called++, 'S') });
        expect(called).toBe(0);
        expect(out.messages).toHaveLength(2);
    });
});

describe('the turn: summary, context_too_long and the title', () => {
    const history = async (h: Harness, id: string) => {
        index = 0;
        for (const m of conversation()) await h.store.messages.append({ ...m, conversationId: id });
    };

    it('over 70% of the window a summary made with the small model replaces the oldest turns for the request, and is stored with summaryUpTo', async () => {
        const h = await harness({ settings: SMALL_WINDOW, completion: true, script: [[text('THE SUMMARY'), { type: 'usage', input: 5, output: 5 }, END_STOP], [text('answer'), END_STOP]] });
        const conv = await h.conversation({ title: 'Named already' });
        await history(h, conv.id);
        await h.runner.send(conv.id, h.caller, { text: 'next' });
        await h.runner.idle(conv.id);
        const requests = (h.provider as unknown as { requests: AiChatRequest[] }).requests;
        expect(requests).toHaveLength(2);
        const main = requests[1].messages[0] as { parts: Array<{ text: string }> };
        expect(main.parts[0].text).toContain('THE SUMMARY');
        const stored = await h.store.conversations.get(conv.id);
        expect(stored?.summary).toBe('THE SUMMARY');
        expect(stored?.summaryUpTo).toBeGreaterThanOrEqual(1);
        // nothing is deleted: the person still sees every message
        expect((await h.messages(conv.id)).length).toBe(10 + 2);
        const rows = await h.store.usage.byDayModel('u1', '2000-01-01', '2100-01-01');
        expect(rows.length).toBeGreaterThan(0);
        const purposes = (h.usageRows ?? (() => []))().map((r) => r.purpose);
        expect(purposes).toContain('summary');
    });

    it('context_too_long from the provider triggers the same step once and the call is made again; a second one ends the turn with that code', async () => {
        const tooLong = new AiProviderError('context_too_long', 'too long');
        const h = await harness({ completion: true, script: [tooLong, [text('A SUMMARY'), END_STOP], [text('fine'), END_STOP]] });
        const conv = await h.conversation();
        await history(h, conv.id);
        await h.runner.send(conv.id, h.caller, { text: 'next' });
        await h.runner.idle(conv.id);
        expect([...(await h.events(conv.id))].reverse().find((e) => e.type === 'done')?.data).toEqual({ status: 'completed' });
        expect((await h.store.conversations.get(conv.id))?.summary).toBe('A SUMMARY');

        const twice = await harness({ completion: true, script: [tooLong, [text('S'), END_STOP], tooLong] });
        const conv2 = await twice.conversation();
        await history(twice, conv2.id);
        await twice.runner.send(conv2.id, twice.caller, { text: 'next' });
        await twice.runner.idle(conv2.id);
        const done = [...(await twice.events(conv2.id))].reverse().find((e) => e.type === 'done')?.data as { status: string; code?: string };
        expect(done).toMatchObject({ status: 'error', code: 'context_too_long' });
        expect((twice.provider as unknown as { requests: unknown[] }).requests).toHaveLength(3);
    });

    it('the first completed turn makes a title with the small model: a title event, the stored title and a usage row with purpose title; later turns make none', async () => {
        const h = await harness({
            completion: true,
            settings: { smallModel: 'test-model' },
            script: [[text('Sure, here is how.'), END_STOP], [text('"Cleaning old flows"'), { type: 'usage', input: 3, output: 2 }, END_STOP], [text('more'), END_STOP]],
        });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, { text: 'how do I clean up old flows?' });
        await h.runner.idle(conv.id);
        const events = await h.events(conv.id);
        expect(events.find((e) => e.type === 'title')?.data).toEqual({ title: 'Cleaning old flows' });
        expect((await h.store.conversations.get(conv.id))?.title).toBe('Cleaning old flows');
        expect(h.usageRows!().some((r) => r.purpose === 'title' && r.userId === 'u1')).toBe(true);
        await h.runner.send(conv.id, h.caller, { text: 'and again' });
        await h.runner.idle(conv.id);
        expect((await h.events(conv.id)).filter((e) => e.type === 'title')).toHaveLength(1);
        expect((h.provider as unknown as { requests: unknown[] }).requests).toHaveLength(3);
    });

    it('a title that cannot be made leaves the turn completed and the conversation untitled', async () => {
        const h = await harness({ completion: true, script: [[text('ok'), END_STOP], new AiProviderError('unavailable', 'down'), new AiProviderError('unavailable', 'down'), new AiProviderError('unavailable', 'down')] });
        const conv = await h.conversation();
        await h.runner.send(conv.id, h.caller, { text: 'hi' });
        await h.runner.idle(conv.id);
        expect([...(await h.events(conv.id))].reverse().find((e) => e.type === 'done')?.data).toEqual({ status: 'completed' });
        expect((await h.store.conversations.get(conv.id))?.title).toBe('');
    });
});

describe('tool results sent to the model are compact JSON', () => {
    const withResult = (text: string, structured?: unknown): AiStoredMessage => ({ ...result('c1', text), result: { callId: 'c1', text, ...(structured !== undefined ? { structured } : {}), isError: false, truncated: false } });
    const sent = (m: AiStoredMessage) => (toModelMessages([m])[0] as { text: string }).text;

    it('structured data printed with indentation goes compact; the stored message is unchanged', () => {
        const data = { items: [{ id: 1, name: 'a' }], total: 1 };
        const stored = withResult(JSON.stringify(data, null, 2), data);
        expect(sent(stored)).toBe('{"items":[{"id":1,"name":"a"}],"total":1}');
        expect(stored.result!.text).toContain('\n');
    });

    it('a text that is JSON with a line break after the first bracket goes compact when there is no structured data', () => {
        expect(sent(withResult('[\n  1,\n  2\n]'))).toBe('[1,2]');
        expect(sent(withResult('{\n  "a": 1\n}'))).toBe('{"a":1}');
    });

    it('a text with a number that JSON.parse and JSON.stringify would change is sent as it is', () => {
        const big = '{\n  "id": 12345678901234567890,\n  "n": 1\n}';
        expect(sent(withResult(big))).toBe(big);
        const float = '{\n  "price": 1.0,\n  "e": 1e3\n}';
        expect(sent(withResult(float))).toBe(float);
        const escaped = '{\n  "a": "\\u00e9"\n}';
        expect(sent(withResult(escaped))).toBe(escaped);
        // an unchanged number of any size that survives goes compact; so does other indentation
        expect(sent(withResult('{\n    "id": 9007199254740991,\n    "t": "a b"\n}'))).toBe('{"id":9007199254740991,"t":"a b"}');
        // structured data whose printed text was written by hand with a number that does not survive
        const data = JSON.parse('{"id": 1}');
        expect(sent(withResult(JSON.stringify(data, null, 2), data))).toBe('{"id":1}');
    });

    it('other texts, text that differs from the structured data and invalid JSON are unchanged', () => {
        expect(sent(withResult('plain text'))).toBe('plain text');
        expect(sent(withResult('[1, 2]'))).toBe('[1, 2]');
        expect(sent(withResult('Found 1 item', { a: 1 }))).toBe('Found 1 item');
        expect(sent(withResult('{\n  broken'))).toBe('{\n  broken');
    });
});
