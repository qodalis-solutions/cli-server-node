import { createHash } from 'crypto';
import { catalog, type BlockNode, type Field, type PageDocument, type SiteBundle } from '@qodalis/site-engine';

export interface DocumentRefs {
    media: Set<string>;
    forms: Set<string>;
    pages: Set<string>;
}

/** The media, form and page ids a document points at (by the catalogue's field types, also inside list rows). */
export function collectRefs(doc: PageDocument): DocumentRefs {
    const refs: DocumentRefs = { media: new Set(), forms: new Set(), pages: new Set() };
    const byType = new Map(catalog.blocks.map((b) => [b.type, b]));
    const visitValue = (field: Field, value: unknown) => {
        if (value === undefined || value === null) return;
        if (field.type === 'media' && typeof value === 'string' && value) refs.media.add(value);
        else if (field.type === 'form' && typeof value === 'string' && value) refs.forms.add(value);
        else if (field.type === 'link' && typeof value === 'object' && (value as { type?: unknown }).type === 'page' && typeof (value as { pageId?: unknown }).pageId === 'string') refs.pages.add((value as { pageId: string }).pageId);
        else if (field.type === 'list' && Array.isArray(value)) {
            for (const row of value) {
                if (row && typeof row === 'object') for (const f of field.itemFields ?? []) visitValue(f, (row as Record<string, unknown>)[f.name]);
            }
        }
    };
    const visit = (blocks: BlockNode[] | undefined) => {
        for (const block of blocks ?? []) {
            const def = byType.get(block.type);
            for (const field of def?.fields ?? []) visitValue(field, block.settings?.[field.name]);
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

/** The stamp of a bundle: SHA-256 of its canonical serialization (what the server made, so a client's build can be checked against it). */
export function stampOf(bundle: SiteBundle): string {
    return sha256(canonicalJson(bundle));
}
