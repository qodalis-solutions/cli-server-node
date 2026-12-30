/**
 * Pure helpers of applying a theme to a site (the rules are in "Themes rules" of CHOICES.md): the tokens a theme and a scheme give, the demo menus of a theme's parts
 * mapped to the site's own, and the package paths and page links of a theme's pages mapped to the site's media and pages.
 */
import { packageMediaAlt, type BlockNode, type PageDocument, type ThemeManifest, type ThemeTokens } from '@qodalis/site-engine';

const PACKAGE_PATH = /^assets\/[a-z0-9._/-]+$/;

/** The tokens of a theme with a scheme on top: the scheme's colours replace the colours one by one, any other key it names replaces the theme's. */
export function tokensOf(manifest: Pick<ThemeManifest, 'tokens' | 'schemes'>, schemeId: string | null | undefined): ThemeTokens {
    const base = structuredClone(manifest.tokens) as unknown as Record<string, unknown>;
    const scheme = schemeId ? manifest.schemes?.find((s) => s.id === schemeId) : undefined;
    for (const [key, value] of Object.entries((scheme?.tokens ?? {}) as Record<string, unknown>)) {
        const current = base[key];
        base[key] = key === 'colors' || key === 'darkColors' ? { ...(current as object), ...(value as object) } : structuredClone(value);
    }
    return base as unknown as ThemeTokens;
}

/** Keeps what the site has of its own in the tokens a theme brings: the fonts it uploaded, and the palette colours its pages still use (appended when the theme has not got them). */
export function keepSiteOwn(next: ThemeTokens, site: ThemeTokens, usedPalette: ReadonlySet<string>): { tokens: ThemeTokens; keptColours: string[] } {
    const out = structuredClone(next) as Record<string, any>;
    const own = (site as Record<string, any>).fonts?.custom;
    if (Array.isArray(own) && own.length) out.fonts = { ...(out.fonts ?? {}), custom: structuredClone(own) };
    const palette: Array<{ id: string }> = Array.isArray(out.palette) ? out.palette : [];
    const have = new Set(palette.map((c) => c.id));
    const kept: string[] = [];
    for (const colour of ((site as Record<string, any>).palette ?? []) as Array<{ id: string }>) {
        if (usedPalette.has(colour.id) && !have.has(colour.id)) {
            palette.push(structuredClone(colour));
            kept.push(colour.id);
        }
    }
    if (kept.length) out.palette = palette;
    return { tokens: out as ThemeTokens, keptColours: kept.sort() };
}

export const walk = (blocks: BlockNode[] | undefined, visit: (b: BlockNode) => BlockNode | null): BlockNode[] =>
    (blocks ?? []).flatMap((b) => {
        const mapped = visit(b);
        if (!mapped) return [];
        return [mapped.children ? { ...mapped, children: walk(mapped.children, visit) } : mapped];
    });

/** The demo menus of a theme part (`header` and `footer`) become the site's own menus; a menu block whose menu the site has not got is left out. */
export function mapMenus(doc: PageDocument, menus: { header: string | null; footer: string | null }): { document: PageDocument; dropped: number } {
    let dropped = 0;
    const blocks = walk(structuredClone(doc.blocks), (b) => {
        if (b.type !== 'menu') return b;
        const wanted = (b.settings as Record<string, unknown> | undefined)?.menu;
        const id = wanted === 'header' ? menus.header : wanted === 'footer' ? menus.footer : null;
        if (!id) {
            dropped++;
            return null;
        }
        return { ...b, settings: { ...(b.settings as object), menu: id } };
    });
    return { document: { ...doc, blocks }, dropped };
}

/** The package paths (`assets/x.svg`) a page document of a theme names in its settings and background images, each with the alt text the package declares for it (`imageAlt` next to the field): a string (`""` = decorative) or null when the package says nothing. */
export function packagePathsOf(doc: PageDocument): Map<string, string | null> {
    const out = new Map<string, string | null>();
    const isPath = (x: unknown): x is string => typeof x === 'string' && PACKAGE_PATH.test(x);
    const visitObject = (values: Record<string, unknown>) => {
        for (const [name, value] of Object.entries(values)) {
            if (isPath(value)) {
                if (!out.has(value)) out.set(value, packageMediaAlt(values, name));
            } else if (Array.isArray(value)) {
                for (const row of value) if (row && typeof row === 'object') visitObject(row as Record<string, unknown>);
            }
        }
    };
    walk(structuredClone(doc.blocks), (b) => {
        visitObject((b.settings ?? {}) as Record<string, unknown>);
        for (const set of Object.values((b.style ?? {}) as Record<string, unknown>)) {
            if (set && typeof set === 'object' && isPath((set as Record<string, unknown>).backgroundImage)) {
                const path = (set as Record<string, unknown>).backgroundImage as string;
                if (!out.has(path)) out.set(path, null);
            }
        }
        return b;
    });
    return out;
}

