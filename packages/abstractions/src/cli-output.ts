import { CliPageRequest } from './cli-paging';
import { CliProcessCommand } from './cli-process-command';
import { CliStructuredOutput, CliTablePage } from './cli-structured-response';
import {
    CliOutputAction,
    CliOutputBadge,
    CliOutputBarItem,
    CliOutputBlock,
    CliOutputCalloutTone,
    CliOutputColumn,
    CliOutputColumnType,
    CliOutputIconName,
    CliOutputKeyValueEntry,
    CliOutputProgressBlock,
    CliOutputSpan,
    CliOutputTableBlock,
    CliOutputTone,
    CliOutputTreeNode,
    CliOutputV1Filter,
    collectOutputBlocks,
} from './cli-output-blocks';

/** The kinds of prompt a command can ask. */
export type CliPromptKind = 'confirm' | 'select' | 'multiselect' | 'input' | 'password';

/** An option of a `select` or `multiselect` prompt. */
export interface CliPromptOption {
    label: string;
    value: string;
}

/** A prompt as the server sends it (`event: prompt`, without the stream id). */
export interface CliPromptRequest {
    /** `p1`, `p2`, ... in the order the command asks. */
    id: string;
    kind: CliPromptKind;
    message: string;
    default?: boolean | string | string[];
    options?: CliPromptOption[];
    placeholder?: string;
}

/** The answer to a prompt: a value by kind, or cancelled (Esc, Ctrl+C, timeout, abort). */
export type CliPromptAnswer = { value: unknown; cancelled?: false } | { cancelled: true };

/** Asks the client one prompt and waits for the answer (the route of a streaming, interactive request). */
export type CliPromptAsker = (prompt: CliPromptRequest) => Promise<CliPromptAnswer>;

/**
 * Thrown by a prompt when the request cannot answer it (not interactive: MCP, jobs, `/execute`, a piped command) and
 * no default was given. Uncaught, it ends the command with exit code 1 and its message as the one error text.
 */
export class CliPromptUnavailableError extends Error {
    readonly prompt: string;
    readonly flag?: string;

    constructor(message: string, flag?: string) {
        super(`This command needs an answer (${message}). Run it in an interactive terminal${flag ? `, or pass --${flag}` : ''}`);
        this.name = 'CliPromptUnavailableError';
        this.prompt = message;
        if (flag) this.flag = flag;
    }
}

/**
 * Thrown by {@link ICliOutput.session} when the request cannot open an interactive session (an older client, `/execute`
 * from a script, MCP, a job). Uncaught, it ends the command with exit code 1 and its message as the one error text.
 */
export class CliSessionUnavailableError extends Error {
    readonly title?: string;

    constructor(title?: string) {
        super(`This command opens an interactive session${title ? ` (${title})` : ''}. Run it in a web CLI terminal, version 2.12 or newer`);
        this.name = 'CliSessionUnavailableError';
        if (title) this.title = title;
    }
}

/** A key-value entry value: a string, or a raw value with its type (formatted like a table cell). */
export type CliOutputKeyValueInput = string | number | boolean | null | undefined | { value: unknown; type?: CliOutputColumnType; tones?: Record<string, CliOutputTone> };

/** Options of {@link ICliOutput.table}. */
export interface CliOutputTableOptions {
    /** The rows that were asked for (`CliPaging.from(command)`): the table is one page of a longer result. */
    page?: CliPageRequest;
    /** All rows of the result, when known. */
    total?: number;
    /** Whether more rows follow; default `page.skip + rows.length < total` (false without a total). */
    hasMore?: boolean;
    /** The command that opens a row: an array by row index, or a function of the row (null: none). */
    rowCommand?: ReadonlyArray<string | null> | ((row: any, index: number) => string | null | undefined);
    /** Asks for the pager (an interactive terminal). */
    interactive?: boolean;
    /** Live updates: a later table with the same id replaces this one. */
    id?: string;
}

/** A running progress: a spinner, or a bar when it has a total. */
export interface ICliOutputProgress {
    readonly id: string;
    /** A new value (and label). */
    update(value: number, label?: string): void;
    /** Ends it (value = total when the total is known). */
    done(label?: string): void;
    /** Ends it in the error tone. */
    fail(label?: string): void;
}

