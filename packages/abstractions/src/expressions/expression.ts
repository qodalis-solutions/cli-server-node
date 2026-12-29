/**
 * The flows expression language (contract section 5): hand-written tokenizer, recursive-descent parser and evaluator.
 * No `eval`, no `Function`. Parsing can fail ({@link FlowExpressionError}); evaluating never does.
 */

import { COMMAND_FLAG_MESSAGE, COMMAND_MARK, assembleCommandLine } from './command-line';

export type FlowExpressionErrorCode = 'expression_syntax' | 'expression_limit';

/** A parse failure: `position` is the 1-based index of the first character of the offending token (length + 1 at the end). */
export class FlowExpressionError extends Error {
    constructor(
        readonly code: FlowExpressionErrorCode,
        message: string,
        readonly position: number,
    ) {
        super(message);
        this.name = 'FlowExpressionError';
    }
}

export const MAX_EXPRESSION_LENGTH = 2000;
export const MAX_EXPRESSION_DEPTH = 32;
const PARSE_CACHE_SIZE = 1000;

// ---------------------------------------------------------------------------------------------------------------------
// Tokens

type TokenKind = 'number' | 'string' | 'name' | 'punct' | 'end';
interface Token {
    kind: TokenKind;
    /** The punctuation, the name, or the end marker. */
    text: string;
    value?: number | string;
    /** 0-based index of the first character. */
    start: number;
}

