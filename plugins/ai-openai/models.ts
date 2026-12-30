/**
 * The capability table of the OpenAI provider: what the models are known to do through Chat Completions, keyed by model id. The values come from the OpenAI
 * documentation as read on 2026-12-30 (the model pages of developers.openai.com/api/docs/models, the pricing page, the function calling, structured outputs and
 * reasoning guides and the OpenAPI description of the API); `GET {baseUrl}/models` lists which ids a key can use. Prices are per million tokens in USD, the
 * "short context" rates (a request of more than 272K input tokens costs more); caching is automatic and billed at the cached input rate. A model the table does
 * not know (a compatible endpoint's own ids, a model newer than the table) is listed with `tools` false until an administrator adds it by hand.
 */
import type { AiCapabilities, AiModelInfo } from '@qodalis/server-plugin-ai';

interface Row {
    /** The id; a dated snapshot of it (`<id>-2026-04-23`) matches too. */
    id: string;
    title: string;
    contextWindow: number;
    maxOutput: number;
    /** Takes `reasoning_effort`. */
    reasoning: boolean;
    /** Function calling through Chat Completions (GPT-6 Astra and GPT-6.1 Sol need the Responses API for it, GPT-4 and GPT-3.5 have none). */
    tools: boolean;
    images: boolean;
    structuredOutput: boolean;
    /** The model page lists `streaming` among the supported features. */
    streaming: boolean;
    input: number;
    output: number;
    /** Cached input. */
    cacheRead: number;
}

const M = 1_000_000;
const K = 1_000;
const CTX = 1_050_000;

const modern = (id: string, title: string, input: number, output: number, cacheRead: number, extra: Partial<Row> = {}): Row => ({
    id,
    title,
    contextWindow: CTX,
    maxOutput: 128 * K,
    reasoning: true,
    tools: true,
    images: true,
    structuredOutput: true,
    streaming: true,
    input,
    output,
    cacheRead,
    ...extra,
});

const ROWS: Row[] = [
    modern('gpt-6.3-astra', 'GPT-6.3 Astra', 8, 40, 0.4),
    modern('gpt-6.2-astra', 'GPT-6.2 Astra', 8, 40, 0.4),
    modern('gpt-6-astra', 'GPT-6 Astra', 10, 50, 1, { tools: false }),
    modern('gpt-6.2-sol', 'GPT-6.2 Sol', 2, 10, 0.1),
    modern('gpt-6.1-sol', 'GPT-6.1 Sol', 2, 10, 0.1, { tools: false }),
    modern('gpt-6-sol', 'GPT-6 Sol', 2, 10, 0.2),
    modern('gpt-6.1-terra', 'GPT-6.1 Terra', 1, 5, 0.05),
    modern('gpt-6-luna', 'GPT-6 Luna', 0.1, 0.5, 0.01),
    modern('gpt-5.6-sol', 'GPT-5.6 Sol', 5, 30, 0.5),
    modern('gpt-5.6-terra', 'GPT-5.6 Terra', 2, 12, 0.2),
    modern('gpt-5.6-luna', 'GPT-5.6 Luna', 0.2, 1.2, 0.02),
    modern('gpt-5.5', 'GPT-5.5', 5, 30, 0.5),
    modern('gpt-5.4', 'GPT-5.4', 2.5, 15, 0.25),
    modern('gpt-5.4-mini', 'GPT-5.4 mini', 0.75, 4.5, 0.075, { contextWindow: 400 * K }),
    modern('gpt-5.4-nano', 'GPT-5.4 nano', 0.2, 1.25, 0.02, { contextWindow: 400 * K }),
    modern('gpt-5.2', 'GPT-5.2', 1.75, 14, 0.175, { contextWindow: 400 * K }),
    modern('gpt-5.1', 'GPT-5.1', 1.25, 10, 0.125, { contextWindow: 400 * K }),
    modern('gpt-5', 'GPT-5', 1.25, 10, 0.125, { contextWindow: 400 * K }),
    modern('gpt-5-mini', 'GPT-5 mini', 0.25, 2, 0.025, { contextWindow: 400 * K }),
    modern('gpt-5-nano', 'GPT-5 nano', 0.05, 0.4, 0.005, { contextWindow: 400 * K }),
    // The o-series: reasoning, 200K of context
    modern('o3', 'o3', 2, 8, 0.5, { contextWindow: 200 * K, maxOutput: 100 * K }),
    modern('o4-mini', 'o4-mini', 1.1, 4.4, 0.275, { contextWindow: 200 * K, maxOutput: 100 * K }),
    modern('o3-mini', 'o3-mini', 1.1, 4.4, 0.55, { contextWindow: 200 * K, maxOutput: 100 * K, images: false }),
    modern('o1', 'o1', 15, 60, 7.5, { contextWindow: 200 * K, maxOutput: 100 * K }),
    // Without a reasoning step
    modern('gpt-4.1', 'GPT-4.1', 2, 8, 0.5, { contextWindow: M, maxOutput: 32_768, reasoning: false }),
    modern('gpt-4.1-mini', 'GPT-4.1 mini', 0.4, 1.6, 0.1, { contextWindow: M, maxOutput: 32_768, reasoning: false }),
    modern('gpt-4o', 'GPT-4o', 2.5, 10, 1.25, { contextWindow: 128 * K, maxOutput: 16_384, reasoning: false }),
    modern('gpt-4o-mini', 'GPT-4o mini', 0.15, 0.6, 0.075, { contextWindow: 128 * K, maxOutput: 16_384, reasoning: false }),
    // The oldest ones: no structured outputs; GPT-4 and GPT-3.5 list no function calling, GPT-3.5 not even streaming
    { id: 'gpt-4-turbo', title: 'GPT-4 Turbo', contextWindow: 128 * K, maxOutput: 4096, reasoning: false, tools: true, images: true, structuredOutput: false, streaming: true, input: 10, output: 30, cacheRead: 0 },
    { id: 'gpt-4', title: 'GPT-4', contextWindow: 8192, maxOutput: 8192, reasoning: false, tools: false, images: false, structuredOutput: false, streaming: true, input: 30, output: 60, cacheRead: 0 },
    { id: 'gpt-3.5-turbo', title: 'GPT-3.5 Turbo', contextWindow: 16_385, maxOutput: 4096, reasoning: false, tools: false, images: false, structuredOutput: false, streaming: false, input: 0.5, output: 1.5, cacheRead: 0 },
];

