/**
 * The Ollama provider (task A11): the translation cases of the shared vectors (`providers.ollama`, built from the documentation, no network), the HTTP side
 * with an injected fetch (headers, the models list, `show`, the context size sent, errors, the stream not buffered, abort, the tester) and the entry point.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import type { QdResolvedConnection } from '@qodalis/server-abstractions';
import { AiProviderError, AI_SERVICE, type AiChatEvent, type AiChatRequest } from '../../plugins/ai/model';
import { AiService } from '../../plugins/ai/service';
import * as aiEntry from '../../plugins/ai/plugin';
import { fromOllamaStream, modelFromShow, ollamaProvider, thinkFor, toOllamaBody } from '../../plugins/ai-ollama/provider';
import { tableCapabilities } from '../../plugins/ai-ollama/models';
import * as ollamaEntry from '../../plugins/ai-ollama/plugin';
import { createQdServer } from '../create-qd-server';
import { expectedQodalisBlock } from '../../scripts/sync-plugin-config';

const ROOT = resolve(__dirname, '..', '..');
const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json'), 'utf8')).providers.ollama;
const KEY = 'ollama-TEST-SECRET-KEY-0123456789abcdef';
const BASE = 'http://localhost:11434';

const connection = (settings: Record<string, unknown> = {}): QdResolvedConnection => ({ name: 'local', type: 'ollama', kind: 'ai', settings: { ...settings } as never });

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

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const ndjson = (lines: string[]): Response => new Response(lines.join('\n') + '\n', { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
const request = (extra: Partial<AiChatRequest> = {}): AiChatRequest => ({ model: 'llama3.2', system: 'sys', messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }], tools: [], maxOutputTokens: 100, ...extra });
const headersOf = (call: Call): Record<string, string> => call.init.headers as Record<string, string>;
const showCase = vectors.capabilityCases[1]; // llama3.1:8b: tools, context 131072 (32768 sent)
const SHOW = showCase.show;
const textLines = vectors.streamCases[0].lines as string[];

describe('a step that had only reasoning (what the empty-step retry stores)', () => {
    it('the assistant message with no text and no call is left out of the request, its thinking with it: no empty assistant message is sent', () => {
        const body = toOllamaBody(request({ messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }, { role: 'assistant', parts: [{ kind: 'reasoning', text: 'thinking about it' }], providerData: { type: 'ollama', data: { thinking: 'thinking about it' } } }, { role: 'user', parts: [{ kind: 'text', text: 'Your last step had no answer and no tool call. If the tool you need is not in your list, call tools_search with its name now. Otherwise call the tool, or write the answer for the person.' }] }] }), {}) as { messages: Array<{ role: string; content?: unknown }> };
        expect(body.messages.map((m) => m.role)).toEqual(['system', 'user', 'user']);
        for (const m of body.messages) expect(m.content).toBeTruthy();
    });
});

describe('vectors: the request body', () => {
    for (const c of vectors.requestCases) {
        it(c.name, () => {
            expect(c.source).toBe('documentation');
            expect(toOllamaBody(c.request, c.options)).toEqual(c.body);
        });
    }

    it('does not change the request it is given', () => {
        for (const c of vectors.requestCases) {
            const before = JSON.stringify(c.request);
            toOllamaBody(c.request, c.options);
            expect(JSON.stringify(c.request)).toBe(before);
        }
    });

    it('no message of any request case is empty, and every tool message follows the assistant message that made its call and names the tool of one of its calls', () => {
        for (const c of vectors.requestCases) {
            const messages = toOllamaBody(c.request, c.options).messages as any[];
            let open: string[] = [];
            for (const m of messages) {
                if (m.role === 'tool') {
                    expect(open.length).toBeGreaterThan(0);
                    expect(m.tool_name).toBe(open.shift());
                    expect(String(m.content).length).toBeGreaterThan(0);
                } else {
                    expect(open).toEqual([]);
                    if (m.role === 'assistant') {
                        expect(m.content || m.tool_calls?.length).toBeTruthy();
                        open = (m.tool_calls ?? []).map((t: any) => t.function.name);
                    } else {
                        expect(String(m.content).length > 0 || m.images?.length > 0).toBe(true);
                    }
                }
            }
            expect(open).toEqual([]);
        }
    });

    it('refuses a file type it cannot send, naming files', () => {
        const bad = request({ messages: [{ role: 'user', parts: [{ kind: 'file', name: 'a.pdf', mediaType: 'application/pdf', data: 'JVBERg==' }] }] });
        expect(() => toOllamaBody(bad, { numCtx: 8192 })).toThrowError(/files|pdf/i);
    });
});

describe('vectors: the stream', () => {
    for (const c of vectors.streamCases) {
        it(c.name, async () => {
            expect(c.source).toBe('documentation');
            const { events, error } = await collect(fromOllamaStream(linesOf(c.lines)));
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
        const { events } = await collect(fromOllamaStream(linesOf(c.lines.map((l: string) => l + '\r'))));
        expect(events).toEqual(c.events);
    });

    it('two parallel calls to the same tool get two different ids, always the same ones for the same response', async () => {
        const c = vectors.streamCases[3];
        for (let n = 0; n < 2; n++) {
            const { events } = await collect(fromOllamaStream(linesOf(c.lines)));
            const ids = events.filter((e) => e.type === 'tool-call').map((e: any) => e.callId);
            expect(ids).toEqual(['call_0', 'call_1', 'call_2']);
        }
    });
});

describe('vectors: capabilities from show', () => {
    for (const c of vectors.capabilityCases) {
        it(c.name, () => {
            expect(c.source).toBe('documentation');
            const model = modelFromShow(c.tag, c.show, c.settings);
            expect(model.chat).toBe(c.chat);
            expect(model.numCtx).toBe(c.numCtx);
            expect(model.sendNumCtx).toBe(c.sendNumCtx);
            expect(model.info).toEqual({ id: c.tag.name, title: c.tag.name, listed: c.listed, capabilities: c.capabilities });
            expect(model.info.capabilities.prices).toBeUndefined();
            expect(model.thinking ?? null).toEqual(c.thinking);
            for (const effort of ['off', 'low', 'medium', 'high'] as const) expect(thinkFor(effort, model) ?? null).toBe(c.think[effort]);
            expect(thinkFor(undefined, model)).toBeUndefined();
        });
    }

    it('when show lists capabilities, tools are true only when it says tools (the table is not asked)', () => {
        for (const c of vectors.capabilityCases.filter((x: any) => Array.isArray(x.show?.capabilities))) {
            expect(modelFromShow(c.tag, c.show, c.settings).info.capabilities.tools).toBe(c.show.capabilities.includes('tools'));
            expect(modelFromShow(c.tag, c.show, c.settings).info.listed).toBe('api');
        }
    });

    it('the table: a family of the documentation, whole name only, namespace and tag dropped; nothing for another model', () => {
        expect(tableCapabilities('qwen3:8b')).toMatchObject({ tools: true, reasoning: true, images: false });
        expect(tableCapabilities('qwen3.8:7b')).toMatchObject({ tools: true, reasoning: true, images: true });
        expect(tableCapabilities('qwen3-coder:30b')).toBeUndefined();
        expect(tableCapabilities('qwen3')).toMatchObject({ tools: true });
        expect(tableCapabilities('hf.co/someone/gpt-oss:20b')).toMatchObject({ tools: true, reasoning: true });
        expect(tableCapabilities('llama3.1:8b')).toMatchObject({ tools: true, reasoning: false });
        expect(tableCapabilities('llama2:7b')).toBeUndefined();
        expect(tableCapabilities('molmo3:7b')).toMatchObject({ tools: false, images: true });
    });
});

describe('vectors: errors', () => {
    for (const c of vectors.errorCases) {
        it(c.name, async () => {
            expect(c.source).toBe('documentation');
            const fetchImpl = fakeFetch(json(SHOW), new Response(c.body, { status: c.status, headers: c.headers }));
            const { events, error } = await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection({ apiKey: KEY }), new AbortController().signal));
            expect(events).toEqual([]);
            expect(error).toBeInstanceOf(AiProviderError);
            expect((error as AiProviderError).code).toBe(c.code);
            expect((error as AiProviderError).retryAfterMs).toBe(c.retryAfterMs);
            expect((error as Error).message).not.toContain(KEY);
        });
    }

    for (const c of vectors.networkCases) {
        it(c.name, async () => {
            const fetchImpl = fakeFetch(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
            const { error } = await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection({ baseUrl: c.baseUrl, apiKey: KEY }), new AbortController().signal));
            expect(error).toBeInstanceOf(AiProviderError);
            expect((error as AiProviderError).code).toBe(c.code);
            expect((error as Error).message).toContain(c.baseUrl);
            expect((error as Error).message).not.toContain(KEY);
        });
    }

    it('the chat request failing to connect after show worked is unavailable too, and names the base URL', async () => {
        const fetchImpl = fakeFetch(json(SHOW), new TypeError(`fetch failed (${KEY})`));
        const { error } = await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection({ apiKey: KEY }), new AbortController().signal));
        expect((error as AiProviderError).code).toBe('unavailable');
        expect((error as Error).message).toContain(BASE);
        expect((error as Error).message).not.toContain(KEY);
    });

    it('a base URL with credentials never shows them in a message', async () => {
        const fetchImpl = fakeFetch(new TypeError('fetch failed'));
        const { error } = await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection({ baseUrl: 'http://user:hunter2@gpu.local:11434/' }), new AbortController().signal));
        expect((error as Error).message).toContain('http://gpu.local:11434');
        expect((error as Error).message).not.toContain('hunter2');
    });

    it('a model that does not exist is refused by show (404) with a bad_request that names it', async () => {
        const fetchImpl = fakeFetch(new Response(JSON.stringify({ error: "model 'nope' not found" }), { status: 404 }));
        const { error } = await collect(ollamaProvider({ fetch: fetchImpl }).chat(request({ model: 'nope' }), connection(), new AbortController().signal));
        expect((error as AiProviderError).code).toBe('bad_request');
        expect((error as Error).message).toContain('nope');
        expect(fetchImpl.calls).toHaveLength(1);
    });

    it('the key appears in no thrown message, even when the server echoes it', async () => {
        const body = JSON.stringify({ error: `unauthorized: Bearer ${KEY} is not valid (${KEY})` });
        const fetchImpl = fakeFetch(json(SHOW), new Response(body, { status: 401 }));
        const { error } = await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection({ apiKey: KEY }), new AbortController().signal));
        expect((error as AiProviderError).code).toBe('auth');
        expect((error as Error).message).not.toContain(KEY);
        expect((error as Error).message).not.toContain('TEST-SECRET');
        expect(JSON.stringify(error)).not.toContain(KEY);
    });

    it('a key in an error object of the stream is scrubbed too', async () => {
        const fetchImpl = fakeFetch(json(SHOW), ndjson([JSON.stringify({ error: `trouble with ${KEY}` })]));
        const { error } = await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection({ apiKey: KEY }), new AbortController().signal));
        expect((error as AiProviderError).code).toBe('unavailable');
        expect((error as Error).message).not.toContain(KEY);
    });

    it('an abort stops the stream without an error', async () => {
        const ctl = new AbortController();
        const fetchImpl = fakeFetch(() => {
            ctl.abort();
            throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
        });
        const { events, error } = await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection(), ctl.signal));
        expect(events).toEqual([]);
        expect(error).toBeUndefined();
    });

    it('an abort in the middle of the body closes the request: the reader is cancelled and no error is thrown', async () => {
        const ctl = new AbortController();
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode(textLines[0] + '\n' + textLines[1] + '\n'));
            },
            cancel() {
                cancelled = true;
            },
        });
        const events: AiChatEvent[] = [];
        for await (const e of ollamaProvider({ fetch: fakeFetch(json(SHOW), new Response(stream, { status: 200 })) }).chat(request(), connection(), ctl.signal)) {
            events.push(e);
            ctl.abort();
        }
        expect(events).toEqual([{ type: 'text', delta: 'The' }]);
        expect(cancelled).toBe(true);
    });
});

describe('chat over HTTP', () => {
    it('reads show, then POSTs {baseUrl}/api/chat with the body of toOllamaBody, the context size of the model and no authorization header without a key', async () => {
        const fetchImpl = fakeFetch(json(SHOW), ndjson(textLines));
        const req = request({ system: 'be brief' });
        const { events, error } = await collect(ollamaProvider({ fetch: fetchImpl }).chat(req, connection(), new AbortController().signal));
        expect(error).toBeUndefined();
        expect(events).toEqual(vectors.streamCases[0].events);
        const [show, chat] = fetchImpl.calls;
        expect(show.url).toBe(`${BASE}/api/show`);
        expect(show.init.method).toBe('POST');
        expect(show.body).toEqual({ model: 'llama3.2' });
        expect(chat.url).toBe(`${BASE}/api/chat`);
        expect(chat.init.method).toBe('POST');
        expect(headersOf(chat)['content-type']).toBe('application/json');
        expect(headersOf(chat).authorization).toBeUndefined();
        expect(headersOf(chat).Authorization).toBeUndefined();
        expect(headersOf(show).authorization).toBeUndefined();
        expect(chat.body).toEqual(toOllamaBody(req, { numCtx: 32768 }));
        expect(chat.body.stream).toBe(true);
        expect(chat.body.options).toEqual({ num_ctx: 32768, num_predict: 100 });
        expect(chat.body.think).toBeUndefined();
        expect(chat.init.signal).toBeDefined();
    });

    it('sends the key as a bearer token on every request when the connection has one (a protected or hosted endpoint)', async () => {
        const fetchImpl = fakeFetch(json(SHOW), ndjson(textLines));
        await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection({ apiKey: KEY, baseUrl: 'https://ollama.com' }), new AbortController().signal));
        expect(fetchImpl.calls.map((c) => c.url)).toEqual(['https://ollama.com/api/show', 'https://ollama.com/api/chat']);
        for (const call of fetchImpl.calls) expect(headersOf(call).authorization).toBe(`Bearer ${KEY}`);
    });

    it('an empty apiKey sends no authorization header', async () => {
        const fetchImpl = fakeFetch(json(SHOW), ndjson(textLines));
        await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection({ apiKey: '  ' }), new AbortController().signal));
        for (const call of fetchImpl.calls) expect(headersOf(call).authorization).toBeUndefined();
    });

    it('baseUrl: a trailing slash is tolerated, empty is the local address, a path is kept as it is', async () => {
        for (const [baseUrl, url] of [
            ['http://gpu.local:11434/', 'http://gpu.local:11434/api/chat'],
            ['http://gateway.local/ollama', 'http://gateway.local/ollama/api/chat'],
            ['', `${BASE}/api/chat`],
        ]) {
            const fetchImpl = fakeFetch(json(SHOW), ndjson(textLines));
            await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection({ baseUrl }), new AbortController().signal));
            expect(fetchImpl.calls[1].url).toBe(url);
        }
    });

    it('the model with a small context is asked for its own context size, a model that takes more is asked for 32768, an unreadable show for 8192', async () => {
        const cases: Array<[unknown, number]> = [[vectors.capabilityCases[0].show, 8192], [SHOW, 32768], [{ not: 'show' }, 8192], [vectors.capabilityCases[9].show, 2048]];
        for (const [show, numCtx] of cases) {
            const fetchImpl = fakeFetch(json(show), ndjson(textLines));
            await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection(), new AbortController().signal));
            expect(fetchImpl.calls[1].body.options.num_ctx).toBe(numCtx);
        }
    });

    it('a server that says the context it applies (serving_context_length) is not given num_ctx; the connection setting contextLength is sent and wins', async () => {
        const serving = vectors.capabilityCases.find((c: any) => c.sendNumCtx === false).show;
        const a = fakeFetch(json(serving), ndjson(textLines));
        await collect(ollamaProvider({ fetch: a }).chat(request(), connection(), new AbortController().signal));
        expect(a.calls[1].body.options).toEqual({ num_predict: 100 });
        const b = fakeFetch(json(serving), ndjson(textLines));
        await collect(ollamaProvider({ fetch: b }).chat(request(), connection({ contextLength: 16384 }), new AbortController().signal));
        expect(b.calls[1].body.options).toEqual({ num_ctx: 16384, num_predict: 100 });
        const c = fakeFetch(json(serving), ndjson(textLines));
        await collect(ollamaProvider({ fetch: c }).chat(request(), connection({ contextLength: '24000' }), new AbortController().signal));
        expect(c.calls[1].body.options.num_ctx).toBe(24000);
    });

    it('show answering something odd (a 400 of a proxy) does not stop the chat: the conservative context is sent', async () => {
        const fetchImpl = fakeFetch(new Response('bad', { status: 400 }), ndjson(textLines));
        const { events } = await collect(ollamaProvider({ fetch: fetchImpl }).chat(request(), connection(), new AbortController().signal));
        expect(events).toEqual(vectors.streamCases[0].events);
        expect(fetchImpl.calls[1].body.options.num_ctx).toBe(8192);
    });

    it('the effort becomes think from what show says: a level, true, or nothing; a model without thinking never gets think', async () => {
        const gptOss = vectors.capabilityCases[4].show;
        const qwen = vectors.capabilityCases[3].show;
        const cases: Array<[unknown, unknown]> = [[gptOss, 'high'], [qwen, true], [SHOW, undefined]];
        for (const [show, think] of cases) {
            const fetchImpl = fakeFetch(json(show), ndjson(textLines));
            await collect(ollamaProvider({ fetch: fetchImpl }).chat(request({ effort: 'high' }), connection(), new AbortController().signal));
            expect(fetchImpl.calls[1].body.think).toBe(think);
        }
        const none = fakeFetch(json(gptOss), ndjson(textLines));
        await collect(ollamaProvider({ fetch: none }).chat(request(), connection(), new AbortController().signal));
        expect(none.calls[1].body.think).toBeUndefined();
    });

    it('yields the first events before the body is complete (the stream is not buffered)', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
                controller.enqueue(enc.encode(textLines[0] + '\n'));
                await gate;
                controller.enqueue(enc.encode(textLines.slice(1).join('\n') + '\n'));
                controller.close();
            },
        });
        const it = ollamaProvider({ fetch: fakeFetch(json(SHOW), new Response(stream, { status: 200 })) }).chat(request(), connection(), new AbortController().signal)[Symbol.asyncIterator]();
        const first = await it.next();
        expect(first.value).toEqual({ type: 'text', delta: 'The' });
        release();
        const rest: AiChatEvent[] = [];
        for (let n = await it.next(); !n.done; n = await it.next()) rest.push(n.value);
        expect(rest.at(-1)).toEqual({ type: 'end', reason: 'stop' });
    });

    it('works on a body that arrives in odd chunks (a line cut in two) and keeps a multi-byte character cut between chunks', async () => {
        const lines = [JSON.stringify({ message: { role: 'assistant', content: 'a×b' }, done: false }), JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 3, eval_count: 2 })];
        const bytes = new TextEncoder().encode(lines.join('\n') + '\n');
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
                controller.close();
            },
        });
        const { events } = await collect(ollamaProvider({ fetch: fakeFetch(json(SHOW), new Response(stream, { status: 200 })) }).chat(request(), connection(), new AbortController().signal));
        expect(events).toEqual([{ type: 'text', delta: 'a×b' }, { type: 'usage', input: 3, output: 2 }, { type: 'end', reason: 'stop' }]);
    });

    it('a body that ends without a done line throws unavailable (the core retries it), after the events it had', async () => {
        const { events, error } = await collect(ollamaProvider({ fetch: fakeFetch(json(SHOW), ndjson([textLines[0]])) }).chat(request(), connection(), new AbortController().signal));
        expect(events).toEqual([{ type: 'text', delta: 'The' }]);
        expect(error).toBeInstanceOf(AiProviderError);
        expect((error as AiProviderError).code).toBe('unavailable');
    });

    it('a response without a body is unavailable', async () => {
        const { error } = await collect(ollamaProvider({ fetch: fakeFetch(json(SHOW), new Response(null, { status: 200 })) }).chat(request(), connection(), new AbortController().signal));
        expect((error as AiProviderError).code).toBe('unavailable');
    });
});

describe('models', () => {
    const tag = (name: string, extra: Record<string, unknown> = {}) => ({ name, model: name, modified_at: '2025-05-10T08:06:48.639712648-07:00', size: 1, digest: 'abc', details: { family: 'llama' }, ...extra });
    const tags = (...models: unknown[]) => json({ models });

    it('lists the local models with the capabilities show reports: tools only when reported, embedding models left out, prices absent', async () => {
        const fetchImpl = fakeFetch(
            tags(tag('llama3.1:8b'), tag('llava:latest'), tag('nomic-embed-text:latest'), tag('gpt-oss:20b')),
            json(vectors.capabilityCases[1].show),
            json(vectors.capabilityCases[0].show),
            json(vectors.capabilityCases[8].show),
            json(vectors.capabilityCases[4].show),
        );
        const models = await ollamaProvider({ fetch: fetchImpl }).models(connection({ apiKey: KEY }));
        expect(models.map((m) => m.id)).toEqual(['llama3.1:8b', 'llava:latest', 'gpt-oss:20b']);
        expect(models[0]).toMatchObject({ title: 'llama3.1:8b', listed: 'api', capabilities: { tools: true, parallelTools: true, streaming: true, contextWindow: 24_576, maxOutput: 8192 } });
        expect(models[1].capabilities).toMatchObject({ tools: false, images: true, contextWindow: 6144, maxOutput: 2048 });
        expect(models[2].capabilities).toMatchObject({ tools: true, reasoning: true });
        for (const m of models) expect(m.capabilities.prices).toBeUndefined();
        expect(fetchImpl.calls[0].url).toBe(`${BASE}/api/tags`);
        expect(fetchImpl.calls[0].init.method).toBe('GET');
        const shown = fetchImpl.calls.slice(1);
        expect(shown.map((c) => c.body.model).sort()).toEqual(['gpt-oss:20b', 'llama3.1:8b', 'llava:latest', 'nomic-embed-text:latest']);
        for (const c of fetchImpl.calls) expect(headersOf(c).authorization).toBe(`Bearer ${KEY}`);
    });

    it('a model whose show fails is still listed, with tools false and the conservative context', async () => {
        const fetchImpl = fakeFetch(tags(tag('mystery:1b'), tag('other:2b')), new Response('boom', { status: 500 }), new TypeError('fetch failed'));
        const models = await ollamaProvider({ fetch: fetchImpl }).models(connection());
        expect(models.map((m) => m.id).sort()).toEqual(['mystery:1b', 'other:2b']);
        for (const m of models) expect(m).toMatchObject({ listed: 'api', capabilities: { tools: false, parallelTools: false, streaming: true, reasoning: false, images: false, contextWindow: 6144, maxOutput: 2048 } });
    });

    it('a cloud model of the list has no structured output', async () => {
        const c = vectors.capabilityCases.find((x: any) => x.tag.remote_host);
        const models = await ollamaProvider({ fetch: fakeFetch(tags(tag(c.tag.name, { remote_host: c.tag.remote_host })), json(c.show)) }).models(connection());
        expect(models[0].capabilities.structuredOutput).toBe(false);
    });

    it('an empty list is an empty list', async () => {
        expect(await ollamaProvider({ fetch: fakeFetch(tags()) }).models(connection())).toEqual([]);
    });

    it('refuses with the code of the status: 401 is auth and the key is not in it; a connection that fails is unavailable and names the base URL', async () => {
        const denied = await ollamaProvider({ fetch: fakeFetch(new Response(JSON.stringify({ error: `unauthorized ${KEY}` }), { status: 401 })) }).models(connection({ apiKey: KEY })).then(() => undefined, (e) => e);
        expect(denied).toBeInstanceOf(AiProviderError);
        expect(denied.code).toBe('auth');
        expect(denied.message).not.toContain(KEY);
        const down = await ollamaProvider({ fetch: fakeFetch(new TypeError('fetch failed')) }).models(connection({ baseUrl: 'http://gpu.local:11434' })).then(() => undefined, (e) => e);
        expect(down.code).toBe('unavailable');
        expect(down.message).toContain('http://gpu.local:11434');
    });

    it('an answer that is not a list is unavailable', async () => {
        const error = await ollamaProvider({ fetch: fakeFetch(json({ ok: true })) }).models(connection()).then(() => undefined, (e) => e);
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
        const dir = mkdtempSync(join(base, 'qd-ai-ollama-'));
        dirs.push(dir);
        return dir;
    };
    const manifest = () => JSON.parse(readFileSync(join(ROOT, 'plugins', 'ai-ollama', 'package.json'), 'utf8'));

    it('declares requires ai, order 67 after the ai plugin (66) and a current package.json block; the version is the one of the ai plugin', () => {
        expect(ollamaEntry.plugin).toMatchObject({ id: 'ai-ollama', package: '@qodalis/server-plugin-ai-ollama', requires: { ai: '*' } });
        expect(ollamaEntry.order).toBe(67);
        expect(ollamaEntry.order).toBeGreaterThan(aiEntry.order);
        const pkg = manifest();
        expect(pkg.qodalis).toEqual(expectedQodalisBlock(pkg.qodalis, ollamaEntry));
        expect(pkg.qodalis).toMatchObject({ kind: 'server', plugin: 'ai-ollama', order: 67, requires: { ai: '*' } });
        expect(pkg.version).toBe(JSON.parse(readFileSync(join(ROOT, 'plugins', 'ai', 'package.json'), 'utf8')).version);
        expect(pkg.name).toBe('@qodalis/server-plugin-ai-ollama');
    });

    it('adds the connection type ollama (kind ai: baseUrl url with its default, apiKey an optional secret), a tester, and the provider on the ai service', async () => {
        const fetchImpl = fakeFetch(
            json({ models: [{ name: 'llama3.2:latest', model: 'llama3.2:latest' }, { name: 'qwen3:8b', model: 'qwen3:8b' }] }),
            new Response(JSON.stringify({ error: `unauthorized ${KEY}` }), { status: 401 }),
            new TypeError('fetch failed'),
        );
        const cli = createQdServer({
            dataDir: dataDir(),
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addConnectionType({ id: 'ai-test', title: 'Test model', kind: 'ai', fields: [] });
                b.addConnection('main', { type: 'ai-test' });
                b.addPlugin(aiEntry, { connection: 'main', model: 'test-model' });
                b.addPlugin(ollamaEntry, { fetch: fetchImpl });
            },
        });
        try {
            await cli.serverPlugins.ready();
            expect(cli.serverPlugins.states().find((s) => s.name === 'ai-ollama')!.status).toBe('loaded');
            const type = cli.builder.connections!.types().find((t) => t.id === 'ollama')!;
            expect(type).toMatchObject({ kind: 'ai' });
            const fields = Object.fromEntries(type.fields.map((f) => [f.key, f]));
            expect(fields.baseUrl).toMatchObject({ type: 'url', endpoint: true, default: 'http://localhost:11434' });
            expect(fields.apiKey).toMatchObject({ type: 'secret' });
            expect(fields.apiKey.validation?.required).not.toBe(true);
            expect(fields.contextLength).toMatchObject({ type: 'number', advanced: true });
            expect(type.fields.map((f) => f.key)).toEqual(['baseUrl', 'apiKey', 'contextLength']);

            const service = cli.builder.pluginServices.get<AiService>(AI_SERVICE)!;
            expect(service.providers.all().find((p) => p.type === 'ollama')).toMatchObject({ type: 'ollama', connectionType: 'ollama' });

            const ok = await cli.builder.connections!.test({ type: 'ollama', settings: {} });
            expect(ok.ok).toBe(true);
            expect(ok.message).toMatch(/2 models/);
            const bad = await cli.builder.connections!.test({ type: 'ollama', settings: { apiKey: KEY } });
            expect(bad.ok).toBe(false);
            expect(bad.message).toMatch(/401|auth|unauthorized|rejected/i);
            expect(JSON.stringify(bad)).not.toContain(KEY);
            const down = await cli.builder.connections!.test({ type: 'ollama', settings: { baseUrl: 'http://gpu.local:11434' } });
            expect(down.ok).toBe(false);
            expect(down.message).toContain('http://gpu.local:11434');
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
                b.addPlugin(ollamaEntry);
            },
        });
        try {
            await cli.serverPlugins.ready();
            expect(cli.serverPlugins.states().find((s) => s.name === 'ai-ollama')!.status).not.toBe('loaded');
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
