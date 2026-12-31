/**
 * Which tools the model gets (spec section 4.5): the visible ones filtered by the settings, then, past 40, a selection. Pure functions; the vectors file
 * (`toolList`) holds the cases the three servers share.
 */

/** A tool as the assistant sees it (what `QdTools.list` gives, less what the assistant does not read). */
export interface AiToolInfo {
    name: string;
    description: string;
    inputSchema: object;
    requiredPermissions: string[];
    annotations?: object;
    /** The provider (plugin) that supplies the tool; the page context names one. */
    provider: string;
    hasPreview: boolean;
}

/** The built-ins are not counted in the areas. */
const BUILTIN_TOOL_NAMES = ['tools_search', 'guide_search', 'guide_read'];

/** The most tools listed to the model before it has to search for the others. */
export const MAX_LISTED_TOOLS = 40;
/** The shell tools: they are left out of the list unless the setting `shell` is on. */
export const SHELL_TOOLS = ['shell_run', 'shell_start', 'shell_read', 'shell_stop'];

/** A list entry matches a name when they are equal, or the entry ends in `*` and is a prefix of the name; case is ignored. */
export function matchesList(name: string, list: readonly string[]): boolean {
    const n = name.toLowerCase();
    return list.some((entry) => {
        const e = entry.toLowerCase();
        return e.endsWith('*') ? n.startsWith(e.slice(0, -1)) : n === e;
    });
}

/** The visible tools after the settings: the allow-list `tools` (empty: all), then `exclude`, and no shell tool unless `shell`. */
export function filterVisible(tools: readonly AiToolInfo[], settings: { tools: readonly string[]; exclude: readonly string[]; shell: boolean }): AiToolInfo[] {
    return tools.filter((t) => {
        if (!settings.shell && SHELL_TOOLS.includes(t.name)) return false;
        if (settings.tools.length > 0 && !matchesList(t.name, settings.tools)) return false;
        return !matchesList(t.name, settings.exclude);
    });
}

const ordinal = (a: AiToolInfo, b: AiToolInfo): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * The tools of one model call. Up to 40 visible: all of them and the built-ins. More: the built-ins, `server_info`, the tools of the provider that owns the
 * current page, and the tools the conversation loaded (the ones no longer visible are dropped). Sorted by name (ordinal) so the prompt prefix is stable.
 */
export function selectTools(i: { visible: readonly AiToolInfo[]; builtin: readonly AiToolInfo[]; pagePlugin?: string; loaded: readonly string[] }): AiToolInfo[] {
    const chosen = new Map<string, AiToolInfo>();
    const add = (t: AiToolInfo) => {
        if (!chosen.has(t.name)) chosen.set(t.name, t);
    };
    for (const t of i.builtin) add(t);
    if (i.visible.length <= MAX_LISTED_TOOLS) {
        for (const t of i.visible) add(t);
    } else {
        for (const t of i.visible) {
            if (t.name === 'server_info' || (i.pagePlugin !== undefined && t.provider === i.pagePlugin) || i.loaded.includes(t.name)) add(t);
        }
    }
    return [...chosen.values()].sort(ordinal);
}

/** The most single tools named in the areas text. */
const MAX_SINGLE_TOOLS = 30;

/** The areas of the visible tools for the instructions; undefined when all of them are listed anyway (at most MAX_LISTED_TOOLS). */
export function toolAreas(visible: readonly AiToolInfo[]): string | undefined {
    if (visible.length <= MAX_LISTED_TOOLS) return undefined;
    const counts = new Map<string, number>();
    for (const t of visible) {
        if (BUILTIN_TOOL_NAMES.includes(t.name)) continue;
        const i = t.name.indexOf('_');
        const area = (i < 0 ? t.name : t.name.slice(0, i)).toLowerCase();
        counts.set(area, (counts.get(area) ?? 0) + 1);
    }
    const ordinalStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    const many = [...counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1] || ordinalStr(a[0], b[0]));
    const singles = [...counts].filter(([, n]) => n === 1).map(([a]) => a).sort(ordinalStr);
    if (many.length === 0 && singles.length === 0) return undefined;
    let text = `Tools of this server by area (find and load them with tools_search): ${many.map(([a, n]) => `${a} ${n}`).join(', ')}.`;
    if (singles.length > 0) text += ` Single tools: ${singles.slice(0, MAX_SINGLE_TOOLS).join(', ')}${singles.length > MAX_SINGLE_TOOLS ? ', …' : ''}.`;
    return text;
}
