/** How a plain scalar reads and when the writer must quote a string: one source of truth for both (contract section 8). */

export type PlainValue = { kind: 'null' | 'boolean' | 'number' | 'string'; value: unknown } | { kind: 'invalid' };

const NULLS = new Set(['null', 'Null', 'NULL', '~', '']);
const TRUES = new Set(['true', 'True', 'TRUE']);
const FALSES = new Set(['false', 'False', 'FALSE']);
const DECIMAL = /^[-+]?[0-9]+$/;
const OCTAL = /^0o[0-7]+$/;
const HEX = /^0x[0-9a-fA-F]+$/;
const FLOAT = /^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/;
const INF_NAN = /^[-+]?\.(inf|Inf|INF)$|^\.(nan|NaN|NAN)$/;

/** Resolves an unquoted scalar: null, booleans, integers (decimal, `0o`, `0x`), floats; `.inf` and `.nan` are invalid; else a string. */
export function resolvePlain(text: string): PlainValue {
    if (NULLS.has(text)) return { kind: 'null', value: null };
    if (TRUES.has(text)) return { kind: 'boolean', value: true };
    if (FALSES.has(text)) return { kind: 'boolean', value: false };
    if (DECIMAL.test(text)) return { kind: 'number', value: Number(text) };
    if (OCTAL.test(text)) return { kind: 'number', value: parseInt(text.slice(2), 8) };
    if (HEX.test(text)) return { kind: 'number', value: parseInt(text.slice(2), 16) };
    if (INF_NAN.test(text)) return { kind: 'invalid' };
    if (FLOAT.test(text)) return { kind: 'number', value: Number(text) };
    return { kind: 'string', value: text };
}

const KEYWORDS = new Set(['null', '~', 'true', 'false', 'yes', 'no', 'on', 'off']);
const STARTS = '-?:,[]{}#&*!|>\'"%@`';
// Any of the spellings the writer quotes although the reader takes them as strings: 0X1F, 0O17, signed .inf, .NaN in any case
const NUMBER_LOOKALIKE = /^0[xX][0-9a-fA-F]+$|^0[oO][0-7]+$|^[-+]?\.(inf|nan)$/i;

/** True when `c` is a control character the writer escapes (below U+0020, U+007F to U+009F, U+2028, U+2029, U+FEFF). */
export function isControl(c: string): boolean {
    const code = c.charCodeAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || code === 0xfeff;
}

const hasControl = (s: string): boolean => {
    for (const c of s) if (isControl(c)) return true;
    return false;
};

/** True when a string must be double-quoted: it would not read back as the same string, or is awkward to read plain (rule 5). */
export function needsQuotes(s: string, inFlowList = false): boolean {
    if (s === '') return true;
    if (s.startsWith(' ') || s.endsWith(' ')) return true;
    if (STARTS.includes(s[0])) return true;
    if (s.includes(': ') || s.includes(' #') || s.endsWith(':')) return true;
    if (hasControl(s)) return true;
    if (KEYWORDS.has(s.toLowerCase())) return true;
    if (resolvePlain(s).kind !== 'string' || NUMBER_LOOKALIKE.test(s)) return true;
    if (inFlowList && /[,[\]{}]/.test(s)) return true;
    return false;
}

/** A string in double quotes: `\\`, `\"`, `\n`, `\r`, `\t` and `\uXXXX` (lower-case hexadecimal) for the other control characters. */
export function doubleQuoted(s: string): string {
    let out = '"';
    for (const c of s) {
        if (c === '\\') out += '\\\\';
        else if (c === '"') out += '\\"';
        else if (c === '\n') out += '\\n';
        else if (c === '\r') out += '\\r';
        else if (c === '\t') out += '\\t';
        else if (isControl(c)) out += `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
        else out += c;
    }
    return `${out}"`;
}
