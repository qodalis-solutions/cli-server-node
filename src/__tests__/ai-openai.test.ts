/**
 * The OpenAI-compatible provider (task A10): the translation cases of the shared vectors (`providers.openai`, built from the documentation, no network),
 * the HTTP side with an injected fetch (headers, Azure, errors, models, a model without streaming, the tester) and the entry point.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import type { QdResolvedConnection } from '@qodalis/server-abstractions';
import { AiProviderError, type AiChatEvent, type AiChatRequest } from '../../plugins/ai/model';
import { AiService } from '../../plugins/ai/service';
import { AI_SERVICE } from '../../plugins/ai/model';
import * as aiEntry from '../../plugins/ai/plugin';
import { fromOpenAiResponse, fromOpenAiStream, openAiProvider, toOpenAiBody } from '../../plugins/ai-openai/provider';
import { modelCapabilities, openAiCapabilities } from '../../plugins/ai-openai/models';
import * as openAiEntry from '../../plugins/ai-openai/plugin';
import { createQdServer } from '../create-qd-server';
import { expectedQodalisBlock } from '../../scripts/sync-plugin-config';

const ROOT = resolve(__dirname, '..', '..');
const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json'), 'utf8')).providers.openai;
const KEY = 'sk-proj-TEST-SECRET-KEY-0123456789abcdef';

const connection = (settings: Record<string, unknown> = {}): QdResolvedConnection => ({ name: 'gpt', type: 'openai', kind: 'ai', settings: { apiKey: KEY, ...settings } as never });

async function* linesOf(lines: string[]): AsyncGenerator<string> {
    for (const line of lines) yield line;
}

async function collect(stream: AsyncIterable<AiChatEvent>): Promise<{ events: AiChatEvent[]; error?: unknown }> {
    const events: AiChatEvent[] = [];
    try {
        for await (const e of stream) events.push(e);
    } catch (error) {
        return { events, error };
    }
    return { events };
}

interface Call {
    url: string;
    init: RequestInit;
    body: any;
}

/** A fetch that answers from a queue and keeps what it was asked. */
function fakeFetch(...answers: Array<Response | Error | ((call: Call) => Response)>): typeof fetch & { calls: Call[] } {
    const calls: Call[] = [];
    const queue = [...answers];
    const f = (async (url: string | URL | Request, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        const call = { url: String(url), init: init ?? {}, body };
        calls.push(call);
        const next = queue.shift();
        if (next === undefined) throw new Error('no answer queued');
        if (next instanceof Error) throw next;
        return typeof next === 'function' ? next(call) : next;
    }) as typeof fetch & { calls: Call[] };
    f.calls = calls;
    return f;
}

const sseResponse = (lines: string[]): Response => new Response(lines.join('\n') + '\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
const request = (extra: Partial<AiChatRequest> = {}): AiChatRequest => ({ model: 'gpt-6.2-sol', system: 'sys', messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }], tools: [], maxOutputTokens: 100, ...extra });
const headersOf = (call: Call): Record<string, string> => call.init.headers as Record<string, string>;