/**
 * Where a command writes output v2 (`handleOutputAsync`). It sends each block as it is written on
 * `/execute/stream` and collects on the other paths; for a v1 client (`version` 1) it downgrades itself,
 * so a command is written once.
 */
export interface ICliOutput {
    /** The output version the client renders (1 or 2). */
    readonly version: 1 | 2;
    /** Whether the client can answer prompts on this request. */
    readonly interactive: boolean;
    /** Whether the client can open interactive sessions on this request ({@link ICliOutput.session}). */
    readonly sessions: boolean;

    text(value: string, style?: 'success' | 'error' | 'info' | 'warning'): void;
    /** Rich text: the spans, with the plain text as `value`. */
    rich(spans: CliOutputSpan[]): void;
    success(value: string): void;
    error(value: string): void;
    info(value: string): void;
    warning(value: string): void;

    heading(text: string, options?: { level?: 1 | 2; icon?: CliOutputIconName }): void;
    /** A table: `rows` are objects (cells read by column `key`) or arrays in column order. */
    table(rows: ReadonlyArray<Record<string, unknown> | unknown[]>, columns: CliOutputColumn[], options?: CliOutputTableOptions): void;
    list(items: string[], ordered?: boolean): void;
    json(value: unknown): void;
    /** Entries as an object (`{ Uptime: { value: 7500000, type: 'duration' } }`) or an array. */
    keyValue(entries: Record<string, CliOutputKeyValueInput> | ReadonlyArray<CliOutputKeyValueEntry>): void;
    /** A titled box; `build(inner)` writes its blocks. */
    panel(title: string | undefined, build: (inner: ICliOutput) => void, options?: { tone?: CliOutputTone }): void;
    badges(items: CliOutputBadge[]): void;
    tree(nodes: CliOutputTreeNode[]): void;
    code(value: string, options?: { language?: string; title?: string }): void;
    diff(value: string, options?: { title?: string }): void;
    sparkline(values: number[], options?: { title?: string; unit?: string }): void;
    bar(items: CliOutputBarItem[], options?: { title?: string; unit?: string }): void;
    callout(tone: CliOutputCalloutTone, value: string, options?: { title?: string; spans?: CliOutputSpan[] }): void;
    link(url: string, text?: string): void;
    actions(items: CliOutputAction[]): void;
    /**
     * Asks the client to open an interactive session on one of this server's WebSockets (`path` starts with `/ws/`;
     * `params` are added to its query) once the blocks before it are shown. Write it last and return 0. Throws
     * {@link CliSessionUnavailableError} when {@link ICliOutput.sessions} is false.
     */
    session(path: string, params?: Record<string, string>, options?: { title?: string }): void;

    /** Starts a progress (sent at once); `id` defaults to `progress-<n>`. */
    progress(label?: string, options?: { total?: number; value?: number; id?: string }): ICliOutputProgress;
    /** Re-sends `block` under `id`: it replaces the earlier block with that id. */
    update(id: string, block: CliOutputBlock): void;
    /** Sends a raw block. */
    emit(block: CliOutputBlock | CliStructuredOutput): void;

    /** Yes or no. `flag` (default `yes`) on the command line answers yes without asking. */
    confirm(message: string, options?: { default?: boolean; flag?: string }): Promise<boolean>;
    select(message: string, options: ReadonlyArray<CliPromptOption | string>, settings?: { default?: string }): Promise<string | undefined>;
    multiSelect(message: string, options: ReadonlyArray<CliPromptOption | string>, settings?: { default?: string[] }): Promise<string[] | undefined>;
    input(message: string, options?: { default?: string; placeholder?: string }): Promise<string | undefined>;
    /** Never has a default; the answer is never logged. */
    password(message: string): Promise<string | undefined>;
}

