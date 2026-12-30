/**
 * The data regions of a built page: `<!--qs:list {json}-->` and `<!--qs:item {json}-->`. The JSON escapes `-`, `<` and `>`, so a region never holds `-->` itself and ends at the
 * first `-->` after it. Found by `indexOf` (never by a lazy regular expression, which is quadratic on a page of unclosed markers): one pass, linear in the page.
 */
export interface Region {
    kind: 'list' | 'item';
    /** The text of the JSON object between the kind and `-->`. */
    json: string;
}

export interface RegionScan {
    regions: Region[];
    /** The first problem: a `<!--qs:list` or `<!--qs:item` marker that is not followed by ` {`, has no closing `-->`, or holds JSON that is not an object. Absent: every marker is well formed. */
    error?: string;
}

const MARKER = '<!--qs:';

export function scanRegions(text: string): RegionScan {
    const regions: Region[] = [];
    let from = text.indexOf(MARKER);
    while (from !== -1) {
        const kindEnd = from + MARKER.length;
        const word = text.startsWith('list', kindEnd) ? 'list' : text.startsWith('item', kindEnd) ? 'item' : undefined;
        if (!word) {
            // another directive of the engine (`if`, `each`, `empty`, `pager` and their closers): not a region
            from = text.indexOf(MARKER, kindEnd);
            continue;
        }
        const kind = text.startsWith(' {', kindEnd + 4) ? word : undefined;
        if (!kind) return { regions, error: `a data region marker at offset ${from} is not <!--qs:list {...}--> or <!--qs:item {...}-->` };
        const start = kindEnd + 5;
        const end = text.indexOf('-->', start);
        if (end === -1) return { regions, error: `the data region at offset ${from} has no closing -->` };
        const json = text.slice(start, end);
        try {
            const value = JSON.parse(json) as unknown;
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
        } catch {
            return { regions, error: `the data region at offset ${from} does not hold a JSON object` };
        }
        regions.push({ kind, json });
        from = text.indexOf(MARKER, end + 3);
    }
    return { regions };
}