describe('vectors: the request body', () => {
    for (const c of vectors.requestCases) {
        it(c.name, () => {
            expect(c.source).toBe('documentation');
            expect(toOpenAiBody(c.request)).toEqual(c.body);
        });
    }

    it('does not change the request it is given', () => {
        for (const c of vectors.requestCases) {
            const before = JSON.stringify(c.request);
            toOpenAiBody(c.request);
            expect(JSON.stringify(c.request)).toBe(before);
        }
    });

    it('no message of any request case is empty, and every tool message follows the assistant message that made its call', () => {
        for (const c of vectors.requestCases) {
            const messages = toOpenAiBody(c.request).messages as any[];
            const open = new Set<string>();
            let last: any;
            for (const m of messages) {
                if (m.role === 'tool') {
                    expect(open.has(m.tool_call_id)).toBe(true);
                    open.delete(m.tool_call_id);
                    expect(String(m.content).length).toBeGreaterThan(0);
                } else {
                    expect(open.size).toBe(0);
                    if (m.role === 'assistant') {
                        expect(m.content || m.tool_calls?.length).toBeTruthy();
                        for (const t of m.tool_calls ?? []) open.add(t.id);
                    } else {
                        expect(Array.isArray(m.content) ? m.content.length : String(m.content).length).toBeGreaterThan(0);
                    }
                }
                last = m;
            }
            expect(last).toBeDefined();
        }
    });

    it('refuses a file type it cannot send, naming files', () => {
        const bad = request({ messages: [{ role: 'user', parts: [{ kind: 'file', name: 'a.zip', mediaType: 'application/zip', data: 'UEs=' }] }] });
        expect(() => toOpenAiBody(bad)).toThrowError(/files|zip/);
    });

    it('sends max_completion_tokens, never max_tokens, and no stream options for a body of a whole answer', () => {
        const body = toOpenAiBody(request(), { stream: false });
        expect(body.max_completion_tokens).toBe(100);
        expect(body.max_tokens).toBeUndefined();
        expect(body.stream).toBeUndefined();
        expect(body.stream_options).toBeUndefined();
    });
});

describe('a step that had only reasoning (what the empty-step retry stores)', () => {
    it('the assistant message with no text and no call is left out of the request: no empty assistant message is sent', () => {
        const body = toOpenAiBody(request({ messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }, { role: 'assistant', parts: [{ kind: 'reasoning', text: 'thinking about it' }], providerData: { type: 'openai', data: { reasoning: 'x' } } }, { role: 'user', parts: [{ kind: 'text', text: 'Your last step had no answer and no tool call. If the tool you need is not in your list, call tools_search with its name now. Otherwise call the tool, or write the answer for the person.' }] }] })) as { messages: Array<{ role: string; content?: unknown }> };
        expect(body.messages.map((m) => m.role)).toEqual(['system', 'user', 'user']);
        for (const m of body.messages) expect(m.content).toBeTruthy();
    });
});

describe('vectors: the stream', () => {
    for (const c of vectors.streamCases) {
        it(c.name, async () => {
            expect(c.source).toBe('documentation');
            const { events, error } = await collect(fromOpenAiStream(linesOf(c.lines)));
            expect(events).toEqual(c.events);
            if (c.error) {
                expect(error).toBeInstanceOf(AiProviderError);
                expect((error as AiProviderError).code).toBe(c.error.code);
            } else {
                expect(error).toBeUndefined();
            }
        });
    }

    it('accepts carriage returns at the line ends', async () => {
        const c = vectors.streamCases[0];
        const { events } = await collect(fromOpenAiStream(linesOf(c.lines.map((l: string) => l + '\r'))));
        expect(events).toEqual(c.events);
    });
});

describe('vectors: a whole answer', () => {
    for (const c of vectors.responseCases) {
        it(c.name, () => {
            expect(c.source).toBe('documentation');
            expect(fromOpenAiResponse(c.response)).toEqual(c.events);
        });
    }

    it('an answer without choices is unavailable', () => {
        expect(() => fromOpenAiResponse({ id: 'x', choices: [] })).toThrowError(AiProviderError);
    });
});

