/**
 * A site as a theme package (spec "Exporting a site as a theme"): the tokens as edited, the default header and footer, the pages and shared sections chosen, the pictures they
 * use (into `assets/`), and from the theme the site is on its stylesheets, scripts, block styles, own blocks and files, so the copy keeps working alone. Forms, menu items,
 * submissions, rows of collections, redirects and addresses are not part of it: a theme is a look, not a backup. Pure: the service reads the site and installs the result.
 */
import { deflateSync } from 'zlib';
import { warning, type SiteWarning } from './theme-apply';
import type { BlockNode, Catalog, Field, PackageFile, PageDocument, ThemeManifest, ThemeTokens } from '@qodalis/site-engine';

export interface ExportMedia {
    bytes: Buffer;
    alt: string;
    fileName: string;
    contentType: string;
}
export interface ExportInput {
    meta: { id: string; name: string; version: string; author: string; description: string };
    engineRange: string;
    tokens: ThemeTokens;
    menus: { header: string | null; footer: string | null };
    current?: { manifest: ThemeManifest; files: PackageFile[] };
    header?: { name: string; document: PageDocument };
    footer?: { name: string; document: PageDocument };
    pages: Array<{ id: string; /** The id of the page in the site (links in documents hold it). */ siteId?: string; name: string; description: string; slug: string; seo: { title: string; description: string }; document: PageDocument }>;
    sections: Array<{ id: string; name: string; document: PageDocument }>;
    /** Every page of the site by id with its title: a link to one that is not exported is reported with it. */
    pageTitles?: ReadonlyMap<string, string>;
    media: ReadonlyMap<string, ExportMedia>;
    /** The documents of every shared part of the site by id: a `shared` block is replaced by a copy of its part (a theme has no shared parts). */
    sharedParts?: ReadonlyMap<string, PageDocument>;
    /** The woff2 bytes of the site's own fonts by font id (`tokens.fonts.custom`); the ones the tokens use travel in the package. */
    customFonts?: ReadonlyMap<string, Uint8Array>;
    /** The licence text of the fonts that travel (written to `licenses/<font>.txt`); optional. */
    licence?: string;
    catalog: Catalog;
}

const IMAGE_EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/svg+xml': 'svg' };
/** What a package of the site's own making does not keep of the theme it started from. */
const DROPPED = [/^theme\.json$/, /^package\.json$/, /^parts\//, /^pages\//, /^sections\//, /^README\.md$/, /^screenshots\/(?!cover\.)/];

const text = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');

const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();
const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
};
const rgb = (hex: string | undefined, fallback: [number, number, number]): [number, number, number] => {
    const m = /^#([0-9a-f]{6})$/i.exec(hex ?? '');
    return m ? [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)] : fallback;
};

/** A 1600x1000 PNG in the colours of the theme (the background and a band of the primary colour): the cover when the site has none from a theme. */
export function coverPng(tokens: ThemeTokens): Buffer {
    const [W, H] = [1600, 1000];
    const bg = rgb(tokens.colors?.background, [255, 255, 255]);
    const surface = rgb(tokens.colors?.surface, [238, 238, 238]);
    const primary = rgb(tokens.colors?.primary, [30, 90, 160]);
    const raw = Buffer.alloc((W * 3 + 1) * H);
    for (let y = 0; y < H; y++) {
        const row = y * (W * 3 + 1);
        raw[row] = 0;
        const colour = y > H * 0.78 ? primary : y > H * 0.55 ? surface : bg;
        for (let x = 0; x < W; x++) raw.set(colour, row + 1 + x * 3);
    }
    const head = Buffer.alloc(13);
    head.writeUInt32BE(W, 0);
    head.writeUInt32BE(H, 4);
    head[8] = 8;
    head[9] = 2;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const slug = (value: string, max: number): string =>
    value
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, max)
        .replace(/-+$/g, '');

/** `[a-z][a-z0-9-]` ids of a list of names, unique (`about`, `about-2`). */
export function uniqueIds(names: string[], fallback: string, max = 40): string[] {
    const seen = new Set<string>();
    return names.map((name) => {
        const base = slug(name, max - 3) || fallback;
        let id = base;
        for (let i = 2; seen.has(id); i++) id = `${base}-${i}`;
        seen.add(id);
        return id;
    });
}

