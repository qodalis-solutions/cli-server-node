import type { CliOutputBlock } from './cli-output-blocks';
import { redactSecretValues } from './secrets';

/** Lines of unchanged text kept around a change. */
const CONTEXT = 3;
/** Above this many lines on each side the texts are shown as replaced as a whole (the line comparison is quadratic). */
const MAX_LINES = 2000;

type Edit = { op: ' ' | '-' | '+'; line: string };

const linesOf = (text: string): string[] => {
    if (text === '') return [];
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines;
};

/** The line edits turning `a` into `b` (longest common subsequence). */
function edits(a: string[], b: string[]): Edit[] {
    if (a.length > MAX_LINES || b.length > MAX_LINES) return [...a.map((line) => ({ op: '-' as const, line })), ...b.map((line) => ({ op: '+' as const, line }))];
    const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    const out: Edit[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) out.push({ op: ' ', line: a[i++] }), j++;
        else if (table[i + 1][j] >= table[i][j + 1]) out.push({ op: '-', line: a[i++] });
        else out.push({ op: '+', line: b[j++] });
    }
    while (i < a.length) out.push({ op: '-', line: a[i++] });
    while (j < b.length) out.push({ op: '+', line: b[j++] });
    return out;
}

/**
 * A diff block of `before` against `after`: unified text (` ` kept, `-` removed, `+` added, `@@` between far-apart changes, three lines of context).
 * A value the server must never print (a registered secret) is masked on both sides, so a diff of text that holds `secret://` references shows the
 * references and one that holds a resolved value shows the mask. `language` names what the texts are (`yaml`, `json`); it is the block's title.
 * Equal texts give `(no changes)`.
 */
export function diffBlock(before: string, after: string, language: string): CliOutputBlock {
    const all = edits(linesOf(redactSecretValues(before)), linesOf(redactSecretValues(after)));
    const changed = all.map((e, i) => (e.op === ' ' ? -1 : i)).filter((i) => i >= 0);
    if (changed.length === 0) return { type: 'diff', value: '(no changes)', title: language } as CliOutputBlock;
    const keep = new Set<number>();
    for (const i of changed) for (let k = Math.max(0, i - CONTEXT); k <= Math.min(all.length - 1, i + CONTEXT); k++) keep.add(k);
    const out: string[] = [];
    let previous = -2;
    for (let i = 0; i < all.length; i++) {
        if (!keep.has(i)) continue;
        if (i !== previous + 1 && previous !== -2) out.push('@@');
        out.push(`${all[i].op}${all[i].line}`);
        previous = i;
    }
    return { type: 'diff', value: out.join('\n'), title: language } as CliOutputBlock;
}
