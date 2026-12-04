import { CliStructuredOutput, CliTablePage } from './cli-structured-response';

/**
 * Output v2 (spec `2026-12-03-server-output-v2-design.md`): typed data, rich text, more blocks, prompts, actions and
 * live updates. Every type here is JSON on the wire; optional fields are omitted when not set (never `null`).
 */

/** The tone of a span, a status, a badge, a panel or an action. */
export type CliOutputTone = 'success' | 'error' | 'warning' | 'info' | 'muted' | 'accent';

/** The icons a block or a span can carry (drawn by the client: Unicode with an ASCII fallback). */
export type CliOutputIconName =
    | 'check'
    | 'cross'
    | 'warn'
    | 'info'
    | 'dot'
    | 'arrow'
    | 'folder'
    | 'file'
    | 'db'
    | 'user'
    | 'clock'
    | 'lock'
    | 'key'
    | 'plug'
    | 'server'
    | 'star'
    | 'play'
    | 'pause'
    | 'stop'
    | 'refresh';

/** Inline rich text. Raw ANSI in any string stays escaped by the client. */
export interface CliOutputSpan {
    text: string;
    tone?: CliOutputTone;
    bold?: boolean;
    dim?: boolean;
    italic?: boolean;
    underline?: boolean;
    /** Rendered as inline code. */
    code?: boolean;
    /** A URL. */
    link?: string;
    /** A command line the user can run by clicking. */
    command?: string;
    /** Drawn before the text. */
    icon?: CliOutputIconName;
}

/** The type of a table column or a typed key-value entry: how its raw value is formatted. */
export type CliOutputColumnType = 'text' | 'status' | 'number' | 'bytes' | 'duration' | 'datetime' | 'bool' | 'link' | 'code' | 'tags';

/** A typed table column. */
export interface CliOutputColumn {
    /** The property of an object row the cell is read from (the wire holds array rows). */
    key?: string;
    title: string;
    type: CliOutputColumnType;
    /** Default: right for number, bytes, duration; left otherwise. */
    align?: 'left' | 'right';
    /** Status only: value -> tone. */
    tones?: Record<string, CliOutputTone>;
}

/** A `link` cell: a URL, or a text with its URL. */
export type CliOutputLinkValue = string | { text: string; url: string };

/** A raw cell value: string, number, boolean, string[], a link object, or null (an empty cell). */
export type CliOutputCellValue = string | number | boolean | string[] | { text: string; url: string } | null;

/** A key-value entry; with `type`, `value` is a raw value formatted like a table cell. */
export interface CliOutputKeyValueEntry {
    key: string;
    value: any;
    type?: CliOutputColumnType;
    tones?: Record<string, CliOutputTone>;
}

/** A tree node. */
export interface CliOutputTreeNode {
    label: string;
    spans?: CliOutputSpan[];
    icon?: CliOutputIconName;
    children?: CliOutputTreeNode[];
}

/** A badge of a `badges` block. */
export interface CliOutputBadge {
    label: string;
    tone?: CliOutputTone;
    icon?: CliOutputIconName;
}

/** A bar of a `bar` chart. */
export interface CliOutputBarItem {
    label: string;
    value: number;
    tone?: CliOutputTone;
}

/** A follow-up command of an `actions` block. */
export interface CliOutputAction {
    label: string;
    command: string;
    tone?: CliOutputTone;
}

/** The tone of a callout. */
export type CliOutputCalloutTone = 'tip' | 'info' | 'warning' | 'danger' | 'success';

type WithId = { id?: string };