describe('vectors: errors', () => {
    for (const c of vectors.errorCases) {
        it(c.name, async () => {
            expect(c.source).toBe('documentation');
            const fetchImpl = fakeFetch(new Response(c.body, { status: c.status, headers: c.headers }));
            const { events, error } = await collect(openAiProvider({ fetch: fetchImpl }).chat(request(), connection(), new AbortController().signal));
            expect(events).toEqual([]);
            expect(error).toBeInstanceOf(AiProviderError);
            expect((error as AiProviderError).code).toBe(c.code);
            expect((error as AiProviderError).retryAfterMs).toBe(c.retryAfterMs);
        });
    }

    for (const c of vectors.networkCases) {
        it(c.name, async () => {
            const fetchImpl = fakeFetch(new TypeError(`fetch failed: could not reach https://api.openai.com with ${KEY}`));
            const { error } = await collect(openAiProvider({ fetch: fetchImpl }).chat(request(), connection(), new AbortController().signal));
            expect(error).toBeInstanceOf(AiProviderError);
            expect((error as AiProviderError).code).toBe(c.code);
            expect((error as Error).message).not.toContain(KEY);
        });
    }

    it('an abort stops the stream without an error', async () => {
        const ctl = new AbortController();
        const fetchImpl = fakeFetch(() => {
            ctl.abort();
            throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
        });
        const { events, error } = await collect(openAiProvider({ fetch: fetchImpl }).chat(request(), connection(), ctl.signal));
        expect(events).toEqual([]);
        expect(error).toBeUndefined();
    });

    it('an abort in the middle of the body closes the request: the reader is cancelled and no error is thrown', async () => {
        const ctl = new AbortController();
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode(vectors.streamCases[0].lines[0] + '\n\n' + vectors.streamCases[0].lines[2] + '\n\n'));
            },
            cancel() {
                cancelled = true;
            },
        });
        const events: AiChatEvent[] = [];
        const run = (async () => {
            for await (const e of openAiProvider({ fetch: fakeFetch(new Response(stream, { status: 200 })) }).chat(request(), connection(), ctl.signal)) {
                events.push(e);
                ctl.abort();
            }
        })();
        await run;
        expect(events).toEqual([{ type: 'text', delta: 'Hello' }]);
        expect(cancelled).toBe(true);
    });

    it('the key appears in no thrown message, even when the API (or a custom baseUrl) echoes it', async () => {
        const body = JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}`, type: 'invalid_request_error', param: null, code: 'invalid_api_key' } });
        for (const settings of [{}, { baseUrl: 'http://gateway.local/v1' }]) {
            const { error } = await collect(openAiProvider({ fetch: fakeFetch(new Response(body, { status: 401 })) }).chat(request(), connection(settings), new AbortController().signal));
            expect((error as Error).message).not.toContain(KEY);
            expect((error as Error).message).not.toContain('TEST-SECRET');
            expect(JSON.stringify(error)).not.toContain(KEY);
        }
    });

    it('a key shaped like an OpenAI key is scrubbed even when it is not the connection’s own', async () => {
        const body = JSON.stringify({ error: { message: 'bad key sk-proj-OTHERKEY1234567890abcdef', type: 'invalid_request_error', code: 'invalid_api_key' } });
        const { error } = await collect(openAiProvider({ fetch: fakeFetch(new Response(body, { status: 401 })) }).chat(request(), connection(), new AbortController().signal));
        expect((error as Error).message).not.toContain('OTHERKEY');
    });

    it('a key in an error object of the stream is scrubbed too', async () => {
        const lines = ['data: ' + JSON.stringify({ error: { message: `trouble with ${KEY}`, type: 'server_error', code: null } }), ''];
        const { error } = await collect(openAiProvider({ fetch: fakeFetch(sseResponse(lines)) }).chat(request(), connection(), new AbortController().signal));
        expect((error as AiProviderError).code).toBe('unavailable');
        expect((error as Error).message).not.toContain(KEY);
    });

    it('a connection without a key sends no Authorization header (a local endpoint) but a key is required for the OpenAI address', async () => {
        const fetchImpl = fakeFetch(sseResponse(vectors.streamCases[0].lines));
        await collect(openAiProvider({ fetch: fetchImpl }).chat(request(), connection({ apiKey: '', baseUrl: 'http://localhost:1234/v1' }), new AbortController().signal));
        expect(headersOf(fetchImpl.calls[0]).authorization ?? headersOf(fetchImpl.calls[0]).Authorization).toBeUndefined();
        const none = fakeFetch();
        const { error } = await collect(openAiProvider({ fetch: none }).chat(request(), connection({ apiKey: '' }), new AbortController().signal));
        expect((error as AiProviderError).code).toBe('auth');
        expect(none.calls).toHaveLength(0);
    });
});

describe('chat over HTTP', () => {
    const lines = vectors.streamCases[0].lines as string[];

    it('POSTs {baseUrl}/chat/completions with a Bearer key, the body of toOpenAiBody and streams the events', async () => {
        const fetchImpl = fakeFetch(sseResponse(lines));
        const req = request({ system: 'be brief' });
        const { events, error } = await collect(openAiProvider({ fetch: fetchImpl }).chat(req, connection(), new AbortController().signal));
        expect(error).toBeUndefined();
        expect(events).toEqual(vectors.streamCases[0].events);
        const [call] = fetchImpl.calls;
        expect(call.url).toBe('https://api.openai.com/v1/chat/completions');
        expect(call.init.method).toBe('POST');
        expect(headersOf(call).authorization).toBe(`Bearer ${KEY}`);
        expect(headersOf(call)['content-type']).toBe('application/json');
        expect(headersOf(call)['api-key']).toBeUndefined();
        expect(headersOf(call)['openai-organization']).toBeUndefined();
        expect(call.body).toEqual(toOpenAiBody(req));
        expect(call.body.stream).toBe(true);
        expect(call.body.stream_options).toEqual({ include_usage: true });
        expect(call.init.signal).toBeDefined();
    });

    it('baseUrl: a trailing slash is tolerated, empty is the OpenAI address, a path is kept as it is', async () => {
        for (const [baseUrl, url] of [
            ['http://gateway.local:8080/v1/', 'http://gateway.local:8080/v1/chat/completions'],
            ['http://gateway.local/proxy', 'http://gateway.local/proxy/chat/completions'],
            ['', 'https://api.openai.com/v1/chat/completions'],
        ]) {
            const fetchImpl = fakeFetch(sseResponse(lines));
            await collect(openAiProvider({ fetch: fetchImpl }).chat(request(), connection({ baseUrl }), new AbortController().signal));
            expect(fetchImpl.calls[0].url).toBe(url);
        }
    });

    it('organization sets the OpenAI-Organization header', async () => {
        const fetchImpl = fakeFetch(sseResponse(lines));
        await collect(openAiProvider({ fetch: fetchImpl }).chat(request(), connection({ organization: ' org-abc123 ' }), new AbortController().signal));
        expect(headersOf(fetchImpl.calls[0])['openai-organization']).toBe('org-abc123');
        expect(headersOf(fetchImpl.calls[0]).authorization).toBe(`Bearer ${KEY}`);
    });

    it('apiVersion (Azure OpenAI): ?api-version= in the URL and the key in the api-key header, not Authorization', async () => {
        const fetchImpl = fakeFetch(sseResponse(lines));
        const azure = connection({ baseUrl: 'https://res.openai.azure.com/openai/deployments/my-gpt', apiVersion: '2024-10-21' });
        await collect(openAiProvider({ fetch: fetchImpl }).chat(request(), azure, new AbortController().signal));
        const [call] = fetchImpl.calls;
        expect(call.url).toBe('https://res.openai.azure.com/openai/deployments/my-gpt/chat/completions?api-version=2024-10-21');
        expect(headersOf(call)['api-key']).toBe(KEY);
        expect(headersOf(call).authorization).toBeUndefined();
    });

    it('works on a body that arrives in odd chunks (a line cut in two)', async () => {
        const bytes = new TextEncoder().encode(lines.join('\n') + '\n');
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
                controller.close();
            },
        });
        const { events } = await collect(openAiProvider({ fetch: fakeFetch(new Response(stream, { status: 200 })) }).chat(request(), connection(), new AbortController().signal));
        expect(events).toEqual(vectors.streamCases[0].events);
    });

    it('a multi-byte character cut between two chunks survives', async () => {
        const text = ['data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'a×b' }, finish_reason: null }] }), '', 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }), '', 'data: [DONE]', ''].join('\n');
        const bytes = new TextEncoder().encode(text);
        const at = new TextEncoder().encode(text.slice(0, text.indexOf('×'))).length + 1; // between the two bytes of ×
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(bytes.slice(0, at));
                controller.enqueue(bytes.slice(at));
                controller.close();
            },
        });
        const { events } = await collect(openAiProvider({ fetch: fakeFetch(new Response(stream, { status: 200 })) }).chat(request(), connection(), new AbortController().signal));
        expect(events[0]).toEqual({ type: 'text', delta: 'a×b' });
    });

    it('yields the first events before the body is complete (the stream is not buffered)', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
                controller.enqueue(enc.encode(lines[0] + '\n\n' + lines[2] + '\n\n'));
                await gate;
                controller.enqueue(enc.encode(lines.slice(3).join('\n') + '\n'));
                controller.close();
            },
        });
        const it = openAiProvider({ fetch: fakeFetch(new Response(stream, { status: 200 })) }).chat(request(), connection(), new AbortController().signal)[Symbol.asyncIterator]();
        const first = await it.next();
        expect(first.value).toEqual({ type: 'text', delta: 'Hello' });
        release();
        const rest: AiChatEvent[] = [];
        for (let n = await it.next(); !n.done; n = await it.next()) rest.push(n.value);
        expect(rest.at(-1)).toEqual({ type: 'end', reason: 'stop' });
    });

    it('a model flagged without streaming is called without stream and yields one text event, usage and end', async () => {
        // no model still offered by the API is documented without streaming: the flag mechanism is tested with a fictional row
        const noStream = (id: string) => (id === 'fictional-no-stream' ? { ...modelCapabilities('gpt-4.1')!, streaming: false } : modelCapabilities(id));
        const fetchImpl = fakeFetch(new Response(JSON.stringify(vectors.responseCases[0].response), { status: 200, headers: { 'content-type': 'application/json' } }));
        const { events, error } = await collect(openAiProvider({ fetch: fetchImpl, capabilities: noStream }).chat(request({ model: 'fictional-no-stream' }), connection(), new AbortController().signal));
        expect(error).toBeUndefined();
        expect(events).toEqual(vectors.responseCases[0].events);
        expect(fetchImpl.calls[0].body.stream).toBeUndefined();
        expect(fetchImpl.calls[0].body.stream_options).toBeUndefined();
        expect(headersOf(fetchImpl.calls[0]).accept).toBe('application/json');
    });

    it('an unknown model id works: it is streamed like any other', async () => {
        const fetchImpl = fakeFetch(sseResponse(lines));
        const { events } = await collect(openAiProvider({ fetch: fetchImpl }).chat(request({ model: 'llama3.3:70b' }), connection({ baseUrl: 'http://localhost:11434/v1' }), new AbortController().signal));
        expect(events).toEqual(vectors.streamCases[0].events);
        expect(fetchImpl.calls[0].body.model).toBe('llama3.3:70b');
        expect(fetchImpl.calls[0].body.stream).toBe(true);
    });

    it('a body that is not JSON for a whole answer is unavailable', async () => {
        const { error } = await collect(openAiProvider({ fetch: fakeFetch(new Response('<html>', { status: 200 })), capabilities: (id) => (id === 'fictional-no-stream' ? { ...modelCapabilities('gpt-4.1')!, streaming: false } : undefined) }).chat(request({ model: 'fictional-no-stream' }), connection(), new AbortController().signal));
        expect((error as AiProviderError).code).toBe('unavailable');
    });
});

describe('models', () => {
    const entry = (id: string, extra: Record<string, unknown> = {}) => ({ id, object: 'model', created: 1686935002, owned_by: 'openai', shutdown_date: null, ...extra });
    const list = (data: unknown[]) => new Response(JSON.stringify({ object: 'list', data }), { status: 200 });

    it('merges the API list with the table: known ids get the table, an unknown id gets tools false and listed api, non-chat models are left out', async () => {
        const fetchImpl = fakeFetch(list([entry('gpt-6.2-sol'), entry('gpt-5.4-2026-03-05'), entry('mystery-model-1'), entry('text-embedding-3-small'), entry('gpt-image-2.6-flare'), entry('whisper-1'), entry('old-1', { shutdown_date: '2020-01-01' })]));
        const models = await openAiProvider({ fetch: fetchImpl }).models(connection());
        expect(models.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-5.4-2026-03-05', 'mystery-model-1']);
        const known = models[0];
        expect(known).toMatchObject({ title: 'GPT-6.2 Sol', listed: 'api' });
        expect(known.capabilities).toMatchObject({ tools: true, parallelTools: true, streaming: true, images: true, reasoning: true, structuredOutput: true, contextWindow: 922_000, maxOutput: 128_000 });
        expect(known.capabilities.prices).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, currency: 'USD' });
        expect(models[1].capabilities.contextWindow).toBe(922_000);
        expect(models[2]).toMatchObject({ listed: 'api', capabilities: { tools: false, parallelTools: false, streaming: true, reasoning: false, images: false, promptCaching: false } });
        const [call] = fetchImpl.calls;
        expect(call.url).toBe('https://api.openai.com/v1/models');
        expect(headersOf(call).authorization).toBe(`Bearer ${KEY}`);
    });

    it('Azure: api-version in the query and the api-key header', async () => {
        const fetchImpl = fakeFetch(list([entry('gpt-5.4')]));
        await openAiProvider({ fetch: fetchImpl }).models(connection({ baseUrl: 'https://res.openai.azure.com/openai', apiVersion: '2024-10-21' }));
        expect(fetchImpl.calls[0].url).toBe('https://res.openai.azure.com/openai/models?api-version=2024-10-21');
        expect(headersOf(fetchImpl.calls[0])['api-key']).toBe(KEY);
    });

    it('a dated id matches the table by its prefix', () => {
        expect(modelCapabilities('gpt-5.5-2026-04-23')?.contextWindow).toBe(922_000);
        expect(modelCapabilities('gpt-4o-2024-11-20')?.contextWindow).toBe(111_616);
        expect(modelCapabilities('gpt-5.50')).toBeUndefined();
        expect(modelCapabilities('claude-opus-5-6')).toBeUndefined();
    });

    it('the table: prices and limits are set, the models that cannot call tools through Chat Completions say so', () => {
        const all = openAiCapabilities();
        expect(all.length).toBeGreaterThan(15);
        for (const m of all) {
            expect(m.listed).toBe('table');
            expect(m.capabilities.contextWindow).toBeGreaterThan(0);
            expect(m.capabilities.maxOutput).toBeGreaterThan(0);
            expect(m.capabilities.prices).toMatchObject({ currency: 'USD' });
            expect(m.capabilities.prices!.input).toBeGreaterThan(0);
            if (m.capabilities.prices!.cacheRead !== undefined) expect(m.capabilities.prices!.cacheRead).toBeLessThan(m.capabilities.prices!.input);
        }
        expect(modelCapabilities('gpt-6-astra')!.tools).toBe(false);
        expect(modelCapabilities('gpt-6.1-sol')!.tools).toBe(false);
        expect(modelCapabilities('gpt-6.2-sol')!.tools).toBe(true);
        expect(modelCapabilities('gpt-4.1')!.reasoning).toBe(false);
        // Chat Completions takes tools only with reasoning_effort none on these (model pages gpt-6-sol and gpt-6-luna), not at all on the Terra
        expect(modelCapabilities('gpt-6.1-terra')!.tools).toBe(false);
        expect(modelCapabilities('gpt-6-sol')).toMatchObject({ tools: true, toolsNeedNoReasoning: true });
        expect(modelCapabilities('gpt-6-luna-2026-06-01')).toMatchObject({ tools: true, toolsNeedNoReasoning: true });
        expect(modelCapabilities('gpt-6.2-sol')!.toolsNeedNoReasoning).toBeUndefined();
    });

    it('the table has no model documented as shut down, and the context window is the documented maximum input', () => {
        for (const id of ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'o1', 'o3', 'o3-mini', 'o4-mini', 'gpt-4', 'gpt-4-turbo', 'gpt-3.5-turbo']) expect(modelCapabilities(id)).toBeUndefined();
        expect(modelCapabilities('gpt-6.3-astra')!.contextWindow).toBe(922_000);
        expect(modelCapabilities('gpt-5.4-mini')!.contextWindow).toBe(272_000);
        expect(modelCapabilities('gpt-5.2')!.contextWindow).toBe(272_000);
        expect(modelCapabilities('gpt-4.1')!.contextWindow).toBe(1_047_576 - 32_768);
    });

    it('cache write prices are those of pricing.md for the models that write the cache by default (5.6 and later), none before', () => {
        expect(modelCapabilities('gpt-6.3-astra')!.prices).toMatchObject({ input: 8, cacheWrite: 10 });
        expect(modelCapabilities('gpt-6-luna')!.prices).toMatchObject({ input: 0.1, cacheWrite: 0.125 });
        expect(modelCapabilities('gpt-5.6-sol')!.prices).toMatchObject({ input: 5, cacheWrite: 6.25 });
        expect(modelCapabilities('gpt-5.5')!.prices!.cacheWrite).toBeUndefined();
        for (const m of openAiCapabilities()) if (m.capabilities.prices!.cacheWrite !== undefined) expect(m.capabilities.prices!.cacheWrite).toBeCloseTo(m.capabilities.prices!.input * 1.25, 6);
    });

    it('with no models endpoint (404, a deployment URL of Azure) falls back to the table, listed table', async () => {
        const fetchImpl = fakeFetch(new Response('{"error":{"code":"404","message":"Resource not found"}}', { status: 404 }));
        const models = await openAiProvider({ fetch: fetchImpl }).models(connection({ baseUrl: 'http://gateway.local' }));
        expect(models.length).toBe(openAiCapabilities().length);
        expect(models.every((m) => m.listed === 'table')).toBe(true);
    });

    it('a 401 is thrown as auth and the key is not in it', async () => {
        const fetchImpl = fakeFetch(new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}`, type: 'invalid_request_error', code: 'invalid_api_key' } }), { status: 401 }));
        const error = await openAiProvider({ fetch: fetchImpl }).models(connection()).then(() => undefined, (e) => e);
        expect(error).toBeInstanceOf(AiProviderError);
        expect(error.code).toBe('auth');
        expect(error.message).not.toContain(KEY);
    });

    it('an answer that is not a list is unavailable', async () => {
        const error = await openAiProvider({ fetch: fakeFetch(new Response('{"ok":true}', { status: 200 })) }).models(connection()).then(() => undefined, (e) => e);
        expect(error.code).toBe('unavailable');
    });
});