/** `'Last run'` -> `lastRun`: the default column key. */
export function columnKey(title: string): string {
    const words = title.split(/[^A-Za-z0-9]+/).filter(Boolean);
    return words
        .map((w, i) => (i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
        .join('');
}

function column(type: CliOutputColumnType, title: string, key?: string): CliOutputColumn {
    return { key: key ?? columnKey(title), title, type };
}

/** Column helpers: without a key, the key is the title in camelCase (`'Last run'` -> `lastRun`). */
export const col = {
    text: (title: string, key?: string) => column('text', title, key),
    status: (title: string, tones?: Record<string, CliOutputTone>, key?: string): CliOutputColumn => ({
        ...column('status', title, key),
        ...(tones ? { tones } : {}),
    }),
    number: (title: string, key?: string) => column('number', title, key),
    bytes: (title: string, key?: string) => column('bytes', title, key),
    duration: (title: string, key?: string) => column('duration', title, key),
    datetime: (title: string, key?: string) => column('datetime', title, key),
    bool: (title: string, key?: string) => column('bool', title, key),
    link: (title: string, key?: string) => column('link', title, key),
    code: (title: string, key?: string) => column('code', title, key),
    tags: (title: string, key?: string) => column('tags', title, key),
};

const SPAN_KEYS = ['tone', 'bold', 'dim', 'italic', 'underline', 'code', 'link', 'command', 'icon'] as const;

/** A span: `span('2', { bold: true })`. Fields in the wire order. */
export function span(text: string, style: Omit<CliOutputSpan, 'text'> = {}): CliOutputSpan {
    const out: CliOutputSpan = { text };
    for (const key of SPAN_KEYS) {
        if (style[key] !== undefined) (out as any)[key] = style[key];
    }
    return out;
}

/** A span holding only an icon. */
export function icon(name: CliOutputIconName): CliOutputSpan {
    return { text: '', icon: name };
}

/** Copies the defined fields of `fields` onto `target` in their order (optional fields are omitted, never null). */
function put<T extends object>(target: T, fields: Record<string, unknown>): T {
    for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined) (target as any)[k] = v;
    }
    return target;
}

function normalizeOptions(options: ReadonlyArray<CliPromptOption | string>): CliPromptOption[] {
    return options.map((o) => (typeof o === 'string' ? { label: o, value: o } : { label: o.label, value: o.value }));
}

function truthyFlag(value: unknown): boolean {
    return value === true || value === 'true';
}

/** Options of a {@link CliOutput}. */
export interface CliOutputOptions {
    /** The output version the client renders (default 2; below 2 is 1). */
    version?: number;
    /** The command being run (prompt flags are read from its args). */
    command?: CliProcessCommand;
    /** Asks the client a prompt; without it the output is not interactive. */
    ask?: CliPromptAsker;
    /** The client can open interactive sessions (the request said `sessions: true`). */
    sessions?: boolean;
    /** Applied to every block before it is sent or collected (the `maxTableRows` limit). */
    transform?: (block: CliOutputBlock) => CliOutputBlock;
}

/**
 * The base of the output implementations: builds the blocks, applies the downgrade for a v1 client and asks prompts.
 * Subclasses deliver each block ({@link deliver}).
 */
export abstract class CliOutput implements ICliOutput {
    readonly version: 1 | 2;
    readonly interactive: boolean;
    readonly sessions: boolean;
    private readonly v1Filter = new CliOutputV1Filter();
    private progressCount = 0;
    private promptCount = 0;

    constructor(protected readonly options: CliOutputOptions = {}) {
        this.version = (options.version ?? 2) >= 2 ? 2 : 1;
        this.interactive = !!options.ask;
        this.sessions = options.sessions === true;
    }

    /** Sends or keeps one block, already downgraded for a v1 client. */
    protected abstract deliver(block: CliOutputBlock | CliStructuredOutput): void;

    emit(block: CliOutputBlock | CliStructuredOutput): void {
        const shaped = this.options.transform ? this.options.transform(block as CliOutputBlock) : block;
        if (this.version >= 2) {
            this.deliver(shaped);
            return;
        }
        for (const v1 of this.v1Filter.push(shaped)) this.deliver(v1);
    }

    text(value: string, style?: 'success' | 'error' | 'info' | 'warning'): void {
        this.emit(style ? { type: 'text', value, style } : { type: 'text', value });
    }

