/**
 * The template renderer of the messaging plugin: `{{ name }}`, `{{ a.b }}`, `{{{ raw }}}`, `{{#if x}}…{{else}}…{{/if}}`,
 * `{{#each xs}}…{{ this.y }}…{{/each}}` and the filters `number:2`, `date:'yyyy-MM-dd'`, `upper`, `lower`. No code runs.
 * Same syntax and results on the .NET and Python servers (the shared vectors file pins them).
 */

/** A template that does not compile: `position` is the 0-based index of the `{{` of the offending tag. */
export class TemplateSyntaxError extends Error {
    constructor(
        message: string,
        readonly position: number,
    ) {
        super(`${message} (at ${position})`);
        this.name = 'TemplateSyntaxError';
    }
}

type Node =
    | { t: 'text'; value: string }
    | { t: 'var'; path: string; raw: boolean; filter?: { name: string; arg?: string | number } }
    | { t: 'if'; path: string; yes: Node[]; no: Node[] }
    | { t: 'each'; path: string; body: Node[] };

/** A compiled template. */
export interface CompiledTemplate {
    nodes: Node[];
}

const FILTERS = new Set(['number', 'date', 'upper', 'lower']);
const PATH = /^[A-Za-z_][\w]*(\.[A-Za-z_][\w]*)*$|^this(\.[A-Za-z_][\w]*)*$/;

function parseVar(inner: string, raw: boolean, pos: number): Node {
    const bar = inner.indexOf('|');
    const path = (bar < 0 ? inner : inner.slice(0, bar)).trim();
    if (!PATH.test(path)) throw new TemplateSyntaxError(`invalid expression "${path}"`, pos);
    if (bar < 0) return { t: 'var', path, raw };
    const spec = inner.slice(bar + 1).trim();
    const colon = spec.indexOf(':');
    const name = (colon < 0 ? spec : spec.slice(0, colon)).trim();
    if (!FILTERS.has(name)) throw new TemplateSyntaxError(`unknown filter "${name}"`, pos);
    let arg: string | number | undefined;
    if (colon >= 0) {
        const a = spec.slice(colon + 1).trim();
        const quoted = /^'(.*)'$/s.exec(a) ?? /^"(.*)"$/s.exec(a);
        if (quoted) arg = quoted[1];
        else if (/^-?\d+$/.test(a)) arg = Number(a);
        else throw new TemplateSyntaxError(`invalid filter argument "${a}"`, pos);
    }
    if (name === 'number' && (arg === undefined || typeof arg !== 'number' || arg < 0 || arg > 20)) throw new TemplateSyntaxError('the number filter needs a number of decimals (0-20)', pos);
    if (name === 'date' && typeof arg !== 'string') throw new TemplateSyntaxError("the date filter needs a format, for example date:'yyyy-MM-dd'", pos);
    if ((name === 'upper' || name === 'lower') && arg !== undefined) throw new TemplateSyntaxError(`the ${name} filter takes no argument`, pos);
    return { t: 'var', path, raw, filter: { name, ...(arg !== undefined ? { arg } : {}) } };
}

