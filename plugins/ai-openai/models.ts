/**
 * The capability table of the OpenAI provider: what the models are known to do through Chat Completions, keyed by model id. The values come from the OpenAI
 * documentation as read on 2026-12-30 (the model pages of developers.openai.com/api/docs/models, the pricing page, the function calling, structured outputs and
 * reasoning guides and the OpenAPI description of the API); `GET {baseUrl}/models` lists which ids a key can use. Models documented as shut down are not in it.
 * Prices are per million tokens in USD, the "short context" rates (a request of more than 272K input tokens costs more); caching is automatic: cached input is
 * billed at the cached rate and GPT-5.6 and later also write the cache by default (the "30m write" rate, 1.25x the input price).
 * `contextWindow` is the documented maximum INPUT (the core fits the history at 70% of it), not the full window. A model the table does
 * not know (a compatible endpoint's own ids, a model newer than the table) is listed with `tools` false until an administrator adds it by hand.
 */
import type { AiCapabilities, AiModelInfo } from '@qodalis/server-plugin-ai';

interface Row {
    /** The id; a dated snapshot of it (`<id>-2026-04-23`) matches too. */
    id: string;
    title: string;
    /** The documented maximum INPUT tokens of the model page (the full window minus the output), not the full window: the core fits the history at 70% of it. */
    contextWindow: number;
    maxOutput: number;
    /** Takes `reasoning_effort`. */
    reasoning: boolean;
    /** Function calling through Chat Completions (GPT-6 Astra, GPT-6.1 Sol and GPT-6.1 Terra need the Responses API for it). */
    tools: boolean;
    /** Chat Completions takes function calling only with `reasoning_effort` set to `none` (GPT-6 Sol, GPT-6 Luna): `toOpenAiBody` sends it when tools are in the request. */
    toolsNeedNoReasoning?: boolean;
    images: boolean;
    structuredOutput: boolean;
    input: number;
    output: number;
    /** Cached input. */
    cacheRead: number;
    /** Writing the cache (30 minutes): GPT-5.6 and later write it by default. */
    cacheWrite?: number;
}

const K = 1_000;
const WINDOW = 1_050_000;

/**
 * A current model of the table. `window` is the documented context window; the row's `contextWindow` is the documented maximum input of the model page
 * (922,000 of 1.05M, 272,000 of 400K); a page that states none gets the window minus the maximum output, which is what every page that states one says.
 */
const modern = (id: string, title: string, input: number, output: number, cacheRead: number, extra: Partial<Row> & { window?: number; maxInput?: number } = {}): Row => {
    const { window = WINDOW, maxInput, ...rest } = extra;
    const maxOutput = rest.maxOutput ?? 128 * K;
    return { id, title, contextWindow: maxInput ?? window - maxOutput, maxOutput, reasoning: true, tools: true, images: true, structuredOutput: true, input, output, cacheRead, ...rest };
};

const ROWS: Row[] = [
    modern('gpt-6.3-astra', 'GPT-6.3 Astra', 8, 40, 0.4, { maxInput: 922 * K, cacheWrite: 10 }),
    modern('gpt-6.2-astra', 'GPT-6.2 Astra', 8, 40, 0.4, { maxInput: 922 * K, cacheWrite: 10 }),
    modern('gpt-6-astra', 'GPT-6 Astra', 10, 50, 1, { maxInput: 922 * K, cacheWrite: 12.5, tools: false }),
    modern('gpt-6.2-sol', 'GPT-6.2 Sol', 2, 10, 0.1, { maxInput: 922 * K, cacheWrite: 2.5 }),
    modern('gpt-6.1-sol', 'GPT-6.1 Sol', 2, 10, 0.1, { maxInput: 922 * K, cacheWrite: 2.5, tools: false }),
    modern('gpt-6-sol', 'GPT-6 Sol', 2, 10, 0.2, { maxInput: 922 * K, cacheWrite: 2.5, toolsNeedNoReasoning: true }),
    modern('gpt-6.1-terra', 'GPT-6.1 Terra', 1, 5, 0.05, { maxInput: 922 * K, cacheWrite: 1.25, tools: false }),
    modern('gpt-6-luna', 'GPT-6 Luna', 0.1, 0.5, 0.01, { maxInput: 922 * K, cacheWrite: 0.125, toolsNeedNoReasoning: true }),
    modern('gpt-5.6-sol', 'GPT-5.6 Sol', 5, 30, 0.5, { maxInput: 922 * K, cacheWrite: 6.25 }),
    modern('gpt-5.6-terra', 'GPT-5.6 Terra', 2, 12, 0.2, { maxInput: 922 * K, cacheWrite: 2.5 }),
    modern('gpt-5.6-luna', 'GPT-5.6 Luna', 0.2, 1.2, 0.02, { maxInput: 922 * K, cacheWrite: 0.25 }),
    modern('gpt-5.5', 'GPT-5.5', 5, 30, 0.5),
    modern('gpt-5.4', 'GPT-5.4', 2.5, 15, 0.25),
    modern('gpt-5.4-mini', 'GPT-5.4 mini', 0.75, 4.5, 0.075, { window: 400 * K, maxInput: 272 * K }),
    modern('gpt-5.4-nano', 'GPT-5.4 nano', 0.2, 1.25, 0.02, { window: 400 * K, maxInput: 272 * K }),
    modern('gpt-5.2', 'GPT-5.2', 1.75, 14, 0.175, { window: 400 * K }),
    modern('gpt-5.1', 'GPT-5.1', 1.25, 10, 0.125, { window: 400 * K }),
    // Without a reasoning step; 1,047,576 and 128,000 are the documented windows
    modern('gpt-4.1', 'GPT-4.1', 2, 8, 0.5, { window: 1_047_576, maxOutput: 32_768, reasoning: false }),
    modern('gpt-4.1-mini', 'GPT-4.1 mini', 0.4, 1.6, 0.1, { window: 1_047_576, maxOutput: 32_768, reasoning: false }),
    modern('gpt-4o', 'GPT-4o', 2.5, 10, 1.25, { window: 128 * K, maxOutput: 16_384, reasoning: false }),
    modern('gpt-4o-mini', 'GPT-4o mini', 0.15, 0.6, 0.075, { window: 128 * K, maxOutput: 16_384, reasoning: false }),
];

function capabilitiesOf(row: Row): AiCapabilities {
    return {
        tools: row.tools,
        parallelTools: row.tools,
        ...(row.toolsNeedNoReasoning ? { toolsNeedNoReasoning: true } : {}),
        streaming: true,
        images: row.images,
        // A PDF goes in a `file` part, which the vision models take
        files: row.images,
        reasoning: row.reasoning,
        structuredOutput: row.structuredOutput,
        // The API caches a stable prefix by itself and reports it as cached tokens; this provider sends no cache marks
        promptCaching: false,
        contextWindow: row.contextWindow,
        maxOutput: row.maxOutput,
        prices: { input: row.input, output: row.output, ...(row.cacheRead > 0 ? { cacheRead: row.cacheRead } : {}), ...(row.cacheWrite ? { cacheWrite: row.cacheWrite } : {}), currency: 'USD' },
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