    rich(spans: CliOutputSpan[]): void {
        this.emit({ type: 'text', value: spans.map((s) => s.text).join(''), spans });
    }

    success(value: string): void {
        this.text(value, 'success');
    }

    error(value: string): void {
        this.text(value, 'error');
    }

    info(value: string): void {
        this.text(value, 'info');
    }

    warning(value: string): void {
        this.text(value, 'warning');
    }

    heading(text: string, options: { level?: 1 | 2; icon?: CliOutputIconName } = {}): void {
        this.emit(put({ type: 'heading', text } as CliOutputBlock, { level: options.level, icon: options.icon }));
    }

    table(rows: ReadonlyArray<Record<string, unknown> | unknown[]>, columns: CliOutputColumn[], options: CliOutputTableOptions = {}): void {
        const cells = rows.map((row) => (Array.isArray(row) ? [...row] : columns.map((c) => (c.key ? (row as Record<string, unknown>)?.[c.key] : undefined) ?? null)));
        let page: CliTablePage | undefined;
        if (options.page) {
            const hasMore = options.hasMore ?? (options.total !== undefined && options.page.skip + rows.length < options.total);
            page = put({ skip: options.page.skip, take: options.page.take } as CliTablePage, { total: options.total });
            page.hasMore = hasMore;
        }
        let rowCommands: (string | null)[] | undefined;
        if (options.rowCommand) {
            const rc = options.rowCommand;
            rowCommands = rows.map((row, i) => (typeof rc === 'function' ? rc(row, i) : rc[i]) ?? null);
        }
        const block: CliOutputTableBlock = put({ type: 'table' } as CliOutputTableBlock, {
            id: options.id,
            headers: columns.map((c) => c.title),
            rows: cells,
            page,
            columns: columns.map((c) => put({} as CliOutputColumn, { key: c.key, title: c.title, type: c.type, align: c.align, tones: c.tones })),
            rowCommands,
            interactive: options.interactive,
        });
        this.emit(block);
    }

    list(items: string[], ordered?: boolean): void {
        this.emit(ordered ? { type: 'list', items, ordered: true } : { type: 'list', items });
    }

    json(value: unknown): void {
        this.emit({ type: 'json', value });
    }

    keyValue(entries: Record<string, CliOutputKeyValueInput> | ReadonlyArray<CliOutputKeyValueEntry>): void {
        const list: CliOutputKeyValueEntry[] = Array.isArray(entries)
            ? (entries as CliOutputKeyValueEntry[]).map((e) => this.entry(e.key, e.type ? { value: e.value, type: e.type, tones: e.tones } : e.value))
            : Object.entries(entries as Record<string, CliOutputKeyValueInput>).map(([key, value]) => this.entry(key, value));
        this.emit({ type: 'key-value', entries: list });
    }

    private entry(key: string, value: CliOutputKeyValueInput | unknown): CliOutputKeyValueEntry {
        if (value !== null && typeof value === 'object' && !Array.isArray(value) && 'value' in (value as object)) {
            const v = value as { value: unknown; type?: CliOutputColumnType; tones?: Record<string, CliOutputTone> };
            if (v.type) return put({ key, value: v.value ?? null } as CliOutputKeyValueEntry, { type: v.type, tones: v.tones });
            value = v.value;
        }
        return { key, value: value === null || value === undefined ? '' : typeof value === 'string' ? value : String(value) };
    }

    panel(title: string | undefined, build: (inner: ICliOutput) => void, options: { tone?: CliOutputTone } = {}): void {
        const inner = new CliCollectingOutput({ version: 2, command: this.options.command });
        build(inner);
        const blocks = inner.blocks.filter((b) => b.type !== 'panel') as CliOutputBlock[];
        this.emit(put({ type: 'panel' } as CliOutputBlock, { title, tone: options.tone, blocks }));
    }

    badges(items: CliOutputBadge[]): void {
        this.emit({ type: 'badges', items: items.map((i) => put({ label: i.label } as CliOutputBadge, { tone: i.tone, icon: i.icon })) });
    }

