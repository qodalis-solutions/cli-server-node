/**
 * The YAML core shared by the readers and writers of definitions (flows, jobs): scalar rules, the reader base with
 * positions and the byte-exact writer. Written once so every document kind reads and writes the same way
 * (contract 2026-12-24-flows-and-events-design.md section 8). The `yaml` package is injected by the plugin.
 */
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

export interface YamlProblem {
    line: number;
    column: number;
    code: string;
    field?: string;
    message: string;
}

export type YamlPos = { line: number; column: number };
export type YNode = any;

/** The parts of the `yaml` package the readers use; the plugin passes the package in (the abstractions do not depend on it). */
export interface YamlLib {
    LineCounter: new () => { linePos(offset: number): { line: number; col: number } };
    isAlias(node: unknown): boolean;
    isMap(node: unknown): boolean;
    isScalar(node: unknown): boolean;
    isSeq(node: unknown): boolean;
    parseAllDocuments(text: string, options: Record<string, unknown>): any[];
}

type Pos = YamlPos;

/**
 * The generic half of a definition reader (contract section 8): YAML 1.2 core scalars, positions of every error,
 * anchors, aliases, tags, merge keys and duplicate keys refused. A reader of one document kind extends it.
 */
export abstract class YamlTreeReader {
    readonly errors: YamlProblem[] = [];
    protected readonly lines: { linePos(offset: number): { line: number; col: number } };
    protected text = '';

    constructor(protected readonly yaml: YamlLib) {
        this.lines = new yaml.LineCounter();
    }

    /** Parses `source` (at most `maxBytes`) and calls `read` with the contents of each document that is well formed. */
    protected readDocuments<T>(source: string, maxBytes: number, read: (contents: YNode) => T | undefined): T[] {
        const out: T[] = [];
        if (Buffer.byteLength(source, 'utf8') > maxBytes) {
            this.error({ line: 1, column: 1 }, 'too_large', `a text is at most ${maxBytes / 1024} KB`);
            return out;
        }
        this.text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
        const documents = this.yaml.parseAllDocuments(this.text, { lineCounter: this.lines, version: '1.2', schema: 'core', uniqueKeys: false, keepSourceTokens: true });
        for (const document of documents) {
            if (document.errors.length > 0) {
                const first = document.errors[0] as { linePos?: Array<{ line: number; col: number }>; message: string };
                const at = first.linePos?.[0];
                this.error(at ? { line: at.line, column: at.col } : { line: 1, column: 1 }, 'yaml_syntax', first.message.split('\n')[0]);
                continue;
            }
            if (document.contents === null || document.contents === undefined) continue;
            const before = this.errors.length;
            this.scan(document.contents);
            if (this.errors.length > before) continue;
            const value = read(document.contents);
            if (value !== undefined) out.push(value);
        }
        return out;
    }

    // ------------------------------------------------------------------------------------------------ positions

    protected pos(offset: number): Pos {
        const p = this.lines.linePos(offset);
        return { line: p.line, column: p.col };
    }

    protected at(node: YNode): Pos {
        return this.pos(Array.isArray(node?.range) ? node.range[0] : 0);
    }

    protected error(at: Pos, code: string, message: string, field?: string): void {
        this.errors.push({ line: at.line, column: at.column, code, ...(field !== undefined ? { field } : {}), message });
    }

    // ------------------------------------------------------------------------------------------------ the tree

    /** Anchors, tags before a node: the offsets of their tokens, found by walking back from the node's start. */
    protected propertyTokens(node: YNode): Array<{ offset: number; anchor: boolean }> {
        const out: Array<{ offset: number; anchor: boolean }> = [];
        let i = node.range[0];
        for (;;) {
            let end = i;
            while (end > 0 && /\s/.test(this.text[end - 1])) end--;
            let start = end;
            while (start > 0 && !/\s/.test(this.text[start - 1])) start--;
            const token = this.text.slice(start, end);
            if (token.startsWith('&')) out.push({ offset: start, anchor: true });
            else if (token.startsWith('!')) out.push({ offset: start, anchor: false });
            else break;
            i = start;
        }
        return out.reverse();
    }

