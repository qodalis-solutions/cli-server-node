/**
 * The tools the plugin gives the model itself (spec section 4.5): `tools_search`, `guide_search` and `guide_read`. They are not server tools (they are not
 * registered with the tool service, so the MCP endpoint does not list them); their class is read.
 */
import guideFile from './assistant-guide.json';
import type { AiToolInfo } from './tool-list';

/** One topic of the operator guide (`assistant-guide.json`, written by `web-cli/tools/build-assistant-guide.js`). */
export interface GuideTopic {
    topic: string;
    title: string;
    text: string;
}

/** The guide bundled with the plugin (built from `web-cli/docs/assistant`). */
export const BUNDLED_GUIDE: GuideTopic[] = guideFile as GuideTopic[];

/** The most tools `tools_search` answers with, and the most a conversation keeps loaded. */
export const TOOLS_SEARCH_LIMIT = 12;
/** The most `tools_search` may be asked for. */
export const TOOLS_SEARCH_MAX = 20;
/** The characters of a tool's description in the answer of `tools_search`. */
export const TOOLS_SEARCH_DESCRIPTION = 200;
export const MAX_LOADED_TOOLS = 40;

const info = (name: string, description: string, properties: Record<string, object>, required: string[]): AiToolInfo => ({
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    requiredPermissions: [],
    annotations: { readOnlyHint: true },
    provider: 'ai',
    hasPreview: false,
});

export const BUILTIN_TOOLS: AiToolInfo[] = [
    info(
        'tools_search',
        'Finds tools of this server by words of their name, description or plugin. The result lists their names and descriptions, and the tools are callable from your next step. Use it when the tool you need is not in your list.',
        { query: { type: 'string', description: 'Words to look for' }, limit: { type: 'integer', description: `The most tools to return (default ${TOOLS_SEARCH_LIMIT})` } },
        ['query'],
    ),
    info('guide_search', 'Searches the operator guide (how to do common requests on this server) for words; returns the matching topics.', { query: { type: 'string', description: 'Words to look for' } }, ['query']),
    info('guide_read', 'Reads one topic of the operator guide by its topic id.', { topic: { type: 'string', description: 'The topic id from guide_search' } }, ['topic']),
];

export const BUILTIN_NAMES: readonly string[] = BUILTIN_TOOLS.map((t) => t.name);

/** The words of a text: lower case, split on anything that is not a letter or a digit, the ones of one character dropped. */
const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);
/** Words of a guide search: split on white space only, as the guide always did. */
const guideWords = (text: string): string[] => text.toLowerCase().split(/\s+/).filter(Boolean);

const ordinalName = (a: AiToolInfo, b: AiToolInfo): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** The forms a query word is looked for in: itself, and without its final `s` when it is longer than 3 characters. */
const forms = (word: string): string[] => (word.length > 3 && word.endsWith('s') ? [word, word.slice(0, -1)] : [word]);

/** The score of a tool for the words: per word 3 for a segment of the name (split on `_`) or the provider id, else 2 for the name, else 1 for the description. */
function scoreOf(tool: AiToolInfo, wanted: readonly string[]): number {
    const name = tool.name.toLowerCase();
    const segments = name.split('_');
    const provider = tool.provider.toLowerCase();
    const description = tool.description.toLowerCase();
    let score = 0;
    for (const word of wanted) {
        const f = forms(word);
        if (f.some((x) => segments.includes(x) || x === provider)) score += 3;
        else if (f.some((x) => name.includes(x))) score += 2;
        else if (f.some((x) => description.includes(x))) score += 1;
    }
    return score;
}

/** The tools matching at least one word of the query with their scores: the highest score first, then by name; at most `limit`. */
export function rankTools(query: string, limit: number, visible: readonly AiToolInfo[]): { tool: AiToolInfo; score: number }[] {
    const wanted = words(query);
    return visible
        .map((tool) => ({ tool, score: scoreOf(tool, wanted) }))
        .filter((s) => s.score > 0)
        .sort((a, b) => b.score - a.score || ordinalName(a.tool, b.tool))
        .slice(0, limit);
}

/** The tools matching the query, best first; at most `limit`. */
export function searchTools(query: string, limit: number, visible: readonly AiToolInfo[]): AiToolInfo[] {
    return rankTools(query, limit, visible).map((s) => s.tool);
}

/** A word without its plural `s` (longer than 3 characters), so `report` finds the topic `reports` and the other way round. */
const stem = (w: string): string => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);