function capabilitiesOf(row: Row): AiCapabilities {
    return {
        tools: row.tools,
        parallelTools: row.tools,
        streaming: row.streaming,
        images: row.images,
        // A PDF goes in a `file` part, which the vision models take
        files: row.images,
        reasoning: row.reasoning,
        structuredOutput: row.structuredOutput,
        // The API caches a stable prefix by itself and reports it as cached tokens; this provider sends no cache marks
        promptCaching: false,
        contextWindow: row.contextWindow,
        maxOutput: row.maxOutput,
        prices: { input: row.input, output: row.output, ...(row.cacheRead > 0 ? { cacheRead: row.cacheRead } : {}), currency: 'USD' },
    };
}

const matchers = ROWS.map((row) => ({ row, pattern: new RegExp(`^${row.id.replace(/[.]/g, '\\.')}(?:-\\d{4}-\\d{2}-\\d{2})?$`) }));

function rowOf(id: string): Row | undefined {
    return matchers.find((m) => m.pattern.test(id))?.row;
}

/** The capabilities the table gives a model id, undefined for an id it does not know. */
export function modelCapabilities(id: string): AiCapabilities | undefined {
    const row = rowOf(id);
    return row ? capabilitiesOf(row) : undefined;
}

/** The title the table gives a model id. */
export function modelTitle(id: string): string | undefined {
    return rowOf(id)?.title;
}

/** Every model of the table (what `models()` offers when the endpoint cannot list). */
export function openAiCapabilities(): AiModelInfo[] {
    return ROWS.map((row) => ({ id: row.id, title: row.title, capabilities: capabilitiesOf(row), listed: 'table' as const }));
}

/** A model of `GET {baseUrl}/models`: only the fields this provider reads. */
export interface ApiModel {
    id: string;
    shutdown_date?: string | null;
}

/** The ids of the list that are not chat models (embeddings, speech, images, moderation, realtime), which the assistant cannot use. */
const NOT_CHAT = /embed|whisper|tts|dall-e|moderation|gpt-image|image-|transcribe|realtime|gpt-audio|gpt-live|translate|davinci|babbage|sora|rerank/i;

export function isChatModelId(id: string): boolean {
    return !NOT_CHAT.test(id);
}

/** What a model the table does not know gets: no tools (so it cannot be the assistant model until an administrator adds it by hand) and plain defaults. */
export function unknownCapabilities(): AiCapabilities {
    return {
        tools: false,
        parallelTools: false,
        streaming: true,
        images: false,
        files: false,
        reasoning: false,
        structuredOutput: false,
        promptCaching: false,
        contextWindow: 128 * K,
        maxOutput: 4096,
    };
}

/** A model of the API list with its capabilities: the table's, or the conservative ones of an id it does not know. */
export function modelFromApi(api: ApiModel): AiModelInfo {
    return { id: api.id, title: modelTitle(api.id) || api.id, capabilities: modelCapabilities(api.id) ?? unknownCapabilities(), listed: 'api' };
}