    /** Anchors, aliases, tags, merge keys and duplicate keys: the faults that make a document unreadable by contract. */
    protected scan(node: YNode): void {
        if (node === null || node === undefined) return;
        if (this.yaml.isAlias(node)) {
            this.error(this.at(node), 'yaml_unsupported', 'aliases are not supported');
            return;
        }
        if (node.anchor || node.tag) {
            for (const token of this.propertyTokens(node)) {
                if (token.anchor && node.anchor) this.error(this.pos(token.offset), 'yaml_unsupported', 'anchors are not supported');
                else if (!token.anchor && node.tag) this.error(this.pos(token.offset), 'yaml_unsupported', 'tags are not supported');
            }
        }
        if (this.yaml.isMap(node)) {
            const seen = new Set<string>();
            for (const pair of node.items as Array<{ key: YNode; value: YNode }>) {
                const key = pair.key;
                if (this.yaml.isScalar(key) && key.type === 'PLAIN' && String(key.source ?? key.value) === '<<') {
                    this.error(this.at(key), 'yaml_unsupported', 'merge keys are not supported');
                } else if (this.yaml.isScalar(key)) {
                    const text = this.keyText(key);
                    if (seen.has(text)) this.error(this.at(key), 'yaml_duplicate_key', `the key ${text} is written twice`);
                    seen.add(text);
                }
                this.scan(key);
                this.scan(pair.value);
            }
        } else if (this.yaml.isSeq(node)) for (const item of node.items) this.scan(item);
    }

    protected keyText(key: YNode): string {
        return key.type === 'PLAIN' ? String(key.source ?? key.value) : String(key.value);
    }

    protected entries(map: YNode): Array<{ key: string; keyNode: YNode; value: YNode }> {
        const out: Array<{ key: string; keyNode: YNode; value: YNode }> = [];
        for (const pair of map.items as Array<{ key: YNode; value: YNode }>) {
            if (!this.yaml.isScalar(pair.key)) {
                this.error(this.at(pair.key), 'invalid_type', 'a key must be text');
                continue;
            }
            out.push({ key: this.keyText(pair.key), keyNode: pair.key, value: pair.value });
        }
        return out;
    }

    /** A scalar's value by the reading rule; `undefined` (with an error) for `.inf` and `.nan`. */
    protected scalarValue(node: YNode): { ok: boolean; value?: unknown } {
        if (node.type !== 'PLAIN') return { ok: true, value: String(node.value) };
        const resolved = resolvePlain(String(node.source ?? node.value ?? ''));
        if (resolved.kind === 'invalid') {
            this.error(this.at(node), 'invalid_type', '.inf and .nan are not allowed');
            return { ok: false };
        }
        return { ok: true, value: resolved.value };
    }

    /** Any value as JSON; `undefined` when a fault was reported. */
    protected toJs(node: YNode): unknown {
        if (node === null || node === undefined) return null;
        if (this.yaml.isScalar(node)) {
            const r = this.scalarValue(node);
            return r.ok ? r.value : undefined;
        }
        if (this.yaml.isSeq(node)) {
            const out: unknown[] = [];
            for (const item of node.items) out.push(this.toJs(item));
            return out;
        }
        if (this.yaml.isMap(node)) {
            const out: Record<string, unknown> = {};
            for (const e of this.entries(node)) Object.defineProperty(out, e.key, { value: this.toJs(e.value), enumerable: true, writable: true, configurable: true });
            return out;
        }
        this.error(this.at(node), 'invalid_type', 'this value cannot be read');
        return undefined;
    }

    /** A text value: a scalar that is a string (quoted or not, by the reading rule); else `invalid_type`. */
    protected text_(node: YNode, what: string): string | undefined {
        if (!this.yaml.isScalar(node)) {
            this.error(this.at(node), 'invalid_type', `${what} must be text`);
            return undefined;
        }
        const r = this.scalarValue(node);
        if (!r.ok) return undefined;
        if (typeof r.value !== 'string') {
            this.error(this.at(node), 'invalid_type', `${what} must be text`);
            return undefined;
        }
        return r.value;
    }

    protected mapOf(node: YNode, what: string): YNode | undefined {
        if (this.yaml.isMap(node)) return node;
        this.error(this.at(node ?? { range: [0] }), 'invalid_type', `${what} must be a map`);
        return undefined;
    }

    protected firstKey(map: YNode): Pos {
        const first = map.items?.[0]?.key;
        return first ? this.at(first) : this.at(map);
    }
}