/** `text`: `value` is always the plain text (the spans' texts joined). */
export type CliOutputTextBlock = WithId & { type: 'text'; value: string; style?: 'success' | 'error' | 'info' | 'warning'; spans?: CliOutputSpan[] };
/** `table`: with `columns`, `rows` holds raw values and `headers` the column titles. */
export type CliOutputTableBlock = WithId & {
    type: 'table';
    headers: string[];
    rows: any[][];
    page?: CliTablePage;
    columns?: CliOutputColumn[];
    /** `rowCommands[i]`: the command that opens row `i`. */
    rowCommands?: (string | null)[];
    /** Asks for the pager. */
    interactive?: boolean;
};
export type CliOutputListBlock = WithId & { type: 'list'; items: string[]; ordered?: boolean };
export type CliOutputJsonBlock = WithId & { type: 'json'; value: any };
export type CliOutputKeyValueBlock = WithId & { type: 'key-value'; entries: CliOutputKeyValueEntry[] };
export type CliOutputHeadingBlock = WithId & { type: 'heading'; text: string; level?: 1 | 2; icon?: CliOutputIconName };
/** A titled box; the blocks inside may be any type except `panel`. */
export type CliOutputPanelBlock = WithId & { type: 'panel'; title?: string; tone?: CliOutputTone; blocks: CliOutputBlock[] };
export type CliOutputBadgesBlock = WithId & { type: 'badges'; items: CliOutputBadge[] };
export type CliOutputTreeBlock = WithId & { type: 'tree'; nodes: CliOutputTreeNode[] };
/** Without `value`: a spinner; with `value` and `total`: a bar; `done: true` ends it. */
export type CliOutputProgressBlock = {
    type: 'progress';
    id: string;
    label?: string;
    value?: number;
    total?: number;
    done?: boolean;
    tone?: CliOutputTone;
};
export type CliOutputCodeBlock = WithId & { type: 'code'; value: string; language?: string; title?: string };
export type CliOutputDiffBlock = WithId & { type: 'diff'; value: string; title?: string };
export type CliOutputChartBlock = WithId & {
    type: 'chart';
    kind: 'sparkline' | 'bar';
    title?: string;
    unit?: string;
    /** Sparkline. */
    values?: number[];
    /** Bar. */
    items?: CliOutputBarItem[];
};
export type CliOutputCalloutBlock = WithId & { type: 'callout'; tone: CliOutputCalloutTone; title?: string; value: string; spans?: CliOutputSpan[] };
export type CliOutputLinkBlock = WithId & { type: 'link'; text?: string; url: string };
export type CliOutputActionsBlock = WithId & { type: 'actions'; items: CliOutputAction[] };
/**
 * Asks the client to open an interactive session on one of this server's WebSockets (a socket that speaks the shell
 * protocol: `stdin`, `resize`, `ready`, `stdout`, `exit`, `error`). `path` starts with `/ws/`; `params` are string values
 * added to the query; `title` is shown when the session starts and ends. A command writes at most one, as its last block.
 */
export type CliOutputSessionBlock = WithId & { type: 'session'; path: string; params?: Record<string, string>; title?: string };

/** One block of output v2 (the five v1 blocks are a subset). */
export type CliOutputBlock =
    | CliOutputTextBlock
    | CliOutputTableBlock
    | CliOutputListBlock
    | CliOutputJsonBlock
    | CliOutputKeyValueBlock
    | CliOutputHeadingBlock
    | CliOutputPanelBlock
    | CliOutputBadgesBlock
    | CliOutputTreeBlock
    | CliOutputProgressBlock
    | CliOutputCodeBlock
    | CliOutputDiffBlock
    | CliOutputChartBlock
    | CliOutputCalloutBlock
    | CliOutputLinkBlock
    | CliOutputActionsBlock
    | CliOutputSessionBlock;

/** The output version of this server: `GET /capabilities` answers `outputVersion: 2`. */
export const CLI_OUTPUT_VERSION = 2;

const isNil = (v: unknown): v is null | undefined => v === null || v === undefined;

