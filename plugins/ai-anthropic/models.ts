/**
 * The capability table of the Anthropic provider: what the models are known to do, keyed by model id. The values come from the Claude API documentation
 * as read on 2026-12-30 (models overview, pricing and prompt caching, effort, structured outputs, vision and PDF pages); the Models API (`GET /v1/models`) lists
 * which ids a key can use and the real limits, and `models()` lets its numbers win over the ones here. Prices are per million tokens, in USD.
 */
import type { AiCapabilities, AiModelInfo } from '@qodalis/server-plugin-ai';

interface Row {
    /** The id; a dated snapshot of it (`<id>-20251001`) matches too. */
    id: string;
    title: string;
    contextWindow: number;
    maxOutput: number;
    /** Thinks adaptively and takes an effort level (`thinking: { type: 'adaptive' }`, `output_config.effort`). */
    reasoning: boolean;
    input: number;
    output: number;
    /** Reading from the cache costs this much per million tokens (0.1x the input price, 0.05x or 0.025x on some models). */
    cacheRead: number;
}

const M = 1_000_000;
const K = 1_000;

/** Prices: pricing and prompt-caching pages. A 5-minute cache write costs 1.25x the input price. Claude Haiku 5.5 is "from" $0.10 / $0.50 (more beyond 100K tokens of prompt). */
const ROWS: Row[] = [
    { id: 'claude-fable-5-2', title: 'Claude Fable 5.2', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 8, output: 40, cacheRead: 0.2 },
    { id: 'claude-fable-5-1', title: 'Claude Fable 5.1', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 10, output: 50, cacheRead: 0.25 },
    { id: 'claude-fable-5', title: 'Claude Fable 5', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 10, output: 50, cacheRead: 1 },
    { id: 'claude-opus-5-6', title: 'Claude Opus 5.6', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 4, output: 20, cacheRead: 0.2 },
    { id: 'claude-opus-5-5', title: 'Claude Opus 5.5', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 4, output: 20, cacheRead: 0.2 },
    { id: 'claude-opus-5', title: 'Claude Opus 5', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 5, output: 25, cacheRead: 0.5 },
    { id: 'claude-opus-4-8', title: 'Claude Opus 4.8', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 5, output: 25, cacheRead: 0.5 },
    { id: 'claude-opus-4-7', title: 'Claude Opus 4.7', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 5, output: 25, cacheRead: 0.5 },
    { id: 'claude-opus-4-6', title: 'Claude Opus 4.6', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 5, output: 25, cacheRead: 0.5 },
    // Extended thinking only (a fixed budget): not the adaptive thinking this provider asks for
    { id: 'claude-opus-4-5', title: 'Claude Opus 4.5', contextWindow: 200 * K, maxOutput: 64 * K, reasoning: false, input: 5, output: 25, cacheRead: 0.5 },
    { id: 'claude-sonnet-5-6', title: 'Claude Sonnet 5.6', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 2, output: 10, cacheRead: 0.1 },
    { id: 'claude-sonnet-5-5', title: 'Claude Sonnet 5.5', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 2, output: 10, cacheRead: 0.1 },
    { id: 'claude-sonnet-5', title: 'Claude Sonnet 5', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 2, output: 10, cacheRead: 0.2 },
    { id: 'claude-sonnet-4-6', title: 'Claude Sonnet 4.6', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 3, output: 15, cacheRead: 0.3 },
    { id: 'claude-haiku-5-5', title: 'Claude Haiku 5.5', contextWindow: M, maxOutput: 128 * K, reasoning: true, input: 0.1, output: 0.5, cacheRead: 0.01 },
    { id: 'claude-haiku-4-5', title: 'Claude Haiku 4.5', contextWindow: 200 * K, maxOutput: 64 * K, reasoning: false, input: 1, output: 5, cacheRead: 0.1 },
];

function capabilitiesOf(row: Row): AiCapabilities {
    return {
        tools: true,
        parallelTools: true,
        streaming: true,
        images: true,
        files: true,
        reasoning: row.reasoning,
        structuredOutput: true,
        promptCaching: true,
        contextWindow: row.contextWindow,
        maxOutput: row.maxOutput,
        prices: { input: row.input, output: row.output, cacheRead: row.cacheRead, cacheWrite: round(row.input * 1.25), currency: 'USD' },
    };
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6;

const matchers = ROWS.map((row) => ({ row, pattern: new RegExp(`^${row.id}(?:-\\d{8})?$`) }));

/** The row of a model id (a dated snapshot matches its base id), if the table knows it. */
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

/** Every model of the table (what `models()` offers when the API cannot list). */
export function anthropicCapabilities(): AiModelInfo[] {
    return ROWS.map((row) => ({ id: row.id, title: row.title, capabilities: capabilitiesOf(row), listed: 'table' as const }));
}

/** A model of `GET /v1/models`: only the fields this provider reads. */
export interface ApiModel {
    id: string;
    display_name?: string;
    lifecycle?: string;
    max_input_tokens?: number | null;
    max_tokens?: number | null;
    capabilities?: Record<string, { supported?: boolean } | undefined> | null;
}

/** What a model the table does not know gets: no tools (so it cannot be the assistant model until an administrator adds it by hand), what the API says about images, PDFs and structured outputs. */
export function unknownCapabilities(api: ApiModel): AiCapabilities {
    const supported = (name: string): boolean => api.capabilities?.[name]?.supported === true;
    return {
        tools: false,
        parallelTools: false,
        streaming: true,
        images: supported('image_input'),
        files: supported('pdf_input'),
        reasoning: false,
        structuredOutput: supported('structured_outputs'),
        promptCaching: false,
        contextWindow: positive(api.max_input_tokens) ?? 200 * K,
        maxOutput: positive(api.max_tokens) ?? 4096,
    };
}

/** A model of the API list with its capabilities: the table's, its numbers replaced by the API's where it gives them. */
export function modelFromApi(api: ApiModel): AiModelInfo {
    const known = modelCapabilities(api.id);
    const capabilities = known
        ? { ...known, contextWindow: positive(api.max_input_tokens) ?? known.contextWindow, maxOutput: positive(api.max_tokens) ?? known.maxOutput }
        : unknownCapabilities(api);
    return { id: api.id, title: api.display_name || modelTitle(api.id) || api.id, capabilities, listed: 'api' };
}

const positive = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined);