    tree(nodes: CliOutputTreeNode[]): void {
        const shape = (n: CliOutputTreeNode): CliOutputTreeNode =>
            put({ label: n.label } as CliOutputTreeNode, { spans: n.spans, icon: n.icon, children: n.children?.map(shape) });
        this.emit({ type: 'tree', nodes: nodes.map(shape) });
    }

    code(value: string, options: { language?: string; title?: string } = {}): void {
        this.emit(put({ type: 'code', value } as CliOutputBlock, { language: options.language, title: options.title }));
    }

    diff(value: string, options: { title?: string } = {}): void {
        this.emit(put({ type: 'diff', value } as CliOutputBlock, { title: options.title }));
    }

    sparkline(values: number[], options: { title?: string; unit?: string } = {}): void {
        this.emit(put({ type: 'chart', kind: 'sparkline' } as CliOutputBlock, { title: options.title, unit: options.unit, values }));
    }

    bar(items: CliOutputBarItem[], options: { title?: string; unit?: string } = {}): void {
        const bars = items.map((i) => put({ label: i.label, value: i.value } as CliOutputBarItem, { tone: i.tone }));
        this.emit(put({ type: 'chart', kind: 'bar' } as CliOutputBlock, { title: options.title, unit: options.unit, items: bars }));
    }

    callout(tone: CliOutputCalloutTone, value: string, options: { title?: string; spans?: CliOutputSpan[] } = {}): void {
        this.emit(put({ type: 'callout', tone } as CliOutputBlock, { title: options.title, value, spans: options.spans }));
    }

    link(url: string, text?: string): void {
        this.emit(put({ type: 'link' } as CliOutputBlock, { text, url }));
    }

    session(path: string, params?: Record<string, string>, options: { title?: string } = {}): void {
        if (!this.sessions) throw new CliSessionUnavailableError(options.title);
        this.emit(put({ type: 'session', path } as CliOutputBlock, { params, title: options.title }));
    }

    actions(items: CliOutputAction[]): void {
        this.emit({ type: 'actions', items: items.map((i) => put({ label: i.label, command: i.command } as CliOutputAction, { tone: i.tone })) });
    }

    progress(label?: string, options: { total?: number; value?: number; id?: string } = {}): ICliOutputProgress {
        const id = options.id ?? `progress-${++this.progressCount}`;
        const state: { label?: string; value?: number; total?: number } = { label, value: options.value, total: options.total };
        const send = (extra: { done?: boolean; tone?: CliOutputTone } = {}) =>
            this.emit(put({ type: 'progress', id } as CliOutputProgressBlock, { label: state.label, value: state.value, total: state.total, done: extra.done, tone: extra.tone }));
        send();
        let ended = false;
        return {
            id,
            update: (value: number, newLabel?: string) => {
                if (ended) return;
                state.value = value;
                if (newLabel !== undefined) state.label = newLabel;
                send();
            },
            done: (newLabel?: string) => {
                if (ended) return;
                ended = true;
                if (newLabel !== undefined) state.label = newLabel;
                if (state.total !== undefined) state.value = state.total;
                send({ done: true });
            },
            fail: (newLabel?: string) => {
                if (ended) return;
                ended = true;
                if (newLabel !== undefined) state.label = newLabel;
                send({ done: true, tone: 'error' });
            },
        };
    }

    update(id: string, block: CliOutputBlock): void {
        const { type, id: _old, ...rest } = block as CliOutputBlock & { id?: string };
        this.emit({ type, id, ...rest } as CliOutputBlock);
    }

    async confirm(message: string, options: { default?: boolean; flag?: string } = {}): Promise<boolean> {
        const flag = options.flag ?? 'yes';
        if (truthyFlag(this.options.command?.args?.[flag])) return true;
        const answer = await this.ask({ kind: 'confirm', message, default: options.default }, flag);
        if (answer === NO_ASK) return options.default as boolean;
        return answer.cancelled ? false : answer.value === true;
    }

