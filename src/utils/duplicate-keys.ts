/**
 * Finds a key given twice in a JSON text. `JSON.parse` keeps the last one silently; the write routes of the vault, the connections and the data
 * explorer sources refuse the body instead, so the same body means the same on every server.
 *
 * Looks at the top level of the object and one level down in the values of `settings` and `fields` (reported as `settings.host`).
 * Tolerant: a text that is not JSON answers `undefined` (the body parser reports that itself).
 */
export const DUPLICATE_KEY_NESTED = ['settings', 'fields'];

export function findDuplicateKey(text: string): string | undefined {
    let i = 0;
    const ws = (): void => {
        while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
    };
    const str = (): string => {
        const start = i;
        i++;
        while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
        i++;
        return JSON.parse(text.slice(start, i)) as string;
    };
    /** Skips a value; with `depth` > 0 and an object, looks for duplicates in it. */
    const value = (depth: number, prefix: string): string | undefined => {
        ws();
        const c = text[i];
        if (c === '"') {
            str();
            return undefined;
        }
        if (c === '{') {
            i++;
            const seen = new Set<string>();
            ws();
            if (text[i] === '}') {
                i++;
                return undefined;
            }
            let found: string | undefined;
            for (;;) {
                ws();
                const key = str();
                ws();
                if (text[i] !== ':') throw new Error('not json');
                i++;
                if (depth >= 0 && seen.has(key) && found === undefined) found = prefix + key;
                seen.add(key);
                const inner = value(depth > 0 && DUPLICATE_KEY_NESTED.includes(key) ? depth - 1 : -1, `${prefix}${key}.`);
                if (found === undefined && inner !== undefined) found = inner;
                ws();
                if (text[i] === ',') {
                    i++;
                    continue;
                }
                if (text[i] === '}') {
                    i++;
                    return found;
                }
                throw new Error('not json');
            }
        }
        if (c === '[') {
            i++;
            ws();
            if (text[i] === ']') {
                i++;
                return undefined;
            }
            for (;;) {
                value(-1, '');
                ws();
                if (text[i] === ',') {
                    i++;
                    continue;
                }
                if (text[i] === ']') {
                    i++;
                    return undefined;
                }
                throw new Error('not json');
            }
        }
        // number, true, false, null
        const m = /^[^\s,\]}]+/.exec(text.slice(i));
        if (!m) throw new Error('not json');
        i += m[0].length;
        return undefined;
    };
    try {
        ws();
        // depth 1: the top level object looks into settings / fields (their own objects use depth 0: no deeper)
        return text[i] === '{' ? value(1, '') : undefined;
    } catch {
        return undefined;
    }
}