export function buildExport(input: ExportInput): { files: PackageFile[]; warnings: SiteWarning[] } {
    const warnings: SiteWarning[] = [];
    const files = new Map<string, Buffer | string>();
    for (const f of input.current?.files ?? []) if (!DROPPED.some((re) => re.test(f.path))) files.set(f.path, typeof f.content === 'string' ? f.content : Buffer.from(f.content));

    // pictures: media id -> `assets/<name>`
    const assetOf = new Map<string, string>();
    const bringPicture = (mediaId: string): string | undefined => {
        const known = assetOf.get(mediaId);
        if (known) return known;
        const media = input.media.get(mediaId);
        const ext = media && IMAGE_EXTENSIONS[media.contentType];
        if (!media || !ext) return undefined;
        const base = slug(media.fileName.replace(/\.[A-Za-z0-9]+$/, ''), 60) || 'picture';
        let path = `assets/${base}.${ext}`;
        for (let i = 2; files.has(path); i++) path = `assets/${base}-${i}.${ext}`;
        files.set(path, media.bytes);
        assetOf.set(mediaId, path);
        return path;
    };

    const byType = new Map(input.catalog.blocks.map((b) => [b.type, b]));
    // links in the documents hold the SITE's page ids: they map to the ids of the exported pages (a page that is not exported is named in the warning `link_left_out`)
    const pageIdOf = new Map(input.pages.map((p) => [p.siteId ?? p.id, p.id]));
    const leftOut = new Map<string, string>();
    const dropped = { menus: 0, shared: 0, pictures: 0 };
    let inlined = 0;
    let idCounter = 0;
    /** A copy of a block tree with new ids (a part used twice in one document would repeat them). */
    const freshIds = (blocks: BlockNode[]): BlockNode[] => blocks.map((b) => ({ ...b, id: `${String(b.id).slice(0, 24)}-s${++idCounter}`, ...(b.children ? { children: freshIds(b.children) } : {}) }));

    /** The settings of a block turned into a package's: pictures to paths (with their alt text next to them), page links to the exported pages, no form. */
    const settingsOf = (fields: Field[], values: Record<string, unknown>): Record<string, unknown> => {
        const out: Record<string, unknown> = { ...values };
        for (const f of fields) {
            const value = values[f.name];
            if (value === undefined) continue;
            if (f.type === 'media') {
                // only a set picture counts as left out: an empty value was never a picture
                if (value === '' || value === null) {
                    delete out[f.name];
                    continue;
                }
                const path = typeof value === 'string' ? bringPicture(value) : undefined;
                if (path) {
                    out[f.name] = path;
                    out[`${f.name}Alt`] = input.media.get(value as string)?.alt ?? '';
                } else {
                    delete out[f.name];
                    dropped.pictures++;
                }
            } else if (f.type === 'form') {
                delete out[f.name];
            } else if (f.type === 'link' && value && typeof value === 'object' && (value as { type?: unknown }).type === 'page') {
                const siteId = String((value as { pageId?: unknown }).pageId);
                const id = pageIdOf.get(siteId);
                if (!id) leftOut.set(siteId, input.pageTitles?.get(siteId) ?? siteId);
                out[f.name] = id ? { ...(value as object), type: 'page', pageId: id } : { type: 'url', url: '#' };
            } else if (f.type === 'list' && Array.isArray(value)) {
                out[f.name] = value.map((row) => (row && typeof row === 'object' ? settingsOf(f.itemFields ?? [], row as Record<string, unknown>) : row));
            }
        }
        return out;
    };
    // The own blocks of the theme the site was on are `<that id>:<name>`; in the copy they are `<new id>:<name>`
    const oldPrefix = input.current && input.current.manifest.id !== input.meta.id ? `${input.current.manifest.id}:` : undefined;
    const renamed = (type: string) => (oldPrefix && type.startsWith(oldPrefix) ? `${input.meta.id}:${type.slice(oldPrefix.length)}` : type);
    const convert = (blocks: BlockNode[] | undefined, depth = 0): BlockNode[] =>
        (blocks ?? []).flatMap((b) => {
            const def = byType.get(b.type);
            const settings = { ...((b.settings ?? {}) as Record<string, unknown>) };
            if (b.type === 'menu') {
                const id = settings.menu;
                const name = id && id === input.menus.header ? 'header' : id && id === input.menus.footer ? 'footer' : undefined;
                if (!name) {
                    dropped.menus++;
                    return [];
                }
                settings.menu = name;
            }
            if (b.type === 'shared') {
                // a theme has no shared parts: the block is replaced by a copy of the part where it was used (two levels of shared inside shared at most)
                const part = depth < 2 ? input.sharedParts?.get(String(settings.part)) : undefined;
                if (!part) {
                    dropped.shared++;
                    return [];
                }
                inlined++;
                return convert(freshIds(structuredClone(part.blocks ?? [])), depth + 1);
            }
            const style = b.style ? structuredClone(b.style) : undefined;
            for (const set of Object.values((style ?? {}) as Record<string, Record<string, unknown>>)) {
                if (set && typeof set.backgroundImage === 'string') {
                    const path = bringPicture(set.backgroundImage);
                    if (path) set.backgroundImage = path;
                    else delete set.backgroundImage;
                }
            }
            return [{ ...b, type: renamed(b.type), settings: def ? settingsOf(def.fields, settings) : settings, ...(style ? { style } : {}), ...(b.children ? { children: convert(b.children, depth) } : {}) } as BlockNode];
        });
    const documentOf = (doc: PageDocument): PageDocument => ({ ...doc, blocks: convert(doc.blocks) });

    // parts, pages, sections
    const parts: string[] = [];
    const defaults: NonNullable<ThemeManifest['defaults']> = {};
    for (const kind of ['header', 'footer'] as const) {
        const part = input[kind];
        if (!part) continue;
        files.set(`parts/${kind}.json`, JSON.stringify({ kind, name: part.name, document: documentOf(part.document) }, null, 2));
        parts.push(kind);
        defaults[kind] = kind;
    }
    for (const p of input.pages) {
        files.set(`pages/${p.id}.json`, JSON.stringify({ name: p.name, description: p.description, slug: p.slug, seo: p.seo, document: documentOf(p.document) }, null, 2));
        if (p.slug === '/') defaults.home = p.id;
    }
    for (const s of input.sections) files.set(`sections/${s.id}.json`, JSON.stringify({ name: s.name, category: 'Shared', blocks: documentOf(s.document).blocks }, null, 2));
    if (dropped.menus) warnings.push(warning('menu_left_out', `${dropped.menus} menu block(s) of other menus than the site's header and footer menu were left out`, { count: dropped.menus }));
    if (inlined) warnings.push(warning('shared_inlined', `${inlined} shared block(s) were replaced by a copy of their part (a theme has no shared parts)`, { count: inlined }));
    if (dropped.shared) warnings.push(warning('shared_left_out', `${dropped.shared} shared block(s) were left out (the part is gone or nested too deeply)`, { count: dropped.shared }));
    if (leftOut.size) warnings.push(warning('link_left_out', `${leftOut.size} page link(s) go to pages that are not part of the export (${[...leftOut.values()].slice(0, 5).map((t) => `"${t}"`).join(', ')}${leftOut.size > 5 ? ', ...' : ''}): they became "#"`, { count: leftOut.size, pages: [...leftOut.values()].slice(0, 20) }));
    if (dropped.pictures) warnings.push(warning('picture_left_out', `${dropped.pictures} picture(s) were left out (a type a package does not take, or a file that is gone)`, { count: dropped.pictures }));

    // tokens: as edited. A package keeps its fonts in `fonts`, not in `tokens.fonts.custom`: the site's own fonts the tokens use become `fonts/site-<id>.woff2`, an `@font-face` in the
    // manifest, and a stylesheet `css/site-fonts.css` that sets the body and heading family (a font the site has but does not use is left out)
    const tokens = structuredClone(input.tokens) as unknown as Record<string, unknown>;
    const custom = ((tokens.fonts as { custom?: Array<{ id: string; family: string; weight?: number }> } | undefined)?.custom) ?? [];
    const packageFonts: Array<{ family: string; file: string; weight: string; style: 'normal' }> = [];
    const families: Record<string, string> = {};
    for (const key of ['fontBody', 'fontHeading'] as const) {
        const id = /^custom:(.+)$/.exec(String(tokens[key]))?.[1];
        const font = custom.find((f) => f.id === id);
        const bytes = id ? input.customFonts?.get(id) : undefined;
        if (!font || !bytes) {
            if (id) {
                warnings.push(warning('font_not_exported', `the font "${id}" of the site is gone, its text uses a standard font`, { font: id }));
                tokens[key] = key === 'fontBody' ? 'humanist' : 'classic';
            }
            continue;
        }
        const path = `fonts/site-${font.id}.woff2`;
        if (!files.has(path)) {
            files.set(path, Buffer.from(bytes));
            packageFonts.push({ family: font.family, file: path, weight: String(font.weight ?? 400), style: 'normal' });
            warnings.push(warning('font_included', `This theme includes the font ${font.family}. Make sure its licence allows redistribution before you share the package.`, { font: font.family }));
            if (input.licence) files.set(`licenses/site-${font.id}.txt`, input.licence.slice(0, 60000));
        }
        families[key] = font.family;
        tokens[key] = key === 'fontBody' ? 'humanist' : 'classic';
    }
    let fontCss: string | undefined;
    if (Object.keys(families).length) {
        const q = (family: string) => `"${family.replace(/["\\]/g, '')}"`;
        fontCss = `:root {\n${families.fontBody ? `  --qs-font-body: ${q(families.fontBody)}, system-ui, sans-serif;\n` : ''}${families.fontHeading ? `  --qs-font-heading: ${q(families.fontHeading)}, system-ui, sans-serif;\n` : ''}}\n`;
        files.set('css/site-fonts.css', fontCss);
    }
    delete tokens.fonts;

    const current = input.current?.manifest;
    const manifest: Record<string, unknown> = {
        api: 1,
        id: input.meta.id,
        name: input.meta.name,
        version: input.meta.version,
        author: input.meta.author,
        description: input.meta.description,
        ...(current?.license ? { license: current.license } : {}),
        engine: input.engineRange,
        tokens,
        ...(current?.schemes ? { schemes: current.schemes } : {}),
        ...(current?.fonts || packageFonts.length ? { fonts: [...(current?.fonts ?? []), ...packageFonts] } : {}),
        ...(current?.css || fontCss ? { css: [...(current?.css ?? []), ...(fontCss ? ['css/site-fonts.css'] : [])] } : {}),
        ...(current?.js ? { js: current.js } : {}),
        ...(current?.blockStyles ? { blockStyles: current.blockStyles } : {}),
        ...(current?.blocks ? { blocks: current.blocks.map((b) => ({ ...b, type: renamed(b.type) })) } : {}),
        ...(parts.length ? { parts } : {}),
        ...(input.pages.length ? { pages: input.pages.map((p) => p.id) } : {}),
        ...(input.sections.length ? { sections: input.sections.map((s) => s.id) } : {}),
        ...(Object.keys(defaults).length ? { defaults } : {}),
    };
    files.set('theme.json', text(manifest));
    files.set('package.json', text({
        name: `site-theme-${input.meta.id}`,
        version: input.meta.version,
        description: input.meta.description,
        keywords: ['qodalis-site-theme'],
        qodalis: { kind: 'site-theme' },
        license: current?.license ?? 'UNLICENSED',
    }));
    if (!['screenshots/cover.png', 'screenshots/cover.jpg', 'screenshots/cover.webp'].some((p) => files.has(p))) files.set('screenshots/cover.png', coverPng(input.tokens));

    return { files: [...files].map(([path, content]) => ({ path, content: typeof content === 'string' ? content : new Uint8Array(content) })), warnings };
}
