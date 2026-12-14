/** Characters that do not decompose with NFKD. */
const FOLDS: Record<string, string> = {
    'ß': 'ss', 'æ': 'ae', 'Æ': 'ae', 'œ': 'oe', 'Œ': 'oe', 'ø': 'o', 'Ø': 'o', 'đ': 'd', 'Đ': 'd', 'ł': 'l', 'Ł': 'l', 'ħ': 'h', 'ı': 'i', 'þ': 'th',
};

/**
 * A slug from text: ASCII-folded (`ț` -> `t`, `ä` -> `a`), lowercase, `[a-z0-9-]`, at most 200 characters. Empty when the text
 * has nothing usable (the caller then uses a fallback).
 */
export function slugify(text: string): string {
    const folded = text
        .replace(/[ßæÆœŒøØđĐłŁħıþ]/g, (c) => FOLDS[c] ?? c)
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '');
    return folded
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 200)
        .replace(/-+$/g, '');
}

export const SLUG_PATTERN = /^[a-z0-9-]{1,200}$/;

/** `base`, `base-2`, `base-3`, ... the first one `taken` does not refuse. */
export async function uniqueSlug(base: string, taken: (slug: string) => Promise<boolean>): Promise<string> {
    const root = base.slice(0, 190).replace(/-+$/g, '') || 'item';
    let slug = root;
    for (let n = 2; await taken(slug); n++) slug = `${root}-${n}`;
    return slug;
}