/** A warning of an apply, an add, a create or an export: a stable `code`, the English `message` and the values it names (`params`), so a client can translate it. */
export interface SiteWarning {
    code: string;
    message: string;
    params: Record<string, string | number | string[]>;
}

export const warning = (code: string, message: string, params: SiteWarning['params'] = {}): SiteWarning => ({ code, message, params });

/** The first path segments the server always answers under (the API, the sockets, the Console, the plugin's assets); the server's own list of mounts is added to them (`server.mounts`). A site page or link cannot live there. */
export const RESERVED_ADDRESS_SEGMENTS = ['api', 'ws', 'qd', 'assets'] as const;

/** Whether a path of this server (`/api/...`) is under a reserved prefix. Query and fragment are ignored; only paths that start with a single `/` count. */
export function isReservedAddress(path: string, extra: readonly string[] = []): boolean {
    const first = firstSegment(path.trim());
    // an address that still holds a dot segment after one decode, or does not decode, is refused too: a browser would resolve it somewhere else
    if (first === undefined) return /^\/(?!\/)/.test(path.trim());
    return (RESERVED_ADDRESS_SEGMENTS as readonly string[]).includes(first) || extra.includes(first);
}

/**
 * The first segment of a path as a browser would reach it: the address is cut at `?` or `#`, backslashes read as slashes, percent escapes decoded once, `.` and `..` resolved
 * and slashes collapsed, then lower-cased. `undefined` for an address that is not a root path, or whose segments still hold a dot segment after the decode (`%252e`).
 */
export function firstSegment(path: string): string | undefined {
    if (!/^[/\\](?![/\\])/.test(path)) return undefined;
    let raw = path.replace(/[?#].*$/s, '').replace(/\\/g, '/');
    try {
        raw = decodeURIComponent(raw);
    } catch {
        return undefined;
    }
    const out: string[] = [];
    for (const part of raw.split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') out.pop();
        else out.push(part);
    }
    // a dot segment hidden under a second layer of escapes is not resolved here: refuse it as reserved
    if (out.some((p) => /^(%2e|\.)+$/i.test(p) && /%2e/i.test(p))) return undefined;
    return out[0]?.toLowerCase() ?? '';
}

/** The link targets (`{ type: 'url', url: '/api/x' }`) anywhere in a JSON value that point under a reserved prefix of the server. */
export function reservedTargets(value: unknown, found: string[] = [], extra: readonly string[] = []): string[] {
    if (Array.isArray(value)) for (const x of value) reservedTargets(x, found, extra);
    else if (value && typeof value === 'object') {
        const o = value as Record<string, unknown>;
        if (o.type === 'url' && typeof o.url === 'string' && isReservedAddress(o.url, extra)) found.push(o.url);
        for (const x of Object.values(o)) reservedTargets(x, found, extra);
    }
    return found;
}

/** Whether a document has a form block that names no form (a page of a theme cannot know the forms of the site that will use it). */
export function hasOpenForm(doc: PageDocument): boolean {
    let open = false;
    walk(structuredClone(doc.blocks), (b) => {
        if (b.type === 'form' && !(b.settings as Record<string, unknown> | undefined)?.form) open = true;
        return b;
    });
    return open;
}

/** Replaces package paths and the page ids of links in a document: `media` maps a path to a media id, `pages` a theme page id to the site's page id (a link to another page becomes `#`). */
export function remapDocument(doc: PageDocument, media: ReadonlyMap<string, string>, pages: ReadonlyMap<string, string>, formId?: string): PageDocument {
    const withForm = (b: BlockNode, settings: BlockNode['settings']): BlockNode['settings'] => (b.type === 'form' && formId && !(settings as Record<string, unknown>)?.form ? ({ ...settings, form: formId } as BlockNode['settings']) : settings);
    const mapValue = (value: unknown): unknown => {
        // a picture of the package that was not brought into the site (its type is not a site's) is left empty
        if (typeof value === 'string') return PACKAGE_PATH.test(value) ? (media.get(value) ?? '') : value;
        if (Array.isArray(value)) return value.map(mapValue);
        if (value && typeof value === 'object') {
            const o = value as Record<string, unknown>;
            if (o.type === 'page' && typeof o.pageId === 'string') {
                const id = pages.get(o.pageId);
                return id ? { ...o, pageId: id } : { type: 'url', url: '#' };
            }
            return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, mapValue(x)]));
        }
        return value;
    };
    return { ...doc, blocks: walk(structuredClone(doc.blocks), (b) => ({ ...b, settings: withForm(b, mapValue(b.settings) as BlockNode['settings']), ...(b.style ? { style: mapValue(b.style) as BlockNode['style'] } : {}) })) };
}