const PUNCT_TWO = new Set(['<=', '>=', '==', '!=', '&&', '||']);
const PUNCT_ONE = new Set(['(', ')', '[', ']', ',', '.', '?', ':', '!', '-', '+', '*', '/', '%', '<', '>']);
const isDigit = (c: string) => c >= '0' && c <= '9';
const isNameStart = (c: string) => (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === '_';
const isNameChar = (c: string) => isNameStart(c) || isDigit(c);
const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\r' || c === '\n';

function syntax(message: string, index: number): FlowExpressionError {
    return new FlowExpressionError('expression_syntax', message, index + 1);
}

function tokenize(source: string): Token[] {
    const tokens: Token[] = [];
    const n = source.length;
    let i = 0;
    while (i < n) {
        const c = source[i];
        if (isSpace(c)) {
            i++;
            continue;
        }
        const start = i;
        if (isDigit(c)) {
            while (i < n && isDigit(source[i])) i++;
            if (source[i] === '.' && i + 1 < n && isDigit(source[i + 1])) {
                i++;
                while (i < n && isDigit(source[i])) i++;
            }
            if (source[i] === 'e' || source[i] === 'E') {
                let j = i + 1;
                if (source[j] === '+' || source[j] === '-') j++;
                if (j < n && isDigit(source[j])) {
                    while (j < n && isDigit(source[j])) j++;
                    i = j;
                }
            }
            const value = Number(source.slice(start, i));
            if (!Number.isFinite(value)) throw syntax('the number is too large', start);
            tokens.push({ kind: 'number', text: source.slice(start, i), value, start });
            continue;
        }
        if (isNameStart(c)) {
            while (i < n && isNameChar(source[i])) i++;
            tokens.push({ kind: 'name', text: source.slice(start, i), start });
            continue;
        }
        if (c === '"' || c === "'") {
            i++;
            let text = '';
            let closed = false;
            while (i < n) {
                const ch = source[i];
                if (ch === c) {
                    closed = true;
                    i++;
                    break;
                }
                if (ch === '\\') {
                    const e = source[i + 1];
                    if (e === undefined) break;
                    if (e === '\\' || e === "'" || e === '"') text += e;
                    else if (e === 'n') text += '\n';
                    else if (e === 'r') text += '\r';
                    else if (e === 't') text += '\t';
                    else if (e === 'u') {
                        const hex = source.slice(i + 2, i + 6);
                        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw syntax('a \\u escape needs four hexadecimal digits', start);
                        text += String.fromCharCode(parseInt(hex, 16));
                        i += 4;
                    } else throw syntax(`unknown escape \\${e}`, start);
                    i += 2;
                    continue;
                }
                text += ch;
                i++;
            }
            if (!closed) throw syntax('the string is not closed', start);
            tokens.push({ kind: 'string', text: source.slice(start, i), value: text, start });
            continue;
        }
        const two = source.slice(i, i + 2);
        if (PUNCT_TWO.has(two)) {
            tokens.push({ kind: 'punct', text: two, start });
            i += 2;
            continue;
        }
        if (PUNCT_ONE.has(c)) {
            tokens.push({ kind: 'punct', text: c, start });
            i++;
            continue;
        }
        throw syntax(`unexpected character ${JSON.stringify(c)}`, i);
    }
    tokens.push({ kind: 'end', text: '', start: n });
    return tokens;
}

// ---------------------------------------------------------------------------------------------------------------------
// AST

export type FlowExpressionNode =
    | { k: 'lit'; value: unknown }
    | { k: 'name'; name: string }
    | { k: 'member'; object: FlowExpressionNode; key: string }
    | { k: 'index'; object: FlowExpressionNode; key: FlowExpressionNode }
    | { k: 'call'; fn: string; args: FlowExpressionNode[] }
    | { k: 'array'; items: FlowExpressionNode[] }
    | { k: 'not'; operand: FlowExpressionNode }
    | { k: 'neg'; operand: FlowExpressionNode }
    | { k: 'or' | 'and'; operands: FlowExpressionNode[] }
    | { k: 'chain'; level: 'equal' | 'compare' | 'add' | 'mul'; first: FlowExpressionNode; rest: Array<{ op: string; node: FlowExpressionNode }> }
    | { k: 'cond'; test: FlowExpressionNode; then: FlowExpressionNode; else: FlowExpressionNode };

const FUNCTIONS: Record<string, { min: number; max: number }> = {
    len: { min: 1, max: 1 },
    contains: { min: 2, max: 2 },
    startsWith: { min: 2, max: 2 },
    endsWith: { min: 2, max: 2 },
    lower: { min: 1, max: 1 },
    upper: { min: 1, max: 1 },
    trim: { min: 1, max: 1 },
    number: { min: 1, max: 1 },
    string: { min: 1, max: 1 },
    bool: { min: 1, max: 1 },
    coalesce: { min: 1, max: Infinity },
    exists: { min: 1, max: 1 },
    now: { min: 0, max: 0 },
    json: { min: 1, max: 1 },
    parseJson: { min: 1, max: 1 },
};

class Parser {
    private index = 0;
    private depth = 0;

    constructor(private readonly tokens: Token[]) {}

    private get token(): Token {
        return this.tokens[this.index];
    }

    private fail(message: string, token: Token = this.token): never {
        throw syntax(message, token.start);
    }

    private is(text: string): boolean {
        const t = this.token;
        return t.kind === 'punct' && t.text === text;
    }

    private expect(text: string): void {
        if (!this.is(text)) this.fail(`expected ${text}`);
        this.index++;
    }

    /** Raises the nesting depth by one; the limit is raised where it is reached. */
    private enter(): void {
        if (++this.depth > MAX_EXPRESSION_DEPTH) throw new FlowExpressionError('expression_limit', `the expression is nested deeper than ${MAX_EXPRESSION_DEPTH}`, 1);
    }

    private leave(): void {
        this.depth--;
    }

    parse(): FlowExpressionNode {
        const node = this.expr(false);
        if (this.token.kind !== 'end') this.fail('unexpected token');
        return node;
    }

    /** `inBranch`: this expression is a branch of another ternary (a ternary here raises the depth). */
    private expr(inBranch: boolean): FlowExpressionNode {
        const test = this.or();
        if (!this.is('?')) return test;
        if (inBranch) this.enter();
        this.index++;
        const then = this.expr(true);
        this.expect(':');
        const otherwise = this.expr(true);
        if (inBranch) this.leave();
        return { k: 'cond', test, then, else: otherwise };
    }

    private or(): FlowExpressionNode {
        const first = this.and();
        if (!this.is('||')) return first;
        const operands = [first];
        while (this.is('||')) {
            this.index++;
            operands.push(this.and());
        }
        return { k: 'or', operands };
    }

    private and(): FlowExpressionNode {
        const first = this.chain('equal');
        if (!this.is('&&')) return first;
        const operands = [first];
        while (this.is('&&')) {
            this.index++;
            operands.push(this.chain('equal'));
        }
        return { k: 'and', operands };
    }

    private chain(level: 'equal' | 'compare' | 'add' | 'mul'): FlowExpressionNode {
        const ops = level === 'equal' ? ['==', '!='] : level === 'compare' ? ['<', '<=', '>', '>='] : level === 'add' ? ['+', '-'] : ['*', '/', '%'];
        const next = (): FlowExpressionNode =>
            level === 'equal' ? this.chain('compare') : level === 'compare' ? this.chain('add') : level === 'add' ? this.chain('mul') : this.unary();
        const first = next();
        const rest: Array<{ op: string; node: FlowExpressionNode }> = [];
        while (this.token.kind === 'punct' && ops.includes(this.token.text)) {
            const op = this.token.text;
            this.index++;
            rest.push({ op, node: next() });
        }
        return rest.length === 0 ? first : { k: 'chain', level, first, rest };
    }

    private unary(): FlowExpressionNode {
        if (this.is('!') || this.is('-')) {
            const op = this.token.text;
            this.index++;
            this.enter();
            const operand = this.unary();
            this.leave();
            return op === '!' ? { k: 'not', operand } : { k: 'neg', operand };
        }
        return this.postfix();
    }

    private postfix(): FlowExpressionNode {
        let node = this.primary();
        for (;;) {
            if (this.is('.')) {
                this.index++;
                const t = this.token;
                if (t.kind !== 'name') this.fail('a name must follow the dot');
                this.index++;
                node = { k: 'member', object: node, key: t.text };
            } else if (this.is('[')) {
                this.index++;
                this.enter();
                const key = this.expr(false);
                this.leave();
                this.expect(']');
                node = { k: 'index', object: node, key };
            } else return node;
        }
    }

    private primary(): FlowExpressionNode {
        const t = this.token;
        if (t.kind === 'number' || t.kind === 'string') {
            this.index++;
            return { k: 'lit', value: t.value };
        }
        if (t.kind === 'name') {
            this.index++;
            if (t.text === 'true') return { k: 'lit', value: true };
            if (t.text === 'false') return { k: 'lit', value: false };
            if (t.text === 'null') return { k: 'lit', value: null };
            if (this.is('(')) {
                const spec = FUNCTIONS[t.text];
                if (!spec) this.fail(`unknown function ${t.text}`, t);
                this.index++;
                this.enter();
                const args: FlowExpressionNode[] = [];
                if (!this.is(')')) {
                    args.push(this.expr(false));
                    while (this.is(',')) {
                        this.index++;
                        args.push(this.expr(false));
                    }
                }
                this.leave();
                this.expect(')');
                if (args.length < spec.min || args.length > spec.max) this.fail(`${t.text} takes ${spec.min === spec.max ? spec.min : `${spec.min} or more`} argument(s)`, t);
                return { k: 'call', fn: t.text, args };
            }
            return { k: 'name', name: t.text };
        }
        if (this.is('(')) {
            this.index++;
            this.enter();
            const inner = this.expr(false);
            this.leave();
            this.expect(')');
            return inner;
        }
        if (this.is('[')) {
            this.index++;
            this.enter();
            const items: FlowExpressionNode[] = [];
            if (!this.is(']')) {
                items.push(this.expr(false));
                while (this.is(',')) {
                    this.index++;
                    items.push(this.expr(false));
                }
            }
            this.leave();
            this.expect(']');
            return { k: 'array', items };
        }
        return this.fail(t.kind === 'end' ? 'the expression ends too soon' : 'unexpected token');
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Parse and cache

const cache = new Map<string, FlowExpressionNode>();
let parseHits = 0;
let parseMisses = 0;

/** What the parse caches hold (parsed expressions and templates) and how often they answered; for the Cache tab, never the text. */
export function expressionCacheStats(): { entries: number; hits: number; misses: number } {
    return { entries: cache.size + templateCache.size, hits: parseHits, misses: parseMisses };
}

/** Empties the parse caches (they fill again on use). */
export function clearExpressionCaches(): void {
    cache.clear();
    templateCache.clear();
}

/** Parses an expression (a small LRU keeps the last 1000). Throws {@link FlowExpressionError}. */
export function parseExpression(source: string): FlowExpressionNode {
    const hit = cache.get(source);
    if (hit) {
        parseHits++;
        cache.delete(source);
        cache.set(source, hit);
        return hit;
    }
    parseMisses++;
    if (source.length > MAX_EXPRESSION_LENGTH) throw new FlowExpressionError('expression_limit', `the expression is longer than ${MAX_EXPRESSION_LENGTH} characters`, 1);
    const ast = new Parser(tokenize(source)).parse();
    cache.set(source, ast);
    if (cache.size > PARSE_CACHE_SIZE) cache.delete(cache.keys().next().value as string);
    return ast;
}

/** The parse error of an expression, or undefined when it parses. */
export function checkExpression(source: string): FlowExpressionError | undefined {
    try {
        parseExpression(source);
        return undefined;
    } catch (err) {
        if (err instanceof FlowExpressionError) return err;
        throw err;
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Evaluation

const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Truthiness: false, null, 0, NaN and the empty string are false; everything else is true. */
export function isTruthy(value: unknown): boolean {
    return !(value === false || value === null || value === undefined || value === 0 || value === '' || (typeof value === 'number' && Number.isNaN(value)));
}

function member(object: unknown, key: unknown): unknown {
    if (Array.isArray(object)) {
        if (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key >= object.length) return null;
        return object[key] ?? null;
    }
    if (isPlainObject(object)) {
        if (typeof key !== 'string' || !hasOwn(object, key)) return null;
        return object[key] ?? null;
    }
    return null;
}

function jsonString(text: string): string {
    let out = '"';
    for (const ch of text) {
        const code = ch.charCodeAt(0);
        if (ch === '"') out += '\\"';
        else if (ch === '\\') out += '\\\\';
        else if (code < 0x20) {
            if (ch === '\b') out += '\\b';
            else if (ch === '\f') out += '\\f';
            else if (ch === '\n') out += '\\n';
            else if (ch === '\r') out += '\\r';
            else if (ch === '\t') out += '\\t';
            else out += `\\u${code.toString(16).padStart(4, '0')}`;
        } else out += ch;
    }
    return `${out}"`;
}

/** Compact JSON: no spaces, keys in stored order, only `"`, `\` and control characters escaped. */
export function compactJson(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    if (typeof value === 'string') return jsonString(value);
    if (Array.isArray(value)) return `[${value.map(compactJson).join(',')}]`;
    if (typeof value === 'object') {
        const parts: string[] = [];
        for (const key of Object.keys(value as object)) {
            const item = (value as Record<string, unknown>)[key];
            if (item === undefined) continue;
            parts.push(`${jsonString(key)}:${compactJson(item)}`);
        }
        return `{${parts.join(',')}}`;
    }
    return 'null';
}

/** The "to string" conversion: null is empty, numbers as JavaScript prints them, arrays and objects as compact JSON. */
export function toText(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    return compactJson(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
    if (typeof a !== typeof b) return false;
    if (typeof a === 'number') return a === (b as number);
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
        return true;
    }
    if (typeof a === 'object') {
        const ka = Object.keys(a as object);
        const kb = Object.keys(b as object);
        if (ka.length !== kb.length) return false;
        for (const key of ka) {
            if (!hasOwn(b as object, key) || !deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
        }
        return true;
    }
    return false;
}

const finite = (n: number): number | null => (Number.isFinite(n) ? n : null);
const TRIM = /^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g;
const NUMERIC = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

function binary(op: string, left: unknown, right: unknown): unknown {
    switch (op) {
        case '==':
            return deepEqual(left, right);
        case '!=':
            return !deepEqual(left, right);
        case '<':
        case '<=':
        case '>':
        case '>=': {
            const ok = (typeof left === 'number' && typeof right === 'number') || (typeof left === 'string' && typeof right === 'string');
            if (!ok) return false;
            const a = left as number | string;
            const b = right as number | string;
            return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
        }
        case '+':
            if (typeof left === 'number' && typeof right === 'number') return finite(left + right);
            if (typeof left === 'string' || typeof right === 'string') return toText(left) + toText(right);
            return null;
        default: {
            if (typeof left !== 'number' || typeof right !== 'number') return null;
            if (op === '-') return finite(left - right);
            if (op === '*') return finite(left * right);
            if (right === 0) return null;
            return finite(op === '/' ? left / right : left % right);
        }
    }
}

/** What an evaluation needs besides the context. */
export interface FlowEvalOptions {
    /** The engine clock `now()` reads (default: the system clock). */
    now?: () => Date;
}

function call(fn: string, args: unknown[], options: FlowEvalOptions): unknown {
    const [a, b] = args;
    switch (fn) {
        case 'len':
            if (typeof a === 'string') return [...a].length;
            if (Array.isArray(a)) return a.length;
            return isPlainObject(a) ? Object.keys(a).length : null;
        case 'contains':
            if (typeof a === 'string') return typeof b === 'string' && a.includes(b);
            if (Array.isArray(a)) return a.some((item) => deepEqual(item, b));
            return isPlainObject(a) && typeof b === 'string' && hasOwn(a, b);
        case 'startsWith':
            return typeof a === 'string' && typeof b === 'string' && a.startsWith(b);
        case 'endsWith':
            return typeof a === 'string' && typeof b === 'string' && a.endsWith(b);
        case 'lower':
            return typeof a === 'string' ? a.toLowerCase() : null;
        case 'upper':
            return typeof a === 'string' ? a.toUpperCase() : null;
        case 'trim':
            return typeof a === 'string' ? a.replace(TRIM, '') : null;
        case 'number': {
            if (typeof a === 'number') return a;
            if (typeof a === 'string') {
                const t = a.replace(TRIM, '');
                return NUMERIC.test(t) ? finite(Number(t)) : null;
            }
            return a === true ? 1 : a === false ? 0 : null;
        }
        case 'string':
            return toText(a);
        case 'bool':
            return isTruthy(a);
        case 'coalesce':
            return args.find((x) => x !== null && x !== undefined) ?? null;
        case 'exists':
            return a !== null && a !== undefined;
        case 'now':
            return (options.now?.() ?? new Date()).toISOString();
        case 'json':
            return compactJson(a);
        case 'parseJson': {
            if (typeof a !== 'string') return null;
            try {
                const parsed = JSON.parse(a);
                return hasNonFinite(parsed) ? null : parsed;
            } catch {
                return null;
            }
        }
        default:
            return null;
    }
}

function hasNonFinite(value: unknown): boolean {
    if (typeof value === 'number') return !Number.isFinite(value);
    if (Array.isArray(value)) return value.some(hasNonFinite);
    if (value && typeof value === 'object') return Object.values(value).some(hasNonFinite);
    return false;
}

function run(node: FlowExpressionNode, context: unknown, options: FlowEvalOptions): unknown {
    switch (node.k) {
        case 'lit':
            return node.value;
        case 'name':
            return member(context, node.name);
        case 'member':
        case 'index': {
            // A field of a secret is read from the secrets view as `name#field`
            const field = secretFieldOf(node);
            if (field) return member(member(context, 'secrets'), `${field.name}#${field.field}`);
            return node.k === 'member' ? member(run(node.object, context, options), node.key) : member(run(node.object, context, options), run(node.key, context, options));
        }
        case 'call':
            return call(
                node.fn,
                node.args.map((arg) => run(arg, context, options)),
                options,
            );
        case 'array':
            return node.items.map((item) => run(item, context, options));
        case 'not':
            return !isTruthy(run(node.operand, context, options));
        case 'neg': {
            const v = run(node.operand, context, options);
            return typeof v === 'number' ? (v === 0 ? 0 : -v) : null;
        }
        case 'or': {
            let v: unknown = null;
            for (const operand of node.operands) {
                v = run(operand, context, options);
                if (isTruthy(v)) return v;
            }
            return v;
        }
        case 'and': {
            let v: unknown = null;
            for (const operand of node.operands) {
                v = run(operand, context, options);
                if (!isTruthy(v)) return v;
            }
            return v;
        }
        case 'chain': {
            let acc = run(node.first, context, options);
            for (const { op, node: right } of node.rest) acc = binary(op, acc, run(right, context, options));
            return acc;
        }
        case 'cond':
            return isTruthy(run(node.test, context, options)) ? run(node.then, context, options) : run(node.else, context, options);
    }
}

/**
 * Whether an expression is exactly `secrets.<name>` or `secrets["<name>"]`, or one field of it (`secrets["a/b"].password`): the one way to
 * read a secret (contract section 22.2). A secret never goes through a function, an operator, a filter or an index, so a value derived from
 * it cannot slip past the masking.
 */
export function isBareSecretReference(node: FlowExpressionNode): boolean {
    return secretNameOf(node) !== undefined || secretFieldOf(node) !== undefined;
}

/** `secrets.NAME` or `secrets["NAME"]`: the name. */
function secretNameOf(node: FlowExpressionNode): string | undefined {
    if (node.k === 'member') return node.object.k === 'name' && node.object.name === 'secrets' ? node.key : undefined;
    if (node.k === 'index' && node.object.k === 'name' && node.object.name === 'secrets' && node.key.k === 'lit' && typeof node.key.value === 'string') return node.key.value;
    return undefined;
}

/** `secrets["a/b"].field` or `secrets["a/b"]["field"]`: the secret's name and the field (the lookup key of the secrets view is `name#field`). */
function secretFieldOf(node: FlowExpressionNode): { name: string; field: string } | undefined {
    if (node.k === 'member') {
        const name = secretNameOf(node.object);
        return name === undefined ? undefined : { name, field: node.key };
    }
    if (node.k === 'index' && node.key.k === 'lit' && typeof node.key.value === 'string') {
        const name = secretNameOf(node.object);
        return name === undefined ? undefined : { name, field: node.key.value };
    }
    return undefined;
}

/** The name of the secret a bare reference reads (`secrets.NAME`, `secrets["NAME"]` or one field of it), or undefined for any other expression. */
export function secretNameRead(node: FlowExpressionNode): string | undefined {
    return secretNameOf(node) ?? secretFieldOf(node)?.name;
}

/** Whether an expression reads the root `secrets` at all. */
export function readsSecrets(node: FlowExpressionNode): boolean {
    return expressionRoots(node).has('secrets');
}

export const SECRET_EXPRESSION_MESSAGE = 'secrets can only be read as secrets.NAME or secrets["NAME"], alone inside its {{ }}: no function, operator or index around it';
const secretsChecked = new WeakSet<FlowExpressionNode>();

/** Evaluates an expression (its text, or an AST from {@link parseExpression}) on a context. Throws only for a read of `secrets` that is not a bare reference. */
export function evaluate(expression: string | FlowExpressionNode, context: unknown, options: FlowEvalOptions = {}): unknown {
    const ast = typeof expression === 'string' ? parseExpression(expression) : expression;
    if (!secretsChecked.has(ast)) {
        if (readsSecrets(ast) && !isBareSecretReference(ast)) throw new FlowExpressionError('expression_syntax', SECRET_EXPRESSION_MESSAGE, 1);
        secretsChecked.add(ast);
    }
    const value = run(ast, context, options);
    return value === undefined ? null : value;
}

// ---------------------------------------------------------------------------------------------------------------------
// Templates

export type FlowTemplatePart = { text: string } | { expression: string; node: FlowExpressionNode };

export interface FlowTemplate {
    parts: FlowTemplatePart[];
    /** True when the whole string is exactly one placeholder (the value keeps its type). */
    single: boolean;
}

const templateCache = new Map<string, FlowTemplate>();

/** Splits a string at its `{{ expr }}` placeholders and parses each; errors carry positions in the whole string. */
export function parseTemplate(template: string): FlowTemplate {
    const hit = templateCache.get(template);
    if (hit) {
        parseHits++;
        templateCache.delete(template);
        templateCache.set(template, hit);
        return hit;
    }
    parseMisses++;
    const parts: FlowTemplatePart[] = [];
    let text = '';
    let i = 0;
    const n = template.length;
    while (i < n) {
        if (template[i] === '\\' && template.startsWith('{{', i + 1)) {
            text += '{{';
            i += 3;
            continue;
        }
        if (!template.startsWith('{{', i)) {
            text += template[i++];
            continue;
        }
        const open = i;
        let j = i + 2;
        let quote = '';
        let end = -1;
        while (j < n) {
            const c = template[j];
            if (quote) {
                if (c === '\\') j++;
                else if (c === quote) quote = '';
            } else if (c === '"' || c === "'") quote = c;
            else if (c === '}' && template[j + 1] === '}') {
                end = j;
                break;
            }
            j++;
        }
        if (end < 0) throw new FlowExpressionError('expression_syntax', 'the {{ is not closed', open + 1);
        const source = template.slice(open + 2, end);
        let node: FlowExpressionNode;
        try {
            node = parseExpression(source);
        } catch (err) {
            if (err instanceof FlowExpressionError) {
                throw new FlowExpressionError(err.code, err.message, err.code === 'expression_limit' ? open + 1 : open + 2 + err.position);
            }
            throw err;
        }
        if (text) parts.push({ text });
        text = '';
        parts.push({ expression: source, node });
        i = end + 2;
    }
    if (text) parts.push({ text });
    const parsed: FlowTemplate = { parts, single: parts.length === 1 && 'expression' in parts[0] };
    templateCache.set(template, parsed);
    if (templateCache.size > PARSE_CACHE_SIZE) templateCache.delete(templateCache.keys().next().value as string);
    return parsed;
}

/** The parse error of a template, or undefined. */
export function checkTemplate(template: string): FlowExpressionError | undefined {
    try {
        parseTemplate(template);
        return undefined;
    } catch (err) {
        if (err instanceof FlowExpressionError) return err;
        throw err;
    }
}

/** Renders a template: a string that is exactly one placeholder answers the value itself, any other joins the texts. */
export function renderTemplate(template: string, context: unknown, options: FlowEvalOptions = {}): unknown {
    if (!template.includes('{{') && !template.includes('\\')) return template;
    const parsed = parseTemplate(template);
    if (parsed.single) return evaluate((parsed.parts[0] as { node: FlowExpressionNode }).node, context, options);
    let out = '';
    for (const part of parsed.parts) out += 'text' in part ? part.text : toText(evaluate(part.node, context, options));
    return out;
}

/**
 * Renders a command line (a field with `format: command`): the line is split into words before any value is put in, so a value
 * never adds a word, and a word that is one value alone cannot be a flag (contract section 22.3). Throws when it would be one.
 */
export function renderCommandTemplate(template: string, context: unknown, options: FlowEvalOptions = {}): string {
    if (!template.includes('{{') && !template.includes('\\')) return template;
    const parsed = parseTemplate(template);
    let skeleton = '';
    const values: string[] = [];
    for (const part of parsed.parts) {
        if ('text' in part) {
            if (part.text.includes(COMMAND_MARK)) throw new Error('the command contains a control character');
            skeleton += part.text;
        } else {
            skeleton += COMMAND_MARK;
            values.push(toText(evaluate(part.node, context, options)));
        }
    }
    if (values.length === 0) return skeleton;
    const result = assembleCommandLine(skeleton, values);
    if (result.flag) throw new Error(COMMAND_FLAG_MESSAGE);
    return result.line;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rendering a step's config

type Schema = Record<string, unknown> | undefined;

const schemaProperty = (schema: Schema, key: string): Schema => {
    const properties = schema?.properties;
    return isPlainObject(properties) && isPlainObject(properties[key]) ? (properties[key] as Record<string, unknown>) : undefined;
};

/**
 * Renders a step's config before it runs: every string anywhere in it is a template, except a field whose schema says
 * `format: expression`, which is evaluated as one expression. Keys are not rendered. Throws {@link FlowExpressionError}.
 */
export function renderConfig(config: unknown, schema: Schema, context: unknown, options: FlowEvalOptions = {}): unknown {
    if (typeof config === 'string' && schema?.verbatim === true) return config;
    if (typeof config === 'string') return schema?.format === 'expression' ? evaluate(config, context, options) : schema?.format === 'command' ? renderCommandTemplate(config, context, options) : renderTemplate(config, context, options);
    if (Array.isArray(config)) {
        const items = isPlainObject(schema?.items) ? (schema!.items as Record<string, unknown>) : undefined;
        return config.map((item) => renderConfig(item, items, context, options));
    }
    if (isPlainObject(config)) {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(config)) out[key] = renderConfig(config[key], schemaProperty(schema, key), context, options);
        return out;
    }
    return config;
}

/** Every root name an expression reads (`input`, `result`, ...). */
export function expressionRoots(node: FlowExpressionNode, into: Set<string> = new Set()): Set<string> {
    switch (node.k) {
        case 'name':
            into.add(node.name);
            return into;
        case 'member':
            expressionRoots(node.object, into);
            return into;
        case 'index':
            expressionRoots(node.object, into);
            expressionRoots(node.key, into);
            return into;
        case 'call':
            node.args.forEach((a) => expressionRoots(a, into));
            return into;
        case 'array':
            node.items.forEach((a) => expressionRoots(a, into));
            return into;
        case 'not':
        case 'neg':
            expressionRoots(node.operand, into);
            return into;
        case 'or':
        case 'and':
            node.operands.forEach((a) => expressionRoots(a, into));
            return into;
        case 'chain':
            expressionRoots(node.first, into);
            node.rest.forEach((r) => expressionRoots(r.node, into));
            return into;
        case 'cond':
            expressionRoots(node.test, into);
            expressionRoots(node.then, into);
            expressionRoots(node.else, into);
            return into;
        default:
            return into;
    }
    return into;
}

