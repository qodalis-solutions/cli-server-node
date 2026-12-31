import { createHash } from 'crypto';
import { catalog, type Catalog, type BlockNode, type Field, type PageDocument, type SiteBundle } from '@qodalis/site-engine';

export interface DocumentRefs {
    media: Set<string>;
    forms: Set<string>;
    pages: Set<string>;
    /** Part ids of `part` fields (`shared` blocks) and menu ids of `menu` fields. */
    parts: Set<string>;
    menus: Set<string>;
    /** Palette colour ids of `palette:<id>` style values. */
    palettes: Set<string>;
}

/** The media, form and page ids a document points at (by the catalogue's field types, also inside list rows). */
export function collectRefs(doc: PageDocument, forCatalog: Catalog = catalog): DocumentRefs {
    const refs: DocumentRefs = { media: new Set(), forms: new Set(), pages: new Set(), parts: new Set(), menus: new Set(), palettes: new Set() };
    const byType = new Map(forCatalog.blocks.map((b) => [b.type, b]));
    const visitValue = (field: Field, value: unknown) => {
        if (value === undefined || value === null) return;
        if (field.type === 'media' && typeof value === 'string' && value) refs.media.add(value);
        else if (field.type === 'form' && typeof value === 'string' && value) refs.forms.add(value);
        else if (field.type === 'part' && typeof value === 'string' && value) refs.parts.add(value);
        else if (field.type === 'menu' && typeof value === 'string' && value) refs.menus.add(value);
        else if (field.type === 'link' && typeof value === 'object' && (value as { type?: unknown }).type === 'page' && typeof (value as { pageId?: unknown }).pageId === 'string') refs.pages.add((value as { pageId: string }).pageId);
        else if (field.type === 'list' && Array.isArray(value)) {
            for (const row of value) {
                if (row && typeof row === 'object') for (const f of field.itemFields ?? []) visitValue(f, (row as Record<string, unknown>)[f.name]);
            }
        }
    };
    /** `style` = `{ base?, tablet?, mobile? }` of enumerated values: `backgroundImage` is a media id, `palette:<id>` a colour of the theme. */
    const visitStyle = (style: unknown) => {
        if (!style || typeof style !== 'object') return;
        for (const set of Object.values(style as Record<string, unknown>)) {
            if (!set || typeof set !== 'object') continue;
            for (const [key, value] of Object.entries(set as Record<string, unknown>)) {
                if (typeof value !== 'string' || !value) continue;
                if (key === 'backgroundImage') refs.media.add(value);
                else if (value.startsWith('palette:')) refs.palettes.add(value.slice('palette:'.length));
            }
        }
    };
    const visit = (blocks: BlockNode[] | undefined) => {
        for (const block of blocks ?? []) {
            const def = byType.get(block.type);
            for (const field of def?.fields ?? []) visitValue(field, block.settings?.[field.name]);
            visitStyle(block.style);
            visit(block.children);
        }
    };
    visit(doc?.blocks);
    return refs;
}

/** JSON with the keys of every object sorted: the same value gives the same text whatever the order the keys were made in. */
export function canonicalJson(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
        .filter((k) => object[k] !== undefined)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonicalJson(object[k])}`)
        .join(',')}}`;
}

export const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');

/**
 * The bundle as JSON: the pictures and fonts of its theme (bytes in memory) are `{ path, content: <base64>, encoding: 'base64' }`; a client that builds turns them back into
 * bytes before it gives the bundle to the engine. Everything else is the bundle as is.
 */
export function wireBundle(bundle: SiteBundle): Record<string, unknown> {
    if (!bundle.theme && !bundle.packs?.length) return bundle as unknown as Record<string, unknown>;
    const wire = (f: { path: string; content: Uint8Array | string }) => (typeof f.content === 'string' ? f : { path: f.path, content: Buffer.from(f.content).toString('base64'), encoding: 'base64' });
    return {
        ...bundle,
        ...(bundle.theme ? { theme: { ...bundle.theme, files: bundle.theme.files.map(wire) } } : {}),
        ...(bundle.packs?.length ? { packs: bundle.packs.map((p) => ({ ...p, files: p.files.map(wire) })) } : {}),
    };
}

/** The stamp of a bundle: SHA-256 of its canonical serialization in its wire form (what the server made, so a client's build can be checked against it). */
export function stampOf(bundle: SiteBundle): string {
    return sha256(canonicalJson(wireBundle(bundle)));
}
