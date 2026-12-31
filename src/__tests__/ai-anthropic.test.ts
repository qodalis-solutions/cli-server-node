/**
 * The Anthropic provider (task A9): the translation cases of the shared vectors (`providers.anthropic`, built from the documentation, no network), the
 * HTTP side with an injected fetch (headers, errors, models, the tester) and the entry point.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import type { QdResolvedConnection } from '@qodalis/server-abstractions';
import { AiProviderError, type AiChatEvent, type AiChatRequest } from '../../plugins/ai/model';
import { AiService } from '../../plugins/ai/service';
import { AI_SERVICE } from '../../plugins/ai/model';
import * as aiEntry from '../../plugins/ai/plugin';
import { ANTHROPIC_API_VERSION, anthropicProvider, fromAnthropicStream, toAnthropicBody } from '../../plugins/ai-anthropic/provider';
import { anthropicCapabilities, modelCapabilities } from '../../plugins/ai-anthropic/models';
import * as anthropicEntry from '../../plugins/ai-anthropic/plugin';
import { createQdServer } from '../create-qd-server';
import { expectedQodalisBlock } from '../../scripts/sync-plugin-config';

const ROOT = resolve(__dirname, '..', '..');
const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json'), 'utf8')).providers.anthropic;
const KEY = 'sk-ant-api03-TEST-SECRET-KEY-0123456789';

const connection = (settings: Record<string, unknown> = {}): QdResolvedConnection => ({ name: 'claude', type: 'anthropic', kind: 'ai', settings: { apiKey: KEY, ...settings } as never });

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
const request = (extra: Partial<AiChatRequest> = {}): AiChatRequest => ({ model: 'claude-opus-5-6', system: 'sys', messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }], tools: [], maxOutputTokens: 100, ...extra });

describe('vectors: the request body', () => {
    for (const c of vectors.requestCases) {
        it(c.name, () => {
            expect(c.source).toBe('documentation');
            expect(toAnthropicBody(c.request)).toEqual(c.body);
        });
    }

    it('does not change the request it is given', () => {
        const c = vectors.requestCases.find((x: any) => x.name.startsWith('a call id the core renamed'));
        const before = JSON.stringify(c.request);
        toAnthropicBody(c.request);
        expect(JSON.stringify(c.request)).toBe(before);
    });

    it('refuses a file type it cannot send, naming files', () => {
        const bad = request({ messages: [{ role: 'user', parts: [{ kind: 'file', name: 'a.zip', mediaType: 'application/zip', data: 'UEs=' }] }] });
        expect(() => toAnthropicBody(bad)).toThrowError(/files|zip/);
    });
});

describe('a step that had only reasoning (what the empty-step retry stores)', () => {
    const note = { role: 'user', parts: [{ kind: 'text', text: 'Your last step had no answer and no tool call. If the tool you need is not in your list, call tools_search with its name now. Otherwise call the tool, or write the answer for the person.' }] } as const;
    const reasoningOnly = (providerData?: { type: string; data: unknown }) => ({ role: 'assistant', parts: [{ kind: 'reasoning', text: 'thinking about it' }], ...(providerData ? { providerData } : {}) }) as const;

    it('with signed thinking blocks it sends them as an assistant message of thinking only, before the note; the request does not end on it', () => {
        const signed = { type: 'anthropic', data: { thinking: [{ type: 'thinking', thinking: 'thinking about it', signature: 'sig1' }] } };
        const body = toAnthropicBody(request({ messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }, reasoningOnly(signed), note] })) as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };
        expect(body.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
        expect(body.messages[1].content).toEqual([{ type: 'thinking', thinking: 'thinking about it', signature: 'sig1' }]);
        // never an assistant message with empty content
        for (const m of body.messages) expect(m.content.length).toBeGreaterThan(0);
        // and when it is the last message it is left out (a request may not end on thinking)
        const last = toAnthropicBody(request({ messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }, reasoningOnly(signed)] })) as { messages: unknown[] };
        expect(last.messages).toHaveLength(1);
    });

    it('without signed blocks (reasoning only for display) the empty assistant message is left out of the request', () => {
        const body = toAnthropicBody(request({ messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }, reasoningOnly(), note] })) as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };
        expect(body.messages.map((m) => m.role)).toEqual(['user', 'user']);
        for (const m of body.messages) expect(m.content.length).toBeGreaterThan(0);
        // the recovery that drops all thinking leaves it out too
        const dropped = toAnthropicBody(request({ messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }, reasoningOnly({ type: 'anthropic', data: { thinking: [{ type: 'thinking', thinking: 'x', signature: 's' }] } }), note] }), { dropThinking: true }) as { messages: Array<{ role: string }> };
        expect(dropped.messages.map((m) => m.role)).toEqual(['user', 'user']);
    });
});

describe('vectors: the stream', () => {
    for (const c of vectors.streamCases) {
        it(c.name, async () => {
            expect(c.source).toBe('documentation');
            const { events, error } = await collect(fromAnthropicStream(linesOf(c.lines)));
            expect(events).toEqual(c.events);
            if (c.error) {
                expect(error).toBeInstanceOf(AiProviderError);
                expect((error as AiProviderError).code).toBe(c.error.code);
            } else {
                expect(error).toBeUndefined();
            }
        });
    }

    it('accepts \\r\\n line ends, data: without a space and comment lines', async () => {
        const lines = ['event: message_start', 'data:{"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}', ': a comment', '', 'event: message_delta', 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}', '', 'data: {"type":"message_stop"}', ''];
        const { events } = await collect(fromAnthropicStream(linesOf(lines)));
        expect(events).toEqual([{ type: 'usage', input: 1, output: 2 }, { type: 'end', reason: 'stop' }]);
    });
});

describe('vectors: errors', () => {
    for (const c of vectors.errorCases) {
        it(c.name, async () => {
            expect(c.source).toBe('documentation');
            const fetchImpl = fakeFetch(new Response(c.body, { status: c.status, headers: c.headers }));
            const { events, error } = await collect(anthropicProvider({ fetch: fetchImpl }).chat(request(), connection(), new AbortController().signal));
            expect(events).toEqual([]);
            expect(error).toBeInstanceOf(AiProviderError);
            expect((error as AiProviderError).code).toBe(c.code);
            expect((error as AiProviderError).retryAfterMs).toBe(c.retryAfterMs);
        });
    }

    for (const c of vectors.networkCases) {
        it(c.name, async () => {
            const fetchImpl = fakeFetch(new TypeError(`fetch failed: could not reach https://api.anthropic.com with ${KEY}`));
            const { error } = await collect(anthropicProvider({ fetch: fetchImpl }).chat(request(), connection(), new AbortController().signal));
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
        const { events, error } = await collect(anthropicProvider({ fetch: fetchImpl }).chat(request(), connection(), ctl.signal));
        expect(events).toEqual([]);
        expect(error).toBeUndefined();
    });

    it('the key appears in no thrown message, even when the API echoes it', async () => {
        const body = JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${KEY}` } });
        const { error } = await collect(anthropicProvider({ fetch: fakeFetch(new Response(body, { status: 401 })) }).chat(request(), connection(), new AbortController().signal));
        expect((error as Error).message).not.toContain(KEY);
        expect((error as Error).message).not.toContain('TEST-SECRET');
        expect(JSON.stringify(error)).not.toContain(KEY);
    });

    it('a key in a stream error event is scrubbed too', async () => {
        const lines = ['event: error', `data: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: `trouble with ${KEY}` } })}`, ''];
        const fetchImpl = fakeFetch(sseResponse(lines));
        const { error } = await collect(anthropicProvider({ fetch: fetchImpl }).chat(request(), connection(), new AbortController().signal));
        expect((error as AiProviderError).code).toBe('unavailable');
        expect((error as Error).message).not.toContain(KEY);
    });

    it('a connection without a key is an auth error before any request', async () => {
        const fetchImpl = fakeFetch();
        const { error } = await collect(anthropicProvider({ fetch: fetchImpl }).chat(request(), connection({ apiKey: '' }), new AbortController().signal));
        expect((error as AiProviderError).code).toBe('auth');
        expect(fetchImpl.calls).toHaveLength(0);
    });
});

describe('vectors: a rejected thinking history', () => {
    for (const c of vectors.retryCases) {
        it(c.name, async () => {
            expect(c.source).toBe('documentation');
            const answers: Response[] = [new Response(c.first.body, { status: c.first.status, headers: c.first.headers })];
            if (c.second) answers.push(c.second.lines ? sseResponse(c.second.lines) : new Response(c.second.body, { status: c.second.status, headers: c.second.headers }));
            const fetchImpl = fakeFetch(...answers);
            const { events, error } = await collect(anthropicProvider({ fetch: fetchImpl }).chat(c.request, connection(), new AbortController().signal));
            expect(fetchImpl.calls.length).toBe(c.second ? 2 : 1);
            expect(fetchImpl.calls[0].body).toEqual(toAnthropicBody(c.request));
            if (c.second) {
                expect(fetchImpl.calls[1].body).toEqual(c.secondBody);
                expect(JSON.stringify(fetchImpl.calls[1].body)).not.toMatch(/"(?:redacted_)?thinking"\s*:\s*"?[A-Za-z]/);
            }
            if (c.events) {
                expect(error).toBeUndefined();
                expect(events).toEqual(c.events);
            } else {
                expect(events).toEqual([]);
                expect(error).toBeInstanceOf(AiProviderError);
                expect((error as AiProviderError).code).toBe(c.code);
                expect((error as AiProviderError).retryAfterMs).toBe(c.retryAfterMs);
                expect((error as Error).message).not.toContain(KEY);
            }
        });
    }
});

describe('chat over HTTP', () => {
    const lines = vectors.streamCases[0].lines as string[];

    it('POSTs /v1/messages with the key, the API version and the body of toAnthropicBody, and streams the events', async () => {
        const fetchImpl = fakeFetch(sseResponse(lines));
        const req = request({ system: 'be brief' });
        const { events, error } = await collect(anthropicProvider({ fetch: fetchImpl }).chat(req, connection(), new AbortController().signal));
        expect(error).toBeUndefined();
        expect(events).toEqual(vectors.streamCases[0].events);
        const [call] = fetchImpl.calls;
        expect(call.url).toBe('https://api.anthropic.com/v1/messages');
        expect(call.init.method).toBe('POST');
        const headers = call.init.headers as Record<string, string>;
        expect(headers['x-api-key']).toBe(KEY);
        expect(headers['anthropic-version']).toBe(ANTHROPIC_API_VERSION);
        expect(ANTHROPIC_API_VERSION).toBe('2026-10-21');
        expect(headers['content-type']).toBe('application/json');
        expect(call.body).toEqual(toAnthropicBody(req));
        expect(call.body.stream).toBe(true);
        expect(call.init.signal).toBeDefined();
    });

    it('baseUrl: a trailing slash and a /v1 suffix are tolerated', async () => {
        for (const [baseUrl, url] of [
            ['http://gateway.local:8080/', 'http://gateway.local:8080/v1/messages'],
            ['http://gateway.local/proxy/v1', 'http://gateway.local/proxy/v1/messages'],
            ['', 'https://api.anthropic.com/v1/messages'],
        ]) {
            const fetchImpl = fakeFetch(sseResponse(lines));
            await collect(anthropicProvider({ fetch: fetchImpl }).chat(request(), connection({ baseUrl }), new AbortController().signal));
            expect(fetchImpl.calls[0].url).toBe(url);
        }
    });

    it('works on a body that arrives in odd chunks (a line cut in two)', async () => {
        const text = lines.join('\n') + '\n';
        const bytes = new TextEncoder().encode(text);
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
                controller.close();
            },
        });
        const fetchImpl = fakeFetch(new Response(stream, { status: 200 }));
        const { events } = await collect(anthropicProvider({ fetch: fetchImpl }).chat(request(), connection(), new AbortController().signal));
        expect(events).toEqual(vectors.streamCases[0].events);
    });

    it('a multi-byte character cut between two chunks survives', async () => {
        const c = vectors.streamCases.find((x: any) => x.name.startsWith('reasoning:'));
        const bytes = new TextEncoder().encode(c.lines.join('\n') + '\n');
        const cut = new TextDecoder().decode(bytes).indexOf('×');
        const at = new TextEncoder().encode(new TextDecoder().decode(bytes).slice(0, cut)).length + 1; // in the middle of the two bytes of ×
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(bytes.slice(0, at));
                controller.enqueue(bytes.slice(at));
                controller.close();
            },
        });
        const { events } = await collect(anthropicProvider({ fetch: fakeFetch(new Response(stream, { status: 200 })) }).chat(request(), connection(), new AbortController().signal));
        expect(events).toEqual(c.events);
    });
});

describe('models', () => {
    const entry = (id: string, extra: Record<string, unknown> = {}) => ({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z', lifecycle: 'active', max_input_tokens: 1_000_000, max_tokens: 128_000, ...extra });
    const page = (data: unknown[], more: { has_more?: boolean; last_id?: string } = {}) => new Response(JSON.stringify({ data, has_more: more.has_more ?? false, first_id: null, last_id: more.last_id ?? null }), { status: 200 });

    it('merges the API list with the table: known ids get the table, an unknown id gets tools false and listed api', async () => {
        const fetchImpl = fakeFetch(page([entry('claude-opus-5-6', { display_name: 'Claude Opus 5.6' }), entry('claude-brand-new-9', { max_input_tokens: 500_000, max_tokens: 64_000, capabilities: { image_input: { supported: true }, pdf_input: { supported: false }, structured_outputs: { supported: true } } })]));
        const models = await anthropicProvider({ fetch: fetchImpl }).models(connection());
        const known = models.find((m) => m.id === 'claude-opus-5-6')!;
        expect(known).toMatchObject({ title: 'Claude Opus 5.6', listed: 'api' });
        expect(known.capabilities).toMatchObject({ tools: true, parallelTools: true, streaming: true, images: true, files: true, reasoning: true, structuredOutput: true, promptCaching: true, contextWindow: 1_000_000, maxOutput: 128_000 });
        const unknown = models.find((m) => m.id === 'claude-brand-new-9')!;
        expect(unknown.listed).toBe('api');
        expect(unknown.capabilities).toMatchObject({ tools: false, parallelTools: false, streaming: true, reasoning: false, promptCaching: false, images: true, files: false, structuredOutput: true, contextWindow: 500_000, maxOutput: 64_000 });
        const [call] = fetchImpl.calls;
        expect(call.url).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models\?limit=1000/);
        expect((call.init.headers as Record<string, string>)['x-api-key']).toBe(KEY);
        expect((call.init.headers as Record<string, string>)['anthropic-version']).toBe('2026-10-21');
    });

    it('reads every page and leaves out retired models', async () => {
        const fetchImpl = fakeFetch(page([entry('claude-sonnet-5-6')], { has_more: true, last_id: 'claude-sonnet-5-6' }), page([entry('claude-haiku-5-5'), entry('claude-old-1', { lifecycle: 'retired' })]));
        const models = await anthropicProvider({ fetch: fetchImpl }).models(connection());
        expect(models.map((m) => m.id)).toEqual(['claude-sonnet-5-6', 'claude-haiku-5-5']);
        expect(fetchImpl.calls[1].url).toContain('after_id=claude-sonnet-5-6');
    });

    it('a dated id matches the table by its prefix', () => {
        expect(modelCapabilities('claude-haiku-4-5-20251001')?.contextWindow).toBe(200_000);
        expect(modelCapabilities('claude-opus-5-6-20270101')?.contextWindow).toBe(1_000_000);
        expect(modelCapabilities('claude-opus-5-60')).toBeUndefined();
        expect(modelCapabilities('gpt-4')).toBeUndefined();
    });

    it('the table: every model has tools, the 5.x and 4.6+ ones reason, prices and limits are set', () => {
        const all = anthropicCapabilities();
        expect(all.length).toBeGreaterThan(10);
        for (const m of all) {
            expect(m.capabilities).toMatchObject({ tools: true, streaming: true, promptCaching: true });
            expect(m.capabilities.prices).toMatchObject({ currency: 'USD' });
            expect(m.capabilities.prices!.input).toBeGreaterThan(0);
            expect(m.capabilities.prices!.cacheRead!).toBeLessThan(m.capabilities.prices!.input);
            expect(m.capabilities.prices!.cacheWrite!).toBeGreaterThan(m.capabilities.prices!.input);
        }
        expect(modelCapabilities('claude-opus-5-6')!.prices).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, currency: 'USD' });
        expect(modelCapabilities('claude-haiku-4-5-20251001')!.reasoning).toBe(false);
    });

    it('with no models endpoint (404) falls back to the table, listed table', async () => {
        const fetchImpl = fakeFetch(new Response('{"type":"error","error":{"type":"not_found_error","message":"nope"}}', { status: 404 }));
        const models = await anthropicProvider({ fetch: fetchImpl }).models(connection({ baseUrl: 'http://gateway.local' }));
        expect(models.length).toBe(anthropicCapabilities().length);
        expect(models.every((m) => m.listed === 'table')).toBe(true);
    });

    it('a 401 is thrown as auth and the key is not in it', async () => {
        const fetchImpl = fakeFetch(new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${KEY}` } }), { status: 401 }));
        const error = await anthropicProvider({ fetch: fetchImpl }).models(connection()).then(() => undefined, (e) => e);
        expect(error).toBeInstanceOf(AiProviderError);
        expect(error.code).toBe('auth');
        expect(error.message).not.toContain(KEY);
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
        const dir = mkdtempSync(join(base, 'qd-ai-anthropic-'));
        dirs.push(dir);
        return dir;
    };
    const manifest = () => JSON.parse(readFileSync(join(ROOT, 'plugins', 'ai-anthropic', 'package.json'), 'utf8'));

    it('declares requires ai, order 67 after the ai plugin (66) and a current package.json block; the version is the one of the ai plugin', () => {
        expect(anthropicEntry.plugin).toMatchObject({ id: 'ai-anthropic', package: '@qodalis/server-plugin-ai-anthropic', requires: { ai: '*' } });
        expect(anthropicEntry.order).toBe(67);
        expect(anthropicEntry.order).toBeGreaterThan(aiEntry.order);
        const pkg = manifest();
        expect(pkg.qodalis).toEqual(expectedQodalisBlock(pkg.qodalis, anthropicEntry));
        expect(pkg.qodalis).toMatchObject({ kind: 'server', plugin: 'ai-anthropic', order: 67, requires: { ai: '*' } });
        expect(pkg.version).toBe(JSON.parse(readFileSync(join(ROOT, 'plugins', 'ai', 'package.json'), 'utf8')).version);
        expect(pkg.name).toBe('@qodalis/server-plugin-ai-anthropic');
    });

    it('adds the connection type anthropic (kind ai, apiKey secret and required, baseUrl url advanced and an endpoint), a tester, and the provider on the ai service', async () => {
        const fetchImpl = fakeFetch(
            new Response(JSON.stringify({ data: [{ type: 'model', id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6', lifecycle: 'active' }], has_more: false }), { status: 200 }),
            new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: 401 }),
        );
        const cli = createQdServer({
            dataDir: dataDir(),
            allowAnonymousAdmin: true,
            configure: (b) => {
                // The ai plugin must be configured to load; a plugin that requires it waits for that
                b.addConnectionType({ id: 'ai-test', title: 'Test model', kind: 'ai', fields: [] });
                b.addConnection('main', { type: 'ai-test' });
                b.addPlugin(aiEntry, { connection: 'main', model: 'test-model' });
                b.addPlugin(anthropicEntry, { fetch: fetchImpl });
            },
        });
        try {
            await cli.serverPlugins.ready();
            expect(cli.serverPlugins.states().find((s) => s.name === 'ai-anthropic')!.status).toBe('loaded');
            const type = cli.builder.connections!.types().find((t) => t.id === 'anthropic')!;
            expect(type).toMatchObject({ kind: 'ai' });
            const fields = Object.fromEntries(type.fields.map((f) => [f.key, f]));
            expect(fields.apiKey).toMatchObject({ type: 'secret', validation: { required: true } });
            expect(fields.baseUrl).toMatchObject({ type: 'url', advanced: true, endpoint: true });
            expect(type.fields.map((f) => f.key)).toEqual(['apiKey', 'baseUrl']);

            const service = cli.builder.pluginServices.get<AiService>(AI_SERVICE)!;
            const provider = service.providers.all().find((p) => p.type === 'anthropic')!;
            expect(provider).toMatchObject({ type: 'anthropic', connectionType: 'anthropic' });

            const ok = await cli.builder.connections!.test({ type: 'anthropic', settings: { apiKey: KEY } });
            expect(ok.ok).toBe(true);
            expect(ok.message).toMatch(/1 model/);
            const bad = await cli.builder.connections!.test({ type: 'anthropic', settings: { apiKey: KEY } });
            expect(bad.ok).toBe(false);
            expect(bad.message).toMatch(/rejected|401|auth/i);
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
                b.addPlugin(anthropicEntry);
            },
        });
        try {
            await cli.serverPlugins.ready();
            expect(cli.serverPlugins.states().find((s) => s.name === 'ai-anthropic')!.status).not.toBe('loaded');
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