/** Compiles a template; throws {@link TemplateSyntaxError} with the position of the offending tag. */
export function compileTemplate(source: string): CompiledTemplate {
    const root: Node[] = [];
    type Frame = { kind: 'if' | 'each'; pos: number; node: Extract<Node, { t: 'if' | 'each' }>; list: Node[]; inElse: boolean };
    const stack: Frame[] = [];
    let current = root;
    let i = 0;
    const text = (value: string) => {
        if (value) current.push({ t: 'text', value });
    };
    while (i < source.length) {
        const open = source.indexOf('{{', i);
        if (open < 0) {
            text(source.slice(i));
            break;
        }
        text(source.slice(i, open));
        const triple = source.startsWith('{{{', open);
        const close = source.indexOf(triple ? '}}}' : '}}', open + (triple ? 3 : 2));
        if (close < 0) throw new TemplateSyntaxError('unclosed tag', open);
        const inner = source.slice(open + (triple ? 3 : 2), close).trim();
        i = close + (triple ? 3 : 2);
        if (!triple && inner.startsWith('#')) {
            const m = /^#(\w+)\s+(.+)$/s.exec(inner);
            const kind = m?.[1];
            if (!m || (kind !== 'if' && kind !== 'each')) throw new TemplateSyntaxError(`unknown block "${inner}"`, open);
            const path = m[2].trim();
            if (!PATH.test(path)) throw new TemplateSyntaxError(`invalid expression "${path}"`, open);
            const node: Extract<Node, { t: 'if' | 'each' }> = kind === 'if' ? { t: 'if', path, yes: [], no: [] } : { t: 'each', path, body: [] };
            current.push(node);
            const list = node.t === 'if' ? node.yes : node.body;
            stack.push({ kind, pos: open, node, list: current, inElse: false });
            current = list;
        } else if (!triple && inner === 'else') {
            const top = stack[stack.length - 1];
            if (!top || top.kind !== 'if' || top.inElse) throw new TemplateSyntaxError('{{else}} outside {{#if}}', open);
            top.inElse = true;
            current = (top.node as Extract<Node, { t: 'if' }>).no;
        } else if (!triple && inner.startsWith('/')) {
            const name = inner.slice(1).trim();
            const top = stack[stack.length - 1];
            if (!top) throw new TemplateSyntaxError(`unexpected {{/${name}}}`, open);
            if (top.kind !== name) throw new TemplateSyntaxError(`{{/${name}}} closes {{#${top.kind}}}`, open);
            stack.pop();
            current = top.list;
        } else {
            current.push(parseVar(inner, triple, open));
        }
    }
    if (stack.length > 0) throw new TemplateSyntaxError(`unclosed {{#${stack[stack.length - 1].kind}}}`, stack[stack.length - 1].pos);
    return { nodes: root };
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

type Scope = { item: unknown; hasItem: boolean };

const own = (o: unknown, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function resolve(path: string, root: unknown, scopes: Scope[]): unknown {
    const parts = path.split('.');
    const walk = (start: unknown, from: number): unknown => {
        let value = start;
        for (let n = from; n < parts.length; n++) {
            if (value === null || value === undefined || typeof value !== 'object') return undefined;
            if (!Object.prototype.hasOwnProperty.call(value, parts[n])) return undefined;
            value = (value as Record<string, unknown>)[parts[n]];
        }
        return value;
    };
    const item = scopes[scopes.length - 1];
    if (parts[0] === 'this') return item?.hasItem ? walk(item.item, 1) : undefined;
    // Inside each: the item first (when it is an object that has the name), then the outer scopes, then the data
    for (let s = scopes.length - 1; s >= 0; s--) {
        const sc = scopes[s];
        if (sc.hasItem && sc.item !== null && typeof sc.item === 'object' && !Array.isArray(sc.item) && own(sc.item, parts[0])) return walk((sc.item as Record<string, unknown>)[parts[0]], 1);
    }
    return root !== null && typeof root === 'object' && own(root, parts[0]) ? walk((root as Record<string, unknown>)[parts[0]], 1) : undefined;
}

const truthy = (v: unknown): boolean => !(v === undefined || v === null || v === false || v === 0 || v === '' || (Array.isArray(v) && v.length === 0) || Number.isNaN(v));

function stringify(v: unknown): string {
    if (v === undefined || v === null) return '';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
}

function formatNumber(v: unknown, decimals: number): string {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (!Number.isFinite(n)) return stringify(v);
    // Half away from zero, '.' as the separator, no grouping
    const f = 10 ** decimals;
    const rounded = (Math.sign(n) * Math.round(Math.abs(n) * f)) / f;
    return rounded.toFixed(decimals);
}

function formatDate(v: unknown, format: string): string {
    const d = v instanceof Date ? v : typeof v === 'string' || typeof v === 'number' ? new Date(v) : undefined;
    if (!d || Number.isNaN(d.getTime())) return stringify(v);
    const p = (n: number, w = 2) => String(n).padStart(w, '0');
    const tokens: Record<string, string> = { yyyy: p(d.getUTCFullYear(), 4), MM: p(d.getUTCMonth() + 1), dd: p(d.getUTCDate()), HH: p(d.getUTCHours()), mm: p(d.getUTCMinutes()), ss: p(d.getUTCSeconds()) };
    return format.replace(/yyyy|MM|dd|HH|mm|ss/g, (t) => tokens[t]);
}

function applyFilter(value: unknown, filter: { name: string; arg?: string | number }): string {
    switch (filter.name) {
        case 'number':
            return formatNumber(value, Number(filter.arg));
        case 'date':
            return formatDate(value, String(filter.arg));
        case 'upper':
            return stringify(value).toUpperCase();
        default:
            return stringify(value).toLowerCase();
    }
}

function run(nodes: Node[], root: unknown, scopes: Scope[], html: boolean, out: string[]): void {
    for (const node of nodes) {
        if (node.t === 'text') out.push(node.value);
        else if (node.t === 'var') {
            const value = resolve(node.path, root, scopes);
            if (value === undefined || value === null) continue;
            const s = node.filter ? applyFilter(value, node.filter) : stringify(value);
            out.push(html && !node.raw ? escapeHtml(s) : s);
        } else if (node.t === 'if') run(truthy(resolve(node.path, root, scopes)) ? node.yes : node.no, root, scopes, html, out);
        else {
            const list = resolve(node.path, root, scopes);
            if (Array.isArray(list)) for (const item of list) run(node.body, root, [...scopes, { item, hasItem: true }], html, out);
        }
    }
}

/** Renders a compiled template (or source) with `data`; `html` escapes `{{ }}` output. */
export function renderTemplate(template: string | CompiledTemplate, data: unknown, mode: 'text' | 'html' = 'text'): string {
    const compiled = typeof template === 'string' ? compileTemplate(template) : template;
    const out: string[] = [];
    run(compiled.nodes, data ?? {}, [], mode === 'html', out);
    return out.join('');
}