/**
 * The guide topic that fits the person's message best: per word of the message (same word rules as {@link rankTools}) 3 when it equals the topic id or a
 * word of its title, else 1 when the topic text contains it; the best topic with a score of 3 or more (ties: topic id, ordinal), never `overview`.
 */
export function pickGuideTopic(message: string, guide: readonly GuideTopic[]): GuideTopic | undefined {
    const wanted = words(message);
    let best: { topic: GuideTopic; score: number } | undefined;
    for (const topic of guide) {
        if (topic.topic === 'overview') continue;
        const id = stem(topic.topic.toLowerCase());
        const title = words(topic.title).map(stem);
        const text = topic.text.toLowerCase();
        let score = 0;
        for (const word of wanted) {
            const f = forms(word);
            if (f.some((x) => stem(x) === id || title.includes(stem(x)))) score += 3;
            else if (f.some((x) => text.includes(x))) score += 1;
        }
        if (score < 3) continue;
        if (!best || score > best.score || (score === best.score && topic.topic < best.topic.topic)) best = { topic, score };
    }
    return best?.topic;
}

/** The conversation's loaded tools after `found` were loaded: the newest last, the least recently used dropped past 40. */
export function mergeLoaded(loaded: readonly string[], found: readonly string[]): string[] {
    const next = loaded.filter((n) => !found.includes(n)).concat(found);
    return next.slice(Math.max(0, next.length - MAX_LOADED_TOOLS));
}

export interface BuiltinResult {
    text: string;
    isError: boolean;
    /** `tools_search`: the names to add to the conversation's loaded tools. */
    loaded?: string[];
}

const error = (text: string): BuiltinResult => ({ text, isError: true });

/** Runs a built-in tool. `visible` is what the person may use and the settings allow (what `tools_search` searches). */
export function runBuiltin(name: string, args: Record<string, unknown>, context: { visible: readonly AiToolInfo[]; guide: readonly GuideTopic[] }): BuiltinResult {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    switch (name) {
        case 'tools_search': {
            if (!query) return error("Invalid arguments for tool tools_search: argument 'query' must be a non-empty string");
            const limit = args.limit === undefined ? TOOLS_SEARCH_LIMIT : args.limit;
            if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) return error("Invalid arguments for tool tools_search: argument 'limit' must be a positive integer");
            const found = searchTools(query, Math.min(limit, TOOLS_SEARCH_MAX), context.visible);
            if (found.length === 0) return { text: `No tool matches "${query}". Try other words, or one word of the area (for example "flows").`, isError: false, loaded: [] };
            const cut = (d: string): string => (d.length > TOOLS_SEARCH_DESCRIPTION ? `${d.slice(0, TOOLS_SEARCH_DESCRIPTION - 1)}…` : d);
            const lines = found.map((t) => `${t.name}: ${cut(t.description)}`);
            return { text: [`Found ${found.length} tools; they are in your list from your next step:`, ...lines].join('\n'), isError: false, loaded: found.map((t) => t.name) };
        }
        case 'guide_search': {
            if (!query) return error("Invalid arguments for tool guide_search: argument 'query' must be a non-empty string");
            const wanted = guideWords(query);
            // Most words matched first, then the most mentions (so the topic about a word beats one that only names it), then the topic id.
            const mentions = (hay: string, w: string): number => hay.split(w).length - 1;
            const hits = context.guide
                .map((g) => {
                    const hay = `${g.topic} ${g.title} ${g.text}`.toLowerCase();
                    return { g, score: wanted.filter((w) => hay.includes(w)).length, count: wanted.reduce((n, w) => n + mentions(hay, w), 0) };
                })
                .filter((h) => h.score > 0)
                .sort((a, b) => b.score - a.score || b.count - a.count || (a.g.topic < b.g.topic ? -1 : 1))
                .slice(0, 5);
            return { text: hits.length ? hits.map((h) => `${h.g.topic}: ${h.g.title}`).join('\n') : `No topic of the guide matches "${query}".`, isError: false };
        }
        case 'guide_read': {
            const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
            if (!topic) return error("Invalid arguments for tool guide_read: argument 'topic' must be a non-empty string");
            const found = context.guide.find((g) => g.topic === topic);
            return found ? { text: `${found.title}\n\n${found.text}`, isError: false } : error(`Unknown topic: ${topic}. Topics: ${context.guide.map((g) => g.topic).join(', ')}`);
        }
        default:
            return error('Unknown tool');
    }
}