describe('the entry point', () => {
    const dirs: string[] = [];
    afterEach(() => {
        for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });
    const dataDir = (): string => {
        const base = join(ROOT, 'node_modules', '.cache');
        mkdirSync(base, { recursive: true });
        const dir = mkdtempSync(join(base, 'qd-ai-openai-'));
        dirs.push(dir);
        return dir;
    };
    const manifest = () => JSON.parse(readFileSync(join(ROOT, 'plugins', 'ai-openai', 'package.json'), 'utf8'));

    it('declares requires ai, order 67 after the ai plugin (66) and a current package.json block; the version is the one of the ai plugin', () => {
        expect(openAiEntry.plugin).toMatchObject({ id: 'ai-openai', package: '@qodalis/server-plugin-ai-openai', requires: { ai: '*' } });
        expect(openAiEntry.order).toBe(67);
        expect(openAiEntry.order).toBeGreaterThan(aiEntry.order);
        const pkg = manifest();
        expect(pkg.qodalis).toEqual(expectedQodalisBlock(pkg.qodalis, openAiEntry));
        expect(pkg.qodalis).toMatchObject({ kind: 'server', plugin: 'ai-openai', order: 67, requires: { ai: '*' } });
        expect(pkg.version).toBe(JSON.parse(readFileSync(join(ROOT, 'plugins', 'ai', 'package.json'), 'utf8')).version);
        expect(pkg.name).toBe('@qodalis/server-plugin-ai-openai');
    });

    it('adds the connection type openai (kind ai: apiKey secret, baseUrl url with its default, organization and apiVersion advanced), a tester, and the provider on the ai service', async () => {
        const fetchImpl = fakeFetch(
            new Response(JSON.stringify({ object: 'list', data: [{ id: 'gpt-6.2-sol', object: 'model', created: 1, owned_by: 'openai' }] }), { status: 200 }),
            new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}`, type: 'invalid_request_error', code: 'invalid_api_key' } }), { status: 401 }),
        );
        const cli = createQdServer({
            dataDir: dataDir(),
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addConnectionType({ id: 'ai-test', title: 'Test model', kind: 'ai', fields: [] });
                b.addConnection('main', { type: 'ai-test' });
                b.addPlugin(aiEntry, { connection: 'main', model: 'test-model' });
                b.addPlugin(openAiEntry, { fetch: fetchImpl });
            },
        });
        try {
            await cli.serverPlugins.ready();
            expect(cli.serverPlugins.states().find((s) => s.name === 'ai-openai')!.status).toBe('loaded');
            const type = cli.builder.connections!.types().find((t) => t.id === 'openai')!;
            expect(type).toMatchObject({ kind: 'ai' });
            const fields = Object.fromEntries(type.fields.map((f) => [f.key, f]));
            expect(fields.apiKey).toMatchObject({ type: 'secret' });
            expect(fields.apiKey.validation?.required).not.toBe(true);
            expect(fields.baseUrl).toMatchObject({ type: 'url', endpoint: true, default: 'https://api.openai.com/v1' });
            expect(fields.organization).toMatchObject({ advanced: true });
            expect(fields.apiVersion).toMatchObject({ advanced: true });
            expect(type.fields.map((f) => f.key)).toEqual(['apiKey', 'baseUrl', 'organization', 'apiVersion']);

            const service = cli.builder.pluginServices.get<AiService>(AI_SERVICE)!;
            const provider = service.providers.all().find((p) => p.type === 'openai')!;
            expect(provider).toMatchObject({ type: 'openai', connectionType: 'openai' });

            const ok = await cli.builder.connections!.test({ type: 'openai', settings: { apiKey: KEY } });
            expect(ok.ok).toBe(true);
            expect(ok.message).toMatch(/1 model/);
            const bad = await cli.builder.connections!.test({ type: 'openai', settings: { apiKey: KEY } });
            expect(bad.ok).toBe(false);
            expect(bad.message).toMatch(/rejected|401|auth|key/i);
            expect(JSON.stringify(bad)).not.toContain(KEY);
        } finally {
            await cli.restart?.shutdown?.().catch(() => undefined);
            cli.copies.stop();
            await cli.eventBus.stop();
            await cli.cache.stop();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        }
    });

    it('without the ai plugin it does not load (requires)', async () => {
        const cli = createQdServer({
            dataDir: dataDir(),
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addPlugin(openAiEntry);
            },
        });
        try {
            await cli.serverPlugins.ready();
            expect(cli.serverPlugins.states().find((s) => s.name === 'ai-openai')!.status).not.toBe('loaded');
        } finally {
            await cli.restart?.shutdown?.().catch(() => undefined);
            cli.copies.stop();
            await cli.eventBus.stop();
            await cli.cache.stop();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        }
    });
});
