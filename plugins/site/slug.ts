const FOLDS: Record<string, string> = { 'ß': 'ss', 'æ': 'ae', 'Æ': 'ae', 'œ': 'oe', 'Œ': 'oe', 'ø': 'o', 'Ø': 'o', 'đ': 'd', 'Đ': 'd', 'ł': 'l', 'Ł': 'l', 'ħ': 'h', 'ı': 'i', 'þ': 'th' };

/** A slug from text: ASCII-folded (`ț` -> `t`, `ä` -> `a`), lowercase, `[a-z0-9-]`, at most 100 characters. Empty when nothing is usable. */
export function slugify(text: string): string {
    return text
        .replace(/[ßæÆœŒøØđĐłŁħıþ]/g, (c) => FOLDS[c] ?? c)
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 100)
        .replace(/-+$/g, '');
}

export const SLUG_PATTERN = /^[a-z0-9-]{1,100}$/;

/** `base`, `base-2`, `base-3`, ... the first one `taken` does not refuse (a number is added within the 100 characters). */
export async function uniqueSlug(base: string, taken: (slug: string) => boolean | Promise<boolean>): Promise<string> {
    const root = base.slice(0, 100).replace(/-+$/g, '') || 'page';
    let slug = root;
    for (let n = 2; await taken(slug); n++) {
        const suffix = `-${n}`;
        slug = `${root.slice(0, 100 - suffix.length).replace(/-+$/g, '')}${suffix}`;
    }
    return slug;
}
const FOLDS: Record<string, string> = { 'ß': 'ss', 'æ': 'ae', 'Æ': 'ae', 'œ': 'oe', 'Œ': 'oe', 'ø': 'o', 'Ø': 'o', 'đ': 'd', 'Đ': 'd', 'ł': 'l', 'Ł': 'l', 'ħ': 'h', 'ı': 'i', 'þ': 'th' };

/** A slug from text: ASCII-folded (`ț` -> `t`, `ä` -> `a`), lowercase, `[a-z0-9-]`, at most 100 characters. Empty when nothing is usable. */
export function slugify(text: string): string {
    return text
        .replace(/[ßæÆœŒøØđĐłŁħıþ]/g, (c) => FOLDS[c] ?? c)
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 100)
        .replace(/-+$/g, '');
}

export const SLUG_PATTERN = /^[a-z0-9-]{1,100}$/;

/** `base`, `base-2`, `base-3`, ... the first one `taken` does not refuse. */
export async function uniqueSlug(base: string, taken: (slug: string) => boolean | Promise<boolean>): Promise<string> {
    const root = base.slice(0, 90).replace(/-+$/g, '') || 'page';
    let slug = root;
    for (let n = 2; await taken(slug); n++) slug = `${root}-${n}`;
    return slug;
}