/** Bytes as plain text: base 1024, one decimal truncated (`1.5 MB`), under 1024 `512 B`; TB is the last unit. */
function formatBytesPlain(bytes: number): string {
    if (Math.abs(bytes) < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (Math.abs(value) >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${(Math.floor(value * 10) / 10).toFixed(1)} ${units[unit]}`;
}

/** Milliseconds as plain text: `250 ms`, `1.5 s`, `12 s`, `5m 3s`, `2h 5m`, `3d 4h` (parts floored). */
function formatDurationPlain(ms: number): string {
    if (ms < 1000) return `${Math.floor(ms)} ms`;
    if (ms < 60_000) {
        const tenths = Math.floor(ms / 100);
        return tenths % 10 === 0 ? `${tenths / 10} s` : `${(tenths / 10).toFixed(1)} s`;
    }
    if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
    if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
    return `${Math.floor(ms / 86_400_000)}d ${Math.floor((ms % 86_400_000) / 3_600_000)}h`;
}

/**
 * A raw cell value as plain text (the downgrade to v1, MCP), by column type. `null` or missing is an empty cell;
 * a value of the wrong JSON type is `String(value)`.
 */
export function formatCell(type: CliOutputColumnType | string | undefined, value: unknown): string {
    if (isNil(value)) return '';
    switch (type) {
        case 'number':
            if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : String(value);
            break;
        case 'bytes':
            if (typeof value === 'number') return formatBytesPlain(value);
            break;
        case 'duration':
            if (typeof value === 'number') return formatDurationPlain(value);
            break;
        case 'bool':
            if (typeof value === 'boolean') return value ? 'yes' : 'no';
            break;
        case 'link':
            if (typeof value === 'string') return value;
            if (typeof value === 'object' && !Array.isArray(value) && typeof (value as any).url === 'string') {
                const { text, url } = value as { text?: unknown; url: string };
                return typeof text === 'string' && text ? `${text} (${url})` : url;
            }
            break;
        case 'tags':
            if (Array.isArray(value)) return value.map((v) => (isNil(v) ? '' : String(v))).join(', ');
            break;
        default:
            // text, code, status, datetime and unknown types: the string as is
            if (typeof value === 'string') return value;
            break;
    }
    return String(value);
}

const CALLOUT_STYLE: Record<string, 'info' | 'warning' | 'error' | 'success'> = {
    tip: 'info',
    info: 'info',
    warning: 'warning',
    danger: 'error',
    success: 'success',
};

function textBlock(value: string, style?: 'success' | 'error' | 'info' | 'warning'): CliStructuredOutput {
    return style ? { type: 'text', value, style } : { type: 'text', value };
}

function treeLines(nodes: readonly CliOutputTreeNode[] | undefined, depth: number, out: string[]): void {
    for (const node of nodes ?? []) {
        out.push(`${'  '.repeat(depth)}${node?.label ?? ''}`);
        treeLines(node?.children, depth + 1, out);
    }
}

/** A v2 table row (array, or an object read by the column keys) as cells in column order. */
function rowCells(row: unknown, columns: readonly CliOutputColumn[]): unknown[] {
    if (Array.isArray(row)) return row;
    if (row && typeof row === 'object') return columns.map((c) => (c.key ? (row as Record<string, unknown>)[c.key] : undefined));
    return [row];
}

/**
 * A v2 block as v1 blocks (section 5 of the spec): the same function in all three servers. `id` is dropped; a block
 * without a v1 form gives text (or nothing: a running progress, an unknown type).
 */
export function downgradeOutput(block: CliOutputBlock | CliStructuredOutput): CliStructuredOutput[] {
    const b = block as CliOutputBlock;
    switch (b?.type) {
        case 'text':
            return [textBlock(b.value ?? '', b.style)];
        case 'table': {
            const columns = b.columns;
            const rows = columns?.length
                ? (b.rows ?? []).map((row) => {
                      const cells = rowCells(row, columns);
                      return columns.map((c, i) => formatCell(c.type, cells[i]));
                  })
                : (b.rows ?? []);
            const headers = columns?.length ? columns.map((c) => c.title) : (b.headers ?? []);
            return [{ type: 'table', headers, rows, ...(b.page ? { page: b.page } : {}) }];
        }
        case 'list':
            return [{ type: 'list', items: b.items ?? [], ...(b.ordered !== undefined ? { ordered: b.ordered } : {}) }];
        case 'json':
            return [{ type: 'json', value: b.value }];
        case 'key-value':
            return [
                {
                    type: 'key-value',
                    entries: (b.entries ?? []).map((e) => ({ key: e.key, value: e.type ? formatCell(e.type, e.value) : formatCell('text', e.value) })),
                },
            ];
        case 'heading':
            return [textBlock(b.text ?? '')];
        case 'panel':
            return [...(b.title ? [textBlock(b.title)] : []), ...(b.blocks ?? []).flatMap((inner) => downgradeOutput(inner))];
        case 'badges':
            return [textBlock((b.items ?? []).map((i) => i.label).join(' · '))];
        case 'tree': {
            const lines: string[] = [];
            treeLines(b.nodes, 0, lines);
            return [textBlock(lines.join('\n'))];
        }
        case 'progress':
            if (b.done !== true || !b.label) return [];
            return [textBlock(b.label, b.tone === 'error' ? 'error' : 'success')];
        case 'code':
        case 'diff':
            return [textBlock(b.title ? `${b.title}\n${b.value ?? ''}` : (b.value ?? ''))];
        case 'chart': {
            const unit = b.unit ?? '';
            if (b.kind === 'bar') {
                return [{ type: 'key-value', entries: (b.items ?? []).map((i) => ({ key: i.label, value: `${String(i.value)}${unit}` })) }];
            }
            const values = (b.values ?? []).map((v) => `${String(v)}${unit}`).join(', ');
            return [textBlock(`${b.title ? `${b.title}: ` : ''}${values}`)];
        }
        case 'callout':
            return [textBlock(b.title ? `${b.title}: ${b.value ?? ''}` : (b.value ?? ''), CALLOUT_STYLE[b.tone] ?? 'info')];
        case 'link':
            return [textBlock(b.text ? `${b.text}: ${b.url}` : b.url)];
        case 'actions':
            return [{ type: 'list', items: (b.items ?? []).map((i) => `${i.label}: ${i.command}`) }];
        case 'session':
            return [textBlock(b.title ? `Interactive session: ${b.title}` : 'Interactive session')];
        default:
            return [];
    }
}

/**
 * What a v1 client receives for v2 blocks written in order: the first version of each id only, a progress only
 * once it is done; each block downgraded. Feed the blocks one by one with {@link CliOutputV1Filter.push}.
 */
export class CliOutputV1Filter {
    private readonly sent = new Set<string>();

    /** The v1 blocks to send for `block` (none when an earlier version of its id was sent). */
    push(block: CliOutputBlock | CliStructuredOutput): CliStructuredOutput[] {
        const id = (block as { id?: unknown }).id;
        if (typeof id === 'string') {
            if (block.type === 'progress' && (block as CliOutputProgressBlock).done !== true) return [];
            if (this.sent.has(id)) return [];
            this.sent.add(id);
        }
        return downgradeOutput(block);
    }
}

/** The v1 blocks a v1 client receives for `blocks` written in order (see {@link CliOutputV1Filter}). */
export function downgradeSequence(blocks: readonly (CliOutputBlock | CliStructuredOutput)[]): CliStructuredOutput[] {
    const filter = new CliOutputV1Filter();
    return blocks.flatMap((b) => filter.push(b));
}

/** `blocks` as `/execute` returns them to a v2 client: the last version of each id, at the position of the first. */
export function collectOutputBlocks<T extends { id?: string } | CliStructuredOutput>(blocks: readonly T[]): T[] {
    const out: T[] = [];
    const at = new Map<string, number>();
    for (const block of blocks) {
        const id = (block as { id?: unknown }).id;
        if (typeof id === 'string' && at.has(id)) {
            out[at.get(id)!] = block;
            continue;
        }
        if (typeof id === 'string') at.set(id, out.length);
        out.push(block);
    }
    return out;
}

/**
 * The line under a paged table: which rows these are (1-based) and the `skip` for the next ones,
 * e.g. `(rows 51-100 of 120; next: skip=100)`.
 */
export function describeTablePage(page: CliTablePage, rowCount: number): string {
    const hasTotal = page.total !== undefined && page.total !== null;
    if (page.truncated === true) {
        return `(first ${rowCount}${hasTotal ? ` of ${page.total}` : ''} rows; the command does not page, narrow it down to see the rest)`;
    }
    const total = hasTotal ? ` of ${page.total}` : '';
    if (rowCount <= 0) {
        return `(no rows at skip=${page.skip}${total})`;
    }
    const next = page.hasMore ? `; next: skip=${page.skip + rowCount}` : '';
    return `(rows ${page.skip + 1}-${page.skip + rowCount}${total}${next})`;
}

/**
 * v1 blocks as plain text: text as is, tables `a | b` (with the page line), lists one per line, json pretty,
 * key-value `k: v`; blocks joined with a newline. v2 blocks are downgraded first.
 */
export function renderOutputText(outputs: readonly (CliStructuredOutput | CliOutputBlock)[]): string {
    const blocks: string[] = [];
    for (const raw of outputs ?? []) {
        const v1 = isV1Block(raw) ? [raw as CliStructuredOutput] : downgradeOutput(raw as CliOutputBlock);
        for (const output of v1) {
            switch (output?.type) {
                case 'text':
                    blocks.push(output.value ?? '');
                    break;
                case 'table': {
                    const lines = [(output.headers ?? []).join(' | '), ...(output.rows ?? []).map((r) => (r ?? []).join(' | '))];
                    if (output.page) lines.push(describeTablePage(output.page, output.rows?.length ?? 0));
                    blocks.push(lines.join('\n'));
                    break;
                }
                case 'list':
                    blocks.push((output.items ?? []).join('\n'));
                    break;
                case 'json':
                    blocks.push(JSON.stringify(output.value, null, 2) ?? 'null');
                    break;
                case 'key-value':
                    blocks.push((output.entries ?? []).map((e) => `${e.key}: ${e.value}`).join('\n'));
                    break;
                default:
                    blocks.push(JSON.stringify(output));
            }
        }
    }
    return blocks.join('\n');
}

/** True when the block is one a v1 client renders as is (no v2 fields). */
function isV1Block(block: unknown): boolean {
    const b = block as CliOutputBlock;
    if (!b || typeof b !== 'object') return false;
    if ((b as { id?: unknown }).id !== undefined) return false;
    switch (b.type) {
        case 'text':
            return b.spans === undefined;
        case 'table':
            return b.columns === undefined && b.rowCommands === undefined && b.interactive === undefined;
        case 'key-value':
            return (b.entries ?? []).every((e) => e.type === undefined && e.tones === undefined);
        case 'list':
        case 'json':
            return true;
        default:
            // Unknown types render as JSON, as before
            return !KNOWN_V2_TYPES.has((b as { type: string }).type);
    }
}

const KNOWN_V2_TYPES = new Set(['heading', 'panel', 'badges', 'tree', 'progress', 'code', 'diff', 'chart', 'callout', 'link', 'actions', 'session']);
