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
export const TOOLS_SEARCH_LIMIT = 8;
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
        'Finds tools of this server by words of their name, description or plugin, and adds them to your tool list from the next step. Use it when the tool you need is not in your list.',
        { query: { type: 'string', description: 'Words to look for' }, limit: { type: 'integer', description: `The most tools to return (default ${TOOLS_SEARCH_LIMIT})` } },
        ['query'],
    ),
    info('guide_search', 'Searches the operator guide (how to do common requests on this server) for words; returns the matching topics.', { query: { type: 'string', description: 'Words to look for' } }, ['query']),
    info('guide_read', 'Reads one topic of the operator guide by its topic id.', { topic: { type: 'string', description: 'The topic id from guide_search' } }, ['topic']),
];

export const BUILTIN_NAMES: readonly string[] = BUILTIN_TOOLS.map((t) => t.name);

const words = (text: string): string[] => text.toLowerCase().split(/\s+/).filter(Boolean);

/** The tools matching at least one of the words, the ones matching most words first, then by name; at most `limit`. */
export function searchTools(query: string, limit: number, visible: readonly AiToolInfo[]): AiToolInfo[] {
    const wanted = words(query);
    const scored = visible
        .map((tool) => {
            const hay = `${tool.name} ${tool.description} ${tool.provider}`.toLowerCase();
            return { tool, score: wanted.filter((w) => hay.includes(w)).length };
        })
        .filter((s) => s.score > 0)
        .sort((a, b) => b.score - a.score || (a.tool.name < b.tool.name ? -1 : a.tool.name > b.tool.name ? 1 : 0));
    return scored.slice(0, limit).map((s) => s.tool);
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
            const found = searchTools(query, Math.min(limit, 20), context.visible);
            if (found.length === 0) return { text: `No tool matches "${query}".`, isError: false, loaded: [] };
            const text = found.map((t) => `${t.name} (${t.provider})\n${t.description}\nArguments: ${JSON.stringify(t.inputSchema)}`).join('\n\n');
            return { text, isError: false, loaded: found.map((t) => t.name) };
        }
        case 'guide_search': {
            if (!query) return error("Invalid arguments for tool guide_search: argument 'query' must be a non-empty string");
            const wanted = words(query);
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