/** `expectStatus` → `expect_status`. */
export function camelToSnake(name: string): string {
    return name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/** `expect_status` → `expectStatus`. */
export function snakeToCamel(name: string): string {
    return name.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

// ---------------------------------------------------------------------------------------------------------------------
// Writer core

export type YamlOrdered = Map<string, unknown>;
export const isMapLike = (value: unknown): value is YamlOrdered | Record<string, unknown> => value instanceof Map || (!!value && typeof value === 'object' && !Array.isArray(value));
const entriesOf = (value: YamlOrdered | Record<string, unknown>): Array<[string, unknown]> => (value instanceof Map ? [...value.entries()] : Object.entries(value));
const isScalar = (value: unknown): boolean => value === null || value === undefined || typeof value !== 'object';

export const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function yamlScalarText(value: unknown, inFlow = false): string {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    const s = String(value);
    return needsQuotes(s, inFlow) ? doubleQuoted(s) : s;
}

const yamlKeyText = (key: string): string => (needsQuotes(key) ? doubleQuoted(key) : key);

/** A string with newlines as a literal block's lines, or undefined when it has to be double-quoted (rule 6). */
function literalLines(s: string): { header: string; lines: string[] } | undefined {
    if (!s.includes('\n') || s.startsWith('\n') || s.endsWith('\n\n')) return undefined;
    for (const c of s) if (c !== '\n' && isControl(c)) return undefined;
    const keepsNewline = s.endsWith('\n');
    const lines = (keepsNewline ? s.slice(0, -1) : s).split('\n');
    if (lines.some((line) => line.startsWith(' ') || /\s$/.test(line))) return undefined;
    return { header: keepsNewline ? '|' : '|-', lines };
}

export function emitYamlMap(entries: Array<[string, unknown]>, indent: number, out: string[]): void {
    const pad = ' '.repeat(indent);
    for (const [key, value] of entries) {
        if (value === undefined) continue;
        const k = yamlKeyText(key);
        if (isMapLike(value)) {
            const children = entriesOf(value).filter(([, v]) => v !== undefined);
            if (children.length === 0) out.push(`${pad}${k}: {}`);
            else {
                out.push(`${pad}${k}:`);
                emitYamlMap(children, indent + 2, out);
            }
        } else if (Array.isArray(value)) {
            if (value.length === 0) out.push(`${pad}${k}: []`);
            else if (value.every(isScalar)) out.push(`${pad}${k}: [${value.map((v) => yamlScalarText(v, true)).join(', ')}]`);
            else {
                out.push(`${pad}${k}:`);
                emitYamlSeq(value, indent + 2, out);
            }
        } else if (typeof value === 'string' && literalLines(value)) {
            const block = literalLines(value)!;
            out.push(`${pad}${k}: ${block.header}`);
            for (const line of block.lines) out.push(line === '' ? '' : `${pad}  ${line}`);
        } else out.push(`${pad}${k}: ${yamlScalarText(value)}`);
    }
}

export function emitYamlSeq(items: unknown[], indent: number, out: string[]): void {
    const pad = ' '.repeat(indent);
    for (const item of items) {
        if (isMapLike(item)) {
            const children = entriesOf(item).filter(([, v]) => v !== undefined);
            if (children.length === 0) {
                out.push(`${pad}- {}`);
                continue;
            }
            const lines: string[] = [];
            emitYamlMap(children, indent + 2, lines);
            lines[0] = `${pad}- ${lines[0].slice(indent + 2)}`;
            out.push(...lines);
        } else if (Array.isArray(item)) {
            if (item.length === 0) out.push(`${pad}- []`);
            else if (item.every(isScalar)) out.push(`${pad}- [${item.map((v) => yamlScalarText(v, true)).join(', ')}]`);
            else {
                const lines: string[] = [];
                emitYamlSeq(item, indent + 2, lines);
                lines[0] = `${pad}- ${lines[0].slice(indent + 2)}`;
                out.push(...lines);
            }
        } else out.push(`${pad}- ${yamlScalarText(item)}`);
    }
}


/** Several documents as YAML text separated by `---`; each map is written with its keys in the order given. */
export function writeYamlDocuments(documents: YamlOrdered[]): string {
    return documents
        .map((doc) => {
            const lines: string[] = [];
            emitYamlMap([...doc.entries()], 0, lines);
            return `${lines.join('\n')}\n`;
        })
        .join('---\n');
}