    async select(message: string, options: ReadonlyArray<CliPromptOption | string>, settings: { default?: string } = {}): Promise<string | undefined> {
        const answer = await this.ask({ kind: 'select', message, default: settings.default, options: normalizeOptions(options) });
        if (answer === NO_ASK) return settings.default;
        return answer.cancelled || typeof answer.value !== 'string' ? undefined : answer.value;
    }

    async multiSelect(message: string, options: ReadonlyArray<CliPromptOption | string>, settings: { default?: string[] } = {}): Promise<string[] | undefined> {
        const answer = await this.ask({ kind: 'multiselect', message, default: settings.default, options: normalizeOptions(options) });
        if (answer === NO_ASK) return settings.default;
        if (answer.cancelled || !Array.isArray(answer.value)) return undefined;
        return answer.value.filter((v): v is string => typeof v === 'string');
    }

    async input(message: string, options: { default?: string; placeholder?: string } = {}): Promise<string | undefined> {
        const answer = await this.ask({ kind: 'input', message, default: options.default, placeholder: options.placeholder });
        if (answer === NO_ASK) return options.default;
        return answer.cancelled || typeof answer.value !== 'string' ? undefined : answer.value;
    }

    async password(message: string): Promise<string | undefined> {
        const answer = await this.ask({ kind: 'password', message });
        if (answer === NO_ASK) return undefined;
        return answer.cancelled || typeof answer.value !== 'string' ? undefined : answer.value;
    }

    /**
     * Asks the client, or `NO_ASK` when not interactive and the prompt has a default (the caller returns it).
     * Throws {@link CliPromptUnavailableError} when not interactive without a default.
     */
    private async ask(prompt: Omit<CliPromptRequest, 'id'>, flag?: string): Promise<CliPromptAnswer | typeof NO_ASK> {
        if (!this.options.ask) {
            if (prompt.default !== undefined && prompt.kind !== 'password') return NO_ASK;
            throw new CliPromptUnavailableError(prompt.message, flag);
        }
        const request = put({ id: `p${++this.promptCount}`, kind: prompt.kind, message: prompt.message } as CliPromptRequest, {
            default: prompt.kind === 'password' ? undefined : prompt.default,
            options: prompt.options,
            placeholder: prompt.placeholder,
        });
        return this.options.ask(request);
    }
}

const NO_ASK = Symbol('no-ask');

/**
 * Collects the blocks (`/execute`, MCP, `handleAsync` text): for v2 the last version of each id at the position of
 * the first; for v1 the downgraded blocks a v1 client receives.
 */
export class CliCollectingOutput extends CliOutput {
    private readonly written: (CliOutputBlock | CliStructuredOutput)[] = [];

    constructor(options: Omit<CliOutputOptions, 'ask'> = {}) {
        super({ ...options, ask: undefined });
    }

    protected deliver(block: CliOutputBlock | CliStructuredOutput): void {
        this.written.push(block);
    }

    /** The blocks as `/execute` returns them. */
    get blocks(): (CliOutputBlock | CliStructuredOutput)[] {
        return this.version >= 2 ? collectOutputBlocks(this.written) : [...this.written];
    }
}

/** Sends each block as it is written (`/execute/stream`): `send` writes one `event: output`. */
export class CliStreamingOutput extends CliOutput {
    constructor(
        private readonly send: (block: CliOutputBlock | CliStructuredOutput) => void,
        options: CliOutputOptions = {},
    ) {
        super(options);
    }

    protected deliver(block: CliOutputBlock | CliStructuredOutput): void {
        this.send(block);
    }
}

/**
 * Runs an output method: its exit code (nothing = 0). A {@link CliPromptUnavailableError} that the command does not
 * catch writes its message as one error text and gives exit code 1; other errors are thrown.
 */
export async function runCliOutputMethod(fn: () => Promise<number | void> | number | void, out: ICliOutput): Promise<number> {
    try {
        const code = await fn();
        return typeof code === 'number' ? code : 0;
    } catch (err) {
        if (err instanceof CliPromptUnavailableError || err instanceof CliSessionUnavailableError || (err as Error)?.name === 'CliPromptUnavailableError' || (err as Error)?.name === 'CliSessionUnavailableError') {
            out.error((err as Error).message);
            return 1;
        }
        throw err;
    }
}
