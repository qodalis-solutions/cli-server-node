/**
 * The `data` server command: the data explorer's operations for anything that runs server commands (the web terminal
 * through `/api/v1/qd/execute`, scripts, an agent), without the browser-side `data-explorer` plugin. Every
 * sub-command calls the one function of the {@link DataExplorerFacade} that the matching `data_*` MCP tool calls, as
 * the calling user, so permissions, rate limit, allowed objects, masking, read-only rules and audit are the REST routes'.
 *
 * Output is output v2 (tables with the column types, key-value blocks, code); `--json` prints exactly the JSON the
 * matching REST route answers. Exit codes: 0 success, 1 failure or refusal, 2 confirmation required or usage error.
 * A statement that changes data runs only with `--confirm <token>` of the answer that listed it (there is no `--yes`).
 */
import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliProcessCommand,
    ICliCommandProcessor,
    ICliOutput,
    CliOutputColumn,
    CliOutputTreeNode,
    getPositionals,
    scrubSecrets,
    splitShellWords,
} from '@qodalis/server-abstractions';
import { DATA_EXPLORER_PARAMETER_TYPES, isParameterType } from '@qodalis/server-abstractions';
import type { DataAnswer, DataCall, DataExplorerFacade } from './data-explorer-facade';
import { wire } from './data-explorer-facade';
import { DataExplorerSourceError } from '@qodalis/server-abstractions';
import type { DataExplorerSourceInput, DataExplorerSourceManager } from './sources/manager';
import { DATA_ADMIN_PERMISSION } from './sources/controller';

/** The permission the command needs (the routes ask the same of a caller). */
const QUERY_PERMISSION = 'data:query';

/** Exit codes: success, failure or refusal, confirmation required or a mistake in the command line. */
export const DATA_EXIT = { ok: 0, failed: 1, usage: 2 } as const;

/** The MCP tool(s) each sub-command path stands for (the coverage test holds both lists to each other). */
export const DATA_COMMAND_TOOLS: Record<string, string> = {
    sources: 'data_sources',
    schema: 'data_schema',
    objects: 'data_objects',
    describe: 'data_describe',
    count: 'data_count',
    browse: 'data_browse',
    query: 'data_query',
    explain: 'data_explain',
    cancel: 'data_cancel',
    export: 'data_export',
    relations: 'data_relations',
    access: 'data_access',
    'saved list': 'data_saved_list',
    'saved show': 'data_saved_get',
    'saved create': 'data_saved_create',
    'saved update': 'data_saved_update',
    'saved delete': 'data_saved_delete',
    'saved run': 'data_saved_run',
};

// ── Terminal safety ─────────────────────────────────────────────────

/** Controls (except tab and line feed), DEL, the C1 range, line and paragraph separators and the bidirectional overrides. */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** The `\xNN` or `\uNNNN` spelling of a character. */
const spelled = (c: string): string => (c.charCodeAt(0) <= 0xff ? `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}` : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Text of a database (or of an error) for a terminal: control sequences are spelled out, never sent. Line feeds and tabs stay. */
export function safeText(text: string): string {
    return text.replace(/\r\n?/g, '\n').replace(UNSAFE, spelled);
}

/** A table cell: one line, so a line feed and a tab are spelled out as well. */
function safeCell(text: string): string {
    return safeText(text).replace(/\n/g, '\\n').replace(/\t/g, '\\t');
}

/**
 * The JSON of an answer as text: a character a terminal could act on (C1 controls, separators, bidirectional overrides)
 * that JSON.stringify leaves as it is becomes its `\uNNNN` escape, which is the same JSON string.
 */
export function jsonText(value: unknown): string {
    return JSON.stringify(wire(value), null, 2).replace(/[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// ── Reading the command line ────────────────────────────────────────

/** A mistake in the command line (exit code 2). */
class UsageError extends Error {}

/** An option name as it is compared: without case and dashes (`--maxRows` is `--max-rows`). */
const normalizedName = (name: string): string => name.replace(/-/g, '').toLowerCase();

/** The words of the raw line before and after a `--` (the options end there); both empty when the line is missing or cannot be read. */
function wordsAroundTerminator(command: CliProcessCommand): { before: string[]; after: string[] } {
    try {
        const words = splitShellWords(command.rawCommand ?? '');
        const end = words.indexOf('--');
        return end < 0 ? { before: words, after: [] } : { before: words.slice(0, end), after: words.slice(end + 1) };
    } catch {
        return { before: [], after: [] };
    }
}

/** The options among the words, each by its name with the dashes as typed (`z` is `-z`, `Max-Row` is `--Max-Row`), in the order given. */
function typedOptions(words: string[]): Map<string, string> {
    const typed = new Map<string, string>();
    for (const word of words) {
        const option = /^(--?)([A-Za-z][\w-]*)(=|$)/.exec(word);
        if (option && !typed.has(option[2])) typed.set(option[2], `${option[1]}${option[2]}`);
    }
    return typed;
}

/** The spellings an option goes by, each by its comparable name: the declared name and the aliases. */
function declaredNames(parameters: readonly CliCommandParameterDescriptor[]): Map<string, string> {
    const names = new Map<string, string>();
    for (const p of parameters) for (const name of [p.name, ...(p.aliases ?? [])]) names.set(normalizedName(name), name);
    return names;
}

/**
 * The options of a command line against the declared ones: `unknown` are the options it does not declare, as typed (`-z`, `--zz`), once each in the
 * order given; `args` are the given ones under their declared names (`maxRows` as `max-rows`), so every reader finds what was typed. The raw line is
 * read as well as the parsed args: a client that kept `--name=value` as text still has its mistake found. Words after a `--` are not options,
 * whatever the client made of them; `value` is the positional text the server keeps under that name, unless `--value` was typed.
 */
function checkOptions(command: CliProcessCommand, declared: Map<string, string>): { unknown: string[]; args: Record<string, unknown> } {
    const { before, after } = wordsAroundTerminator(command);
    const onLine = typedOptions(before);
    const afterTerminator = typedOptions(after);
    const unknown = [...onLine].filter(([name]) => !declared.has(normalizedName(name))).map(([, typed]) => typed);
    const args: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(command.args ?? {})) {
        const name = declared.get(normalizedName(key));
        if (name !== undefined) {
            if (!(name in args) || key === name) args[name] = value;
        } else if (onLine.has(key) || afterTerminator.has(key)) continue;
        else if (key === 'value') args[key] = value;
        else unknown.push(key.length === 1 ? `-${key}` : `--${key}`);
    }
    return { unknown: [...new Set(unknown)], args };
}

/** Whether `--yes` or `-y` was given (a name compared without case). */
const gaveYes = (command: CliProcessCommand): boolean => Object.entries(command.args ?? {}).some(([key, value]) => ['yes', 'y'].includes(normalizedName(key)) && value !== undefined && value !== null);

const unknownMessage = (unknown: string[]): string => `unknown option ${unknown.join(', ')}`;

/** The group commands (`data`, `data saved`) only list their sub-commands, so `--json` is the one option they know. */
function refuseUnknownInGroup(command: CliProcessCommand, out: ICliOutput, usage: string): number | undefined {
    const { unknown } = checkOptions(command, declaredNames([jsonParam]));
    if (unknown.length === 0) return undefined;
    const message = unknownMessage(unknown);
    if (bool(command, 'json')) out.text(jsonText({ error: message, errorCode: 'usage' }));
    else {
        out.error(safeText(message));
        out.info(`Usage: ${usage}`);
    }
    return DATA_EXIT.usage;
}

const flag = (command: CliProcessCommand, ...names: string[]): unknown => {
    for (const name of names) {
        const value = command.args?.[name];
        if (value !== undefined && value !== null) return value;
    }
    return undefined;
};

/** A text flag: absent is undefined; a flag without a value is a mistake. */
function text(command: CliProcessCommand, ...names: string[]): string | undefined {
    const value = flag(command, ...names);
    if (value === undefined || value === false) return undefined;
    if (value === true) throw new UsageError(`--${names[0]} needs a value.`);
    return String(value);
}

/** A whole-number flag. */
function whole(command: CliProcessCommand, ...names: string[]): number | undefined {
    const value = text(command, ...names);
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value.trim())) throw new UsageError(`--${names[0]} must be a whole number.`);
    return Number(value.trim());
}

/** A yes-or-no flag (`--name`, `--name true`, `--name false`). */
function bool(command: CliProcessCommand, ...names: string[]): boolean {
    const value = flag(command, ...names);
    return value === true || value === 'true';
}

/** The `--param` values of a command line, however the client sent them (each `--param` once, in order). */
function paramFlags(command: CliProcessCommand): string[] {
    const found: string[] = [];
    try {
        const words = splitShellWords(command.rawCommand ?? '');
        for (let i = 0; i < words.length; i++) {
            const w = words[i];
            if (w === '--param' && i + 1 < words.length) found.push(words[++i]);
            else if (w.startsWith('--param=')) found.push(w.slice('--param='.length));
        }
    } catch {
        // an unbalanced quote: the parsed args below
    }
    if (found.length > 0) return found;
    const given = command.args?.param;
    if (Array.isArray(given)) return given.map(String);
    if (typeof given === 'string') return [given];
    if (given === true) throw new UsageError('--param needs name=value or name:type=value.');
    return [];
}

/** One `--param name[:type]=value` as the value the request carries (a numeric type keeps its text: it is bound exactly). */
function parameterValue(name: string, type: string | undefined, raw: string): unknown {
    switch (type) {
        case 'null':
            return null;
        case 'boolean':
            if (!/^(true|false)$/i.test(raw.trim())) throw new UsageError(`--param ${name}:boolean needs true or false.`);
            return raw.trim().toLowerCase() === 'true';
        case 'json':
            try {
                return JSON.parse(raw);
            } catch {
                throw new UsageError(`--param ${name}:json needs a JSON value.`);
            }
        default:
            return raw;
    }
}

/** `--param name=value` and `--param name:type=value`: the values and their declared types. */
export function parseParameters(command: CliProcessCommand): { parameters?: Record<string, unknown>; parameterTypes?: Record<string, string> } {
    const parameters: Record<string, unknown> = {};
    const parameterTypes: Record<string, string> = {};
    for (const item of paramFlags(command)) {
        const eq = item.indexOf('=');
        if (eq <= 0) throw new UsageError(`--param ${item}: write name=value or name:type=value (types: ${DATA_EXPLORER_PARAMETER_TYPES.join(', ')}).`);
        const left = item.slice(0, eq);
        const colon = left.lastIndexOf(':');
        const name = colon < 0 ? left : left.slice(0, colon);
        const type = colon < 0 ? undefined : left.slice(colon + 1);
        if (!name) throw new UsageError(`--param ${item}: the name is empty.`);
        if (type !== undefined && !isParameterType(type)) throw new UsageError(`--param ${item}: the type "${type}" is none of ${DATA_EXPLORER_PARAMETER_TYPES.join(', ')} (invalid_parameter).`);
        if (Object.prototype.hasOwnProperty.call(parameters, name)) throw new UsageError(`--param ${name} is given twice.`);
        parameters[name] = parameterValue(name, type, item.slice(eq + 1));
        if (type) parameterTypes[name] = type;
    }
    return {
        ...(Object.keys(parameters).length ? { parameters } : {}),
        ...(Object.keys(parameterTypes).length ? { parameterTypes } : {}),
    };
}

// ── Writing the answers ─────────────────────────────────────────────

/** A cell as the table block takes it. */
function cellOf(value: unknown): string | number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'string') return safeCell(value);
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'object') return safeCell(JSON.stringify(wire(value)));
    return String(value);
}

/** Writes rows as a table: a column whose cells are all numbers is a number column, the rest text. */
function writeTable(out: ICliOutput, titles: string[], rows: unknown[][], types?: ('number' | 'text' | 'bool' | 'code' | 'tags' | 'datetime')[]): void {
    const cells = rows.map((row) => row.map(cellOf));
    const columns: CliOutputColumn[] = titles.map((title, i) => {
        const type = types?.[i] ?? (cells.length > 0 && cells.every((r) => r[i] === null || typeof r[i] === 'number') && cells.some((r) => typeof r[i] === 'number') ? 'number' : 'text');
        return { key: `c${i}`, title: safeCell(title), type };
    });
    out.table(cells, columns);
}

interface ResultSet {
    columns?: string[] | null;
    columnTypes?: (string | null)[];
    rows?: unknown[][] | Record<string, unknown>[];
    rowCount?: number;
    truncated?: boolean;
    affectedRows?: number;
    statement?: string;
    error?: string | null;
    executionTime?: number;
}

/** One result set: the statement (of a script), the rows as a table with their column types, the notes. */
function writeSet(out: ICliOutput, set: ResultSet, heading?: string): void {
    if (heading) out.info(safeCell(heading));
    if (set.error) out.error(safeText(scrubSecrets(set.error)));
    const rows = (set.rows ?? []) as unknown[];
    let names = set.columns ?? [];
    let matrix: unknown[][];
    if (rows.length > 0 && !Array.isArray(rows[0]) && typeof rows[0] === 'object' && rows[0] !== null) {
        // Document rows: the keys of the first rows are the columns
        const keys = new Set<string>(names);
        for (const row of rows.slice(0, 50)) for (const key of Object.keys(row as object)) keys.add(key);
        names = [...keys];
        matrix = rows.map((row) => names.map((key) => (row as Record<string, unknown>)[key]));
    } else {
        matrix = rows as unknown[][];
    }
    if (names.length > 0) {
        const titles = names.map((name, i) => (set.columnTypes?.[i] ? `${name} (${set.columnTypes[i]})` : name));
        writeTable(out, titles, matrix);
    }
    if (set.affectedRows !== undefined && set.affectedRows !== null) out.success(`${set.affectedRows} row${set.affectedRows === 1 ? '' : 's'} affected`);
    else if (names.length > 0) out.info(`${set.rowCount ?? matrix.length} row${(set.rowCount ?? matrix.length) === 1 ? '' : 's'}${set.executionTime !== undefined ? ` in ${set.executionTime} ms` : ''}`);
    if (set.truncated) out.warning('Truncated: more rows exist than are shown (the source caps the rows of a result; narrow the query or lower --max-rows).');
}

/** The result of a query: every result set one after another, the notices of the database, the query as it ran. */
function writeResult(out: ICliOutput, data: Record<string, any>): void {
    const sets: ResultSet[] = Array.isArray(data.results) && data.results.length > 0 ? data.results : [data];
    sets.forEach((set, i) => writeSet(out, set, sets.length > 1 ? `Result ${i + 1} of ${sets.length}${set.statement ? `: ${set.statement.trim()}` : ''}` : undefined));
    for (const message of (data.messages as string[] | undefined) ?? []) out.info(safeText(scrubSecrets(message)));
    if (data.executedQuery) out.info(`Ran as: ${safeCell(String(data.executedQuery))}`);
}

/** The refusal or failure of an operation: its code and message, scrubbed of credentials. */
function writeFailure(out: ICliOutput, answer: DataAnswer): void {
    out.error(safeText(`${answer.errorCode ? `${answer.errorCode}: ` : ''}${answer.error ?? 'The operation failed'}`));
}

/** The statements a request that changes data would run, the token and the command line that confirms them. */
function writeConfirmation(out: ICliOutput, answer: DataAnswer, command: CliProcessCommand): void {
    const confirmation = answer.confirmation!;
    out.warning('Not executed: this request changes data. Show it to the person; run it only if they agree, with the token below (single use, valid for 5 minutes, only for exactly this source, text and parameters).');
    writeTable(
        out,
        ['Statement', 'Kind', 'Object', 'Estimated rows'],
        confirmation.statements.map((s) => [s.statement.trim(), s.kind, s.object ?? null, s.estimatedRows ?? null]),
        ['code', 'text', 'text', 'number'],
    );
    out.keyValue({ Token: confirmation.token });
    const raw = (command.rawCommand ?? '').replace(/\s+--confirm(\s+\S+)?\s*$/, '').trim();
    if (raw) out.code(`${raw} --confirm ${confirmation.token}`, { title: 'Run it again with' });
}

/** What every sub-command is given. */
interface Env {
    facade: DataExplorerFacade;
    sources: () => DataExplorerSourceManager | undefined;
    command: CliProcessCommand;
    out: ICliOutput;
    call: DataCall;
    positionals: string[];
    json: boolean;
}

/**
 * Ends an operation: `--json` prints the REST answer, otherwise `render` writes the success; a failure is its code and
 * message (exit 1), a request that needs confirmation its statements and token (exit 2).
 */
function finish(env: Env, answer: DataAnswer, render: (data: Record<string, any>) => void): number {
    // A refused argument is a mistake in the command line (2), like a missing one
    const exit = answer.ok ? DATA_EXIT.ok : answer.confirmation || answer.errorCode === 'invalid_argument' ? DATA_EXIT.usage : DATA_EXIT.failed;
    if (env.json) {
        env.out.text(jsonText(answer.body ?? answer.data));
        return exit;
    }
    if (answer.ok) {
        render(answer.data);
        return DATA_EXIT.ok;
    }
    if (answer.confirmation) {
        writeConfirmation(env.out, answer, env.command);
        return DATA_EXIT.usage;
    }
    writeFailure(env.out, answer);
    return exit;
}

/** The first positionals as the named arguments; a missing one is a usage error. */
function need(env: Env, ...names: string[]): string[] {
    if (env.positionals.length < names.length) throw new UsageError(`Give ${names.map((n) => `<${n}>`).join(' ')}.`);
    return env.positionals.slice(0, names.length);
}

/** The text of a query: the words after the named arguments, joined as typed. */
function queryText(env: Env, skip: number, flagName = 'query'): string {
    const given = text(env.command, flagName);
    const words = env.positionals.slice(skip);
    if (given !== undefined && words.length > 0) throw new UsageError(`Give the text as arguments or with --${flagName}, not both.`);
    const result = given ?? words.join(' ');
    if (!result.trim()) throw new UsageError('Give the query text.');
    return result;
}

// ── The sub-commands ────────────────────────────────────────────────

const jsonParam = new CliCommandParameterDescriptor('json', 'Print exactly the JSON the REST route answers', false, 'boolean');
const paramParam = new CliCommandParameterDescriptor('param', 'A query parameter: name=value (text) or name:type=value (types: ' + DATA_EXPLORER_PARAMETER_TYPES.join(', ') + '); repeat for several. Exact numbers travel as text, with their type', false, 'string', undefined, undefined, undefined, ['id:integer=9007199254740993', 'price:decimal=12345678901234567890', 'name=Ada']);
const requestIdParam = new CliCommandParameterDescriptor('request-id', 'A name for this run, so `data cancel <id>` can stop it', false, 'string');
const confirmParam = new CliCommandParameterDescriptor('confirm', 'The token of the answer that listed what a statement would change (single use, 5 minutes); runs exactly that request', false, 'string');
const statementParam = new CliCommandParameterDescriptor('statement', 'For a script: the number of the statement to run (from 0), or all (default)', false, 'string');
const maxRowsParam = new CliCommandParameterDescriptor('max-rows', 'At most this many rows (can only lower the source cap)', false, 'number');
const queryParam = new CliCommandParameterDescriptor('query', 'The query text, instead of writing it after the source', false, 'string');
const pageParam = new CliCommandParameterDescriptor('page', 'Page number, from 1', false, 'number');
const sizeParam = new CliCommandParameterDescriptor('size', 'Rows or items per page', false, 'number');
const cursorParam = new CliCommandParameterDescriptor('cursor', 'Continue after this cursor (sources that page by cursor): the next cursor of the previous answer', false, 'string');

interface LeafSpec {
    command: string;
    aliases?: string[];
    description: string;
    documentation?: string;
    usage: string;
    parameters?: CliCommandParameterDescriptor[];
    examples: { command: string; description: string }[];
    /** R: reads only, D: deletes or cannot be undone, C: changes something (stated where the parent is R, so the sub-command does not inherit it); none: changes something */
    mark?: 'R' | 'D' | 'C';
    run: (env: Env) => Promise<number>;
}

/** One sub-command: the call is made as the calling user; a usage mistake is exit code 2, anything unexpected exit code 1. */
class DataLeaf extends CliCommandProcessor {
    command: string;
    description: string;
    acceptsValue = true;
    module = 'data';

    constructor(
        private readonly spec: LeafSpec,
        private readonly facade: () => DataExplorerFacade | undefined,
        readonly path: string,
        private readonly sources: () => DataExplorerSourceManager | undefined = () => undefined,
    ) {
        super();
        this.command = spec.command;
        this.description = spec.description;
        this.aliases = spec.aliases;
        if (spec.mark === 'R') this.readOnly = true;
        if (spec.mark === 'D') this.destructive = true;
        if (spec.mark === 'C') this.readOnly = false;
        this.documentation = `Usage: data ${path} ${spec.usage}\n\n${spec.documentation ?? spec.description}`;
        this.parameters = [...(spec.parameters ?? []), jsonParam];
        this.examples = spec.examples;
    }

    async handleOutputAsync(typed: CliProcessCommand, out: ICliOutput, signal?: AbortSignal): Promise<number> {
        const facade = this.facade();
        let command = typed;
        const json = bool(typed, 'json');
        const usage = (message: string): number => {
            if (json) out.text(jsonText({ error: message, errorCode: 'usage' }));
            else {
                out.error(safeText(message));
                out.info(`Usage: data ${this.path} ${this.spec.usage}`);
            }
            return DATA_EXIT.usage;
        };
        if (!facade) {
            out.error('The data explorer is not available on this server.');
            return DATA_EXIT.failed;
        }
        try {
            if (gaveYes(typed)) {
                throw new UsageError('--yes does not exist on the server: a statement that changes data runs only with --confirm <token> of the answer that listed it.');
            }
            // An option the sub-command does not declare is a mistake (`--max-row 5`), never ignored: the query would run with the default cap
            const { unknown, args } = checkOptions(typed, declaredNames(this.parameters ?? []));
            if (unknown.length > 0) throw new UsageError(unknownMessage(unknown));
            command = { ...typed, args };
            const env: Env = { facade, sources: this.sources, command, out, call: { caller: facade.currentCaller(), signal }, positionals: getPositionals(command), json };
            return await this.spec.run(env);
        } catch (err) {
            if (err instanceof UsageError) return usage(err.message);
            // Never a credential of a connection string in an error
            const message = safeText(scrubSecrets(err instanceof Error ? err.message : String(err)));
            if (json) out.text(jsonText({ error: message }));
            else out.error(message);
            return DATA_EXIT.failed;
        }
    }
}

// ── data sources add|set|rm ─────────────────────────────────────────

/** Runs a sources administration call: needs `data:admin`; a refusal of the manager is its message (and the fields it names), exit code 1. */
async function adminSources(env: Env, run: (manager: DataExplorerSourceManager) => Promise<unknown>, render: (data: any) => void): Promise<number> {
    const check = env.call.caller?.hasPermission;
    const manager = env.sources();
    // The rule of the routes: a signed-in caller needs the permission, an anonymous one the host's opt-in
    const allowed = check ? check(DATA_ADMIN_PERMISSION) : !manager || manager.allowsAnonymous(DATA_ADMIN_PERMISSION);
    if (!allowed) return failAdmin(env, `forbidden: missing permission ${DATA_ADMIN_PERMISSION}`, 'forbidden');
    if (!manager) return failAdmin(env, 'The data sources are not available on this server.', 'not_ready');
    try {
        const data = wire(await run(manager));
        if (env.json) env.out.text(jsonText(data));
        else render(data);
        return DATA_EXIT.ok;
    } catch (err) {
        if (!(err instanceof DataExplorerSourceError)) throw err;
        const fields = err.fields ? Object.entries(err.fields).map(([k, v]) => `${k}: ${v}`) : [];
        return failAdmin(env, [err.message, ...fields].join('\n'), err.code, err.fields);
    }
}

function failAdmin(env: Env, message: string, code: string, fields?: Record<string, string>): number {
    if (env.json) env.out.text(jsonText({ error: message, code, ...(fields ? { fields } : {}) }));
    else env.out.error(safeText(scrubSecrets(message)));
    return DATA_EXIT.failed;
}

const sourceStateRow = (s: Record<string, any>): unknown[] => [s.name, s.type ?? null, s.origin ?? null, s.state ?? null, s.connection || null, s.readOnly !== false, s.maxRows ?? null, s.message ?? null];

/** The options a source is made or changed with, as the input the admin API takes. */
function sourceInputOf(env: Env): DataExplorerSourceInput {
    const input: DataExplorerSourceInput = {};
    const connection = text(env.command, 'connection');
    if (connection !== undefined) input.connection = connection;
    const type = text(env.command, 'type');
    if (type !== undefined) input.type = type;
    const description = text(env.command, 'description');
    if (description !== undefined) input.description = description;
    if (bool(env.command, 'read-write', 'readWrite')) input.readOnly = false;
    if (bool(env.command, 'read-only', 'readOnly')) input.readOnly = true;
    if (bool(env.command, 'read-write', 'readWrite') && bool(env.command, 'read-only', 'readOnly')) throw new UsageError('Give --read-write or --read-only, not both.');
    const maxRows = whole(env.command, 'max-rows', 'maxRows');
    if (maxRows !== undefined) input.maxRows = maxRows;
    const timeout = whole(env.command, 'timeout', 'timeoutMs');
    if (timeout !== undefined) input.timeoutMs = timeout;
    return input;
}

const sourceOptions = [
    new CliCommandParameterDescriptor('connection', 'The connection the source reads (a name from `connections list`)', false, 'string'),
    new CliCommandParameterDescriptor('type', 'The source type (`data sources types`); optional when the connection fits one', false, 'string'),
    new CliCommandParameterDescriptor('description', 'Shown next to the name', false, 'string'),
    new CliCommandParameterDescriptor('read-write', 'Queries may change data (the default is read-only)', false, 'boolean'),
    new CliCommandParameterDescriptor('read-only', 'Queries may only read', false, 'boolean'),
    new CliCommandParameterDescriptor('max-rows', 'At most this many rows per query', false, 'number'),
    new CliCommandParameterDescriptor('timeout', 'Query timeout in milliseconds', false, 'number'),
];

function sourcesAdminLeaves(make: (spec: LeafSpec, prefix?: string) => DataLeaf): DataLeaf[] {
    const list = make(
        {
            command: 'list',
            mark: 'R',
            description: 'List every data source with its type, origin and state (needs data:admin)',
            usage: '[--q <text>] [--page <n>] [--size <n>] [--json]',
            parameters: [new CliCommandParameterDescriptor('q', 'Only sources whose name, description, type or connection contains this text', false, 'string'), pageParam, sizeParam],
            examples: [{ command: 'data sources list', description: 'Every source, with the broken ones marked error' }],
            run: (env) =>
                adminSources(
                    env,
                    async (m) => m.list({ ...(whole(env.command, 'page') ? { page: whole(env.command, 'page') } : {}), ...(whole(env.command, 'size') ? { size: whole(env.command, 'size') } : {}), ...(text(env.command, 'q') ? { q: text(env.command, 'q') } : {}) }),
                    (data) => {
                        const items = (data.items ?? []) as Record<string, any>[];
                        if (items.length === 0) return env.out.info('No data sources.');
                        writeTable(env.out, ['Name', 'Type', 'Origin', 'State', 'Connection', 'Read-only', 'Row cap', 'Message'], items.map(sourceStateRow), ['text', 'text', 'text', 'text', 'text', 'bool', 'number', 'text']);
                    },
                ),
        },
        'sources ',
    );
    const types = make(
        {
            command: 'types',
            mark: 'R',
            description: 'The source types this server can open (needs data:admin)',
            usage: '[--json]',
            examples: [{ command: 'data sources types', description: 'The types and the connection types they read' }],
            run: (env) =>
                adminSources(
                    env,
                    async (m) => m.typeInfos(),
                    (data) => {
                        const rows = data as Record<string, any>[];
                        if (rows.length === 0) return env.out.info('No source types: install a data explorer provider plugin.');
                        writeTable(env.out, ['Type', 'Title', 'Connection types', 'Language'], rows.map((t) => [t.type, t.title, t.connectionTypes ?? [], t.dialect ? `${t.language} (${t.dialect})` : t.language]), ['text', 'text', 'tags', 'text']);
                    },
                ),
        },
        'sources ',
    );
    const add = make(
        {
            command: 'add',
            mark: 'C',
            description: 'Create a stored data source on a connection (needs data:admin)',
            usage: '<name> --connection <name> [--type <type>] [--description <text>] [--read-write] [--max-rows <n>] [--timeout <ms>] [--json]',
            documentation: 'A source holds no credential: it names a connection (`connections add`). It is read-only unless you give --read-write.',
            parameters: sourceOptions,
            examples: [{ command: 'data sources add main --connection app --max-rows 500', description: 'A read-only source on the connection app' }],
            run: (env) => {
                const [name] = need(env, 'name');
                const input = sourceInputOf(env);
                if (!input.connection) throw new UsageError('Give --connection <name>.');
                return adminSources(env, (m) => m.create({ ...input, name }), (data) => env.out.success(`Created data source ${safeCell(String(data.name))} (${safeCell(String(data.state))}).${data.message ? ' ' + safeCell(String(data.message)) : ''}`));
            },
        },
        'sources ',
    );
    const set = make(
        {
            command: 'set',
            mark: 'C',
            description: 'Change a stored data source: only the options you give change (needs data:admin)',
            usage: '<name> [--connection <name>] [--type <type>] [--description <text>] [--read-write | --read-only] [--max-rows <n>] [--timeout <ms>] [--json]',
            parameters: sourceOptions,
            examples: [{ command: 'data sources set main --read-write', description: 'Lets queries change data' }],
            run: (env) => {
                const [name] = need(env, 'name');
                const input = sourceInputOf(env);
                if (Object.keys(input).length === 0) throw new UsageError('Give at least one option to change.');
                return adminSources(
                    env,
                    async (m) => {
                        const current = m.get(name);
                        if (!current) throw new DataExplorerSourceError('not_found', `no data source named ${name}`);
                        const { state, message, origin, createdAt, updatedAt, version, ...rest } = current as Record<string, any>;
                        void state, message, origin, createdAt, updatedAt;
                        return m.update(name, { ...(rest as DataExplorerSourceInput), ...input, name }, version as number);
                    },
                    (data) => env.out.success(`Updated data source ${safeCell(String(data.name))} (version ${data.version}).`),
                );
            },
        },
        'sources ',
    );
    const rm = make(
        {
            command: 'rm',
            mark: 'D',
            aliases: ['remove', 'delete'],
            description: 'Delete a stored data source (needs data:admin)',
            usage: '<name> [--json]',
            examples: [{ command: 'data sources rm main', description: 'Removes the source (its connection stays)' }],
            run: (env) => {
                const [name] = need(env, 'name');
                return adminSources(
                    env,
                    async (m) => {
                        if (!(await m.delete(name))) throw new DataExplorerSourceError('not_found', `no data source named ${name}`);
                        return { deleted: true };
                    },
                    () => env.out.success(`Deleted data source ${safeCell(name)}.`),
                );
            },
        },
        'sources ',
    );
    return [list, types, add, set, rm];
}

/** The arguments `data query`, `data saved run` and the like share for a run. */
function runArguments(env: Env): Record<string, unknown> {
    const { command } = env;
    const statement = text(command, 'statement');
    const maxRows = whole(command, 'max-rows', 'maxRows');
    const requestId = text(command, 'request-id', 'requestId');
    const confirm = text(command, 'confirm');
    return {
        ...parseParameters(command),
        ...(statement !== undefined ? { statement: statement === 'all' ? 'all' : /^\d+$/.test(statement) ? Number(statement) : (() => { throw new UsageError('--statement must be all or the number of a statement, from 0.'); })() } : {}),
        ...(maxRows !== undefined ? { maxRows } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        ...(confirm !== undefined ? { confirmationToken: confirm } : {}),
    };
}

function leaves(facade: () => DataExplorerFacade | undefined, sourceManager: () => DataExplorerSourceManager | undefined = () => undefined): ICliCommandProcessor[] {
    const make = (spec: LeafSpec, prefix = ''): DataLeaf => new DataLeaf(spec, facade, `${prefix}${spec.command}`, sourceManager);

    const sources = make({
        command: 'sources',
        mark: 'R',
        description: 'List the data sources you may use',
        usage: '[--json]',
        examples: [{ command: 'data sources', description: 'The sources, their language, kind, capabilities and row cap' }, { command: 'data sources --json', description: 'The same as the GET /sources JSON' }],
        run: async (env) =>
            finish(env, await env.facade.sources(env.call), (data) => {
                const list = (data.sources ?? []) as Record<string, any>[];
                if (list.length === 0) return env.out.info('No data sources.');
                writeTable(
                    env.out,
                    ['Name', 'Language', 'Kind', 'Read-only', 'Row cap', 'Capabilities', 'Description'],
                    list.map((s) => [s.name, s.dialect ? `${s.language} (${s.dialect})` : s.language, s.kind ?? null, s.readOnly !== false, s.maxRows ?? null, Object.entries(s.capabilities ?? {}).filter(([, v]) => v).map(([k]) => k), s.description ?? null]),
                    ['text', 'text', 'text', 'bool', 'number', 'tags', 'text'],
                );
            }),
    });

    sources.processors = sourcesAdminLeaves(make);

    const schema = make({
        command: 'schema',
        mark: 'R',
        description: 'The tables (or collections) of a source and their columns',
        usage: '<source> [--json]',
        examples: [{ command: 'data schema main', description: 'Every allowed table of the source main with its columns' }],
        run: async (env) => {
            const [source] = need(env, 'source');
            return finish(env, await env.facade.schema({ source }, env.call), (data) => {
                const tables = (data.tables ?? []) as { name: string; type: string; namespace?: string; columns: { name: string; type: string; nullable: boolean; primaryKey: boolean }[] }[];
                writeTable(
                    env.out,
                    ['Name', 'Type', 'Columns'],
                    tables.map((t) => [t.namespace ? `${t.namespace}.${t.name}` : t.name, t.type, t.columns.map((c) => `${c.name} ${c.type}${c.primaryKey ? ' PK' : ''}${c.nullable ? '' : ' NOT NULL'}`)]),
                    ['text', 'text', 'tags'],
                );
            });
        },
    });

    const objects = make({
        command: 'objects',
        mark: 'R',
        description: 'List the objects of a source: tables, views, collections, keys or indices',
        usage: '<source> [--search <text>] [--namespace <name>] [--kind <type>] [--page <n>] [--size <n>] [--cursor <c>] [--json]',
        documentation: 'List the objects of a source, filtered by its allowed objects. --search matches the name, --namespace narrows to a schema or database. --kind keeps only objects of that type (table, view, collection, key, index) among the page that came back.',
        parameters: [
            new CliCommandParameterDescriptor('search', 'Only objects whose name contains this text', false, 'string', ['q']),
            new CliCommandParameterDescriptor('namespace', 'Only objects of this schema or database', false, 'string'),
            new CliCommandParameterDescriptor('kind', 'Only objects of this type (table, view, collection, key, index); applied to the page', false, 'string'),
            pageParam,
            sizeParam,
            cursorParam,
        ],
        examples: [{ command: 'data objects main --search user --size 20', description: 'The first 20 objects whose name contains "user"' }],
        run: async (env) => {
            const [source] = need(env, 'source');
            const kind = text(env.command, 'kind');
            return finish(
                env,
                await env.facade.objects(
                    { source, namespace: text(env.command, 'namespace'), q: text(env.command, 'search', 'q'), page: whole(env.command, 'page'), size: whole(env.command, 'size'), cursor: text(env.command, 'cursor') },
                    env.call,
                ),
                (data) => {
                    const items = ((data.items ?? []) as Record<string, any>[]).filter((o) => !kind || String(o.type).toLowerCase() === kind.toLowerCase());
                    writeTable(
                        env.out,
                        ['Name', 'Namespace', 'Type', 'Rows'],
                        items.map((o) => [o.label ?? o.name, o.namespace ?? null, o.subtype ? `${o.type} (${o.subtype})` : o.type, o.rows ?? null]),
                        ['text', 'text', 'text', 'number'],
                    );
                    env.out.info(`${items.length} object${items.length === 1 ? '' : 's'}${data.total !== undefined ? ` of ${data.total}` : ''}${data.nextCursor ? ` | next: --cursor ${safeCell(String(data.nextCursor))}` : ''}`);
                },
            );
        },
    });

    const describe = make({
        command: 'describe',
        mark: 'R',
        description: 'Describe one object: fields, indexes, references, properties and a sample',
        usage: '<source> <object> [--json]',
        examples: [{ command: 'data describe main users', description: 'The fields, indexes and foreign keys of users' }],
        run: async (env) => {
            const [source, object] = need(env, 'source', 'object');
            return finish(env, await env.facade.describe({ source, object }, env.call), (data) => {
                const o = (data.object ?? {}) as Record<string, any>;
                env.out.keyValue({ Object: safeCell(String(o.label ?? o.name ?? object)), Type: safeCell(String(o.type ?? '')), ...(o.namespace ? { Namespace: safeCell(String(o.namespace)) } : {}) });
                const fields = (data.fields ?? []) as Record<string, any>[];
                writeTable(
                    env.out,
                    ['Field', 'Type', 'Key', 'Nullable', 'Default', 'References', 'Masked'],
                    fields.map((f) => [f.name, f.type, f.key ?? null, f.nullable ?? null, f.default ?? null, f.references ? `${f.references.object}.${f.references.field}` : null, f.masked === true]),
                    ['text', 'text', 'text', 'bool', 'text', 'text', 'bool'],
                );
                const indexes = (data.indexes ?? []) as Record<string, any>[];
                if (indexes.length) {
                    env.out.heading('Indexes', { level: 2 });
                    writeTable(env.out, ['Name', 'Fields', 'Unique', 'Primary'], indexes.map((i) => [i.name, i.fields, i.unique === true, i.primary === true]), ['text', 'tags', 'bool', 'bool']);
                }
                const references = (data.references ?? []) as Record<string, any>[];
                if (references.length) {
                    env.out.heading('References', { level: 2 });
                    writeTable(env.out, ['Name', 'Fields', 'Object', 'Its fields'], references.map((r) => [r.name ?? null, r.fields, r.object, r.referencedFields]), ['text', 'tags', 'text', 'tags']);
                }
                const properties = (data.properties ?? []) as { name: string; value: string }[];
                if (properties.length) env.out.keyValue(Object.fromEntries(properties.map((p) => [safeCell(p.name), safeCell(String(p.value))])));
                if (data.sample) {
                    env.out.heading('Sample', { level: 2 });
                    writeSet(env.out, data.sample);
                }
            });
        },
    });

    const count = make({
        command: 'count',
        mark: 'R',
        description: 'Count the rows of an object (exact, or an estimate: the answer says which)',
        usage: '<source> <object> [--json]',
        examples: [{ command: 'data count main users', description: 'How many rows users has' }],
        run: async (env) => {
            const [source, object] = need(env, 'source', 'object');
            return finish(env, await env.facade.count({ source, object }, env.call), (data) =>
                env.out.keyValue({ Object: safeCell(String(data.object)), Count: { value: data.count, type: 'number' }, Estimated: { value: data.estimated === true, type: 'bool' } }),
            );
        },
    });

    const browse = make({
        command: 'browse',
        mark: 'R',
        description: 'Read a page of rows of an object, without writing a query',
        usage: '<source> <object> [--fields a,b] [--sort <field> [--desc]] [--page <n>] [--size <n>] [--cursor <c>] [--request-id <id>] [--json]',
        documentation: 'Read a page of an object. --sort names a field data describe lists (--desc sorts descending). --fields shows only those columns (not with --json, which prints the whole answer).',
        parameters: [
            new CliCommandParameterDescriptor('fields', 'Show only these columns (comma separated)', false, 'string'),
            new CliCommandParameterDescriptor('sort', 'Sort by this field', false, 'string'),
            new CliCommandParameterDescriptor('desc', 'Sort descending', false, 'boolean'),
            pageParam,
            sizeParam,
            cursorParam,
            requestIdParam,
        ],
        examples: [{ command: 'data browse main users --sort created --desc --size 20', description: 'The 20 newest users' }, { command: 'data browse main users --fields id,email --page 2', description: 'Two columns of the second page' }],
        run: async (env) => {
            const [source, object] = need(env, 'source', 'object');
            const fields = text(env.command, 'fields');
            if (fields !== undefined && env.json) throw new UsageError('--fields cannot be used with --json (the JSON is the whole answer).');
            const sort = text(env.command, 'sort');
            return finish(
                env,
                await env.facade.browse(
                    { source, object, page: whole(env.command, 'page'), size: whole(env.command, 'size'), cursor: text(env.command, 'cursor'), requestId: text(env.command, 'request-id', 'requestId'), ...(sort ? { sort: { field: sort, ...(bool(env.command, 'desc') ? { descending: true } : {}) } } : {}) },
                    env.call,
                ),
                (data) => {
                    let set: ResultSet = data;
                    if (fields) {
                        const wanted = fields.split(',').map((f) => f.trim()).filter(Boolean);
                        const names = data.columns as string[] | null;
                        if (names) {
                            const missing = wanted.filter((f) => !names.includes(f));
                            if (missing.length) throw new UsageError(`--fields: no such column: ${missing.join(', ')} (the columns are ${names.join(', ')}).`);
                            const at = wanted.map((f) => names.indexOf(f));
                            set = { ...data, columns: wanted, columnTypes: data.columnTypes ? at.map((i: number) => data.columnTypes[i]) : undefined, rows: (data.rows as unknown[][]).map((row) => at.map((i) => row[i])) };
                        }
                    }
                    writeSet(env.out, set);
                    const bits = [data.page !== undefined ? `page ${data.page}` : '', `size ${data.size}`, data.total !== undefined ? `${data.total} in total` : '', data.nextCursor ? `next: --cursor ${safeCell(String(data.nextCursor))}` : ''].filter(Boolean);
                    env.out.info(bits.join(' | '));
                },
            );
        },
    });

    const query = make({
        command: 'query',
        mark: 'D',
        description: 'Run a query or a script against a source',
        usage: '<source> <text...> [--param name[:type]=value ...] [--max-rows <n>] [--statement <n|all>] [--request-id <id>] [--confirm <token>] [--json]',
        documentation:
            'Run a query or a script. The source\'s read-only rule, allowed objects, masked columns, row cap and rate limit apply. A statement that changes data is NOT run on the first call: the answer lists what it would change and a token, and the exit code is 2. Run the same command again with --confirm <token> (the identical source, text and parameters) to run it; the token is single use and valid for 5 minutes. There is no --yes. Write the text in quotes when it holds characters the terminal reads (quotes, ;, --).',
        parameters: [queryParam, paramParam, maxRowsParam, statementParam, requestIdParam, confirmParam],
        examples: [
            { command: 'data query main "select id, name from users where id = @id" --param id:integer=42', description: 'A query with a typed parameter' },
            { command: 'data query main "delete from sessions where expired = 1"', description: 'A write: answers the statements and a token (exit code 2)' },
            { command: 'data query main "delete from sessions where expired = 1" --confirm <token>', description: 'Runs it, with the token of the first answer' },
        ],
        run: async (env) => {
            const [source] = need(env, 'source');
            return finish(env, await env.facade.execute({ source, query: queryText(env, 1), ...runArguments(env) }, env.call), (data) => writeResult(env.out, data));
        },
    });

    const explain = make({
        command: 'explain',
        mark: 'R',
        description: 'Show the execution plan of a query without running it',
        usage: '<source> <text...> [--param name[:type]=value ...] [--request-id <id>] [--json]',
        parameters: [queryParam, paramParam, requestIdParam],
        examples: [{ command: 'data explain main "select * from users where email = @e" --param e=a@x.io', description: 'The plan of one query' }],
        run: async (env) => {
            const [source] = need(env, 'source');
            const args = { source, query: queryText(env, 1), ...parseParameters(env.command), requestId: text(env.command, 'request-id', 'requestId') };
            return finish(env, await env.facade.explain(args, env.call), (data) => {
                if (data.format === 'tree' && data.plan) {
                    const node = (n: Record<string, any>): CliOutputTreeNode => ({
                        label: safeCell(`${n.label}${n.detail ? ` ${n.detail}` : ''}${n.cost !== undefined ? ` (cost ${n.cost})` : ''}${n.rows !== undefined ? ` (rows ${n.rows})` : ''}`),
                        children: ((n.children ?? []) as Record<string, any>[]).map(node),
                    });
                    env.out.tree([node(data.plan)]);
                } else if (data.text) {
                    env.out.code(safeText(String(data.text)), { title: 'Plan' });
                } else {
                    env.out.json(wire(data.raw));
                }
            });
        },
    });

    const cancel = make({
        command: 'cancel',
        description: 'Stop a running request of yours by its request id',
        usage: '<requestId> [--json]',
        examples: [{ command: 'data cancel report-1', description: 'Stops the query started with --request-id report-1' }],
        run: async (env) => {
            const [requestId] = need(env, 'requestId');
            return finish(env, await env.facade.cancel({ requestId }, env.call), (data) => env.out.success(`Cancelled request ${safeCell(String(data.requestId))}.`));
        },
    });

    const exporter = make({
        command: 'export',
        mark: 'R',
        description: 'Export the rows of a query or an object as csv, json or ndjson text',
        usage: '<source> (<text...> | --object <name>) [--format csv|json|ndjson] [--max-rows <n>] [--param name[:type]=value ...] [--request-id <id>] [--json]',
        documentation:
            'Writes the content as the command\'s output, at most --max-rows rows (default 1000, at most 10000; the source\'s own export limit and export permission apply) and says when it was cut. Large exports belong to the HTTP export route (POST /api/qd/data-explorer/export), which streams a file. With --json the answer is { source, format, rows, truncated, maxRows, content }.',
        parameters: [
            new CliCommandParameterDescriptor('object', 'Export all rows of this object instead of a query', false, 'string'),
            new CliCommandParameterDescriptor('format', 'csv (default), json or ndjson', false, 'string', undefined, 'csv', ['csv', 'json', 'ndjson']),
            new CliCommandParameterDescriptor('max-rows', 'Most rows to return, 1 to 10000 (default 1000)', false, 'number'),
            queryParam,
            paramParam,
            requestIdParam,
        ],
        examples: [
            { command: 'data export main "select id, email from users" --format csv --max-rows 100', description: 'The first 100 rows as CSV text' },
            { command: 'data export main --object users --format ndjson', description: 'A whole object (up to 1000 rows) as NDJSON' },
        ],
        run: async (env) => {
            const [source] = need(env, 'source');
            const object = text(env.command, 'object');
            const args = {
                source,
                ...(object !== undefined ? { object } : { query: queryText(env, 1) }),
                format: text(env.command, 'format') ?? 'csv',
                maxRows: whole(env.command, 'max-rows', 'maxRows'),
                ...parseParameters(env.command),
                requestId: text(env.command, 'request-id', 'requestId'),
            };
            if (object !== undefined && env.positionals.length > 1) throw new UsageError('Give a query or --object, not both.');
            return finish(env, await env.facade.exportText(args, env.call), (data) => {
                env.out.code(safeText(String(data.content)), { language: String(data.format), title: `${data.rows} row${data.rows === 1 ? '' : 's'} as ${data.format}` });
                if (data.truncated) env.out.warning(`Cut: more rows exist than the ${data.maxRows} asked for (or than the source's export limit). Raise --max-rows (at most 10000) or use the HTTP export route.`);
            });
        },
    });

    const relations = make({
        command: 'relations',
        mark: 'R',
        description: 'The objects of a relational source with their fields and the foreign keys among them',
        usage: '<source> [--namespace <name>] [--search <text>] [--limit <n>] [--json]',
        parameters: [new CliCommandParameterDescriptor('namespace', 'Only objects of this schema', false, 'string'), new CliCommandParameterDescriptor('search', 'Only objects whose name contains this text', false, 'string', ['q']), new CliCommandParameterDescriptor('limit', 'Most objects to list, 1 to 500 (default 200)', false, 'number')],
        examples: [{ command: 'data relations main --namespace public', description: 'The tables of the schema public and how they reference each other' }],
        run: async (env) => {
            const [source] = need(env, 'source');
            return finish(
                env,
                await env.facade.relations({ source, namespace: text(env.command, 'namespace'), q: text(env.command, 'search', 'q'), limit: whole(env.command, 'limit') }, env.call),
                (data) => {
                    const objects = (data.objects ?? []) as Record<string, any>[];
                    writeTable(
                        env.out,
                        ['Object', 'Type', 'Fields'],
                        objects.map((o) => [o.namespace ? `${o.namespace}.${o.name}` : o.name, o.type, [...((o.fields ?? []) as Record<string, any>[]).map((f) => `${f.name} ${f.type}${f.key ? ` ${f.key}` : ''}`), ...(o.moreFields ? [`+${o.moreFields} more`] : [])]]),
                        ['text', 'text', 'tags'],
                    );
                    const relationsList = (data.relations ?? []) as Record<string, any>[];
                    if (relationsList.length) {
                        env.out.heading('Relations', { level: 2 });
                        writeTable(
                            env.out,
                            ['From', 'To', 'On delete', 'On update'],
                            relationsList.map((r) => [`${r.from.object} (${r.from.fields.join(', ')})`, `${r.to.object} (${r.to.fields.join(', ')})`, r.onDelete ?? null, r.onUpdate ?? null]),
                        );
                    }
                    env.out.info(`${objects.length} of ${data.total} object${data.total === 1 ? '' : 's'}${data.truncated ? ' (cut: raise --limit or narrow with --search)' : ''}, ${relationsList.length} relation${relationsList.length === 1 ? '' : 's'}`);
                },
            );
        },
    });

    const access = make({
        command: 'access',
        mark: 'R',
        description: 'Who a source connects as and what that database account may do',
        usage: '<source> [--search <text>] [--page <n>] [--size <n>] [--refresh] [--json]',
        documentation: 'A summary (read, write, ddl, admin) and the privileges per object. The grants and roles are included only for a caller with the data:manage permission. The answer is cached for 60 seconds; --refresh reads the account again.',
        parameters: [new CliCommandParameterDescriptor('search', 'Only objects whose name contains this text', false, 'string', ['q']), pageParam, sizeParam, new CliCommandParameterDescriptor('refresh', 'Read the account again instead of the cached answer', false, 'boolean')],
        examples: [{ command: 'data access main', description: 'The account the source main connects as and what it may do' }],
        run: async (env) => {
            const [source] = need(env, 'source');
            return finish(
                env,
                await env.facade.access({ source, q: text(env.command, 'search', 'q'), page: whole(env.command, 'page'), size: whole(env.command, 'size'), refresh: bool(env.command, 'refresh') }, env.call),
                (data) => {
                    const account = (data.account ?? {}) as Record<string, any>;
                    const server = (data.server ?? {}) as Record<string, any>;
                    const summary = (data.summary ?? {}) as Record<string, any>;
                    env.out.keyValue({
                        Account: safeCell(String(account.name ?? '')),
                        ...(account.host ? { Host: safeCell(String(account.host)) } : {}),
                        ...(account.database ? { Database: safeCell(String(account.database)) } : {}),
                        ...(account.superuser !== undefined ? { Superuser: { value: account.superuser === true, type: 'bool' as const } } : {}),
                        Server: safeCell(`${server.product ?? ''} ${server.version ?? ''}`.trim()),
                        Read: String(summary.read ?? ''),
                        Write: String(summary.write ?? ''),
                        DDL: String(summary.ddl ?? ''),
                        Admin: String(summary.admin ?? ''),
                    });
                    // Present only for a caller with data:manage
                    if (Array.isArray(data.roles)) env.out.keyValue({ Roles: (data.roles as string[]).map(safeCell).join(', ') });
                    const objects = (data.objects?.items ?? []) as Record<string, any>[];
                    writeTable(env.out, ['Object', 'Privileges'], objects.map((o) => [o.namespace ? `${o.namespace}.${o.object}` : o.object, o.privileges]), ['text', 'tags']);
                    if (Array.isArray(data.grants) && data.grants.length) env.out.code(safeText((data.grants as string[]).join('\n')), { title: 'Grants' });
                    for (const note of (data.notes ?? []) as string[]) env.out.info(safeText(scrubSecrets(note)));
                },
            );
        },
    });

    // ── Saved queries ───────────────────────────────────────────────

    const savedWrite = (q: Record<string, any>, out: ICliOutput): void => {
        out.keyValue({
            Id: safeCell(String(q.id)),
            Name: safeCell(String(q.name)),
            Source: safeCell(String(q.source ?? `any (${q.language})`)),
            Shared: { value: q.shared === true, type: 'bool' },
            Owner: safeCell(String(q.ownerName ?? '')),
            Version: { value: q.version, type: 'number' },
            ...(q.description ? { Description: safeCell(String(q.description)) } : {}),
            Updated: { value: q.updatedAt, type: 'datetime' },
        });
        out.code(safeText(String(q.query)), { language: String(q.language ?? 'sql'), title: 'Query' });
        if (q.parameters && Object.keys(q.parameters).length) out.json(wire(q.parameters));
    };

    const savedFlags = [
        new CliCommandParameterDescriptor('source', 'The source the query runs on', false, 'string'),
        new CliCommandParameterDescriptor('language', 'The language (sql, json, redis, elasticsearch), for a query not tied to a source', false, 'string'),
        new CliCommandParameterDescriptor('description', 'What the query is for', false, 'string'),
        new CliCommandParameterDescriptor('shared', 'Share with everyone who may use the source (needs data:manage)', false, 'boolean'),
        paramParam,
    ];

    const savedList = make(
        {
            command: 'list',
            mark: 'R',
            description: 'List the saved queries you may see',
            usage: '[--scope mine|shared|all] [--source <name>] [--search <text>] [--page <n>] [--size <n>] [--json]',
            parameters: [new CliCommandParameterDescriptor('scope', 'mine, shared or all (default)', false, 'string', undefined, 'all', ['mine', 'shared', 'all']), new CliCommandParameterDescriptor('source', 'Only queries of this source', false, 'string'), new CliCommandParameterDescriptor('search', 'Only queries whose name or text contains this', false, 'string', ['q']), pageParam, sizeParam],
            examples: [{ command: 'data saved list --scope mine', description: 'Your own saved queries' }],
            run: async (env) =>
                finish(
                    env,
                    await env.facade.savedList({ scope: text(env.command, 'scope'), source: text(env.command, 'source'), q: text(env.command, 'search', 'q'), page: whole(env.command, 'page'), size: whole(env.command, 'size') }, env.call),
                    (data) => {
                        const items = (data.items ?? []) as Record<string, any>[];
                        writeTable(env.out, ['Id', 'Name', 'Source', 'Shared', 'Owner', 'Updated', 'Version'], items.map((q) => [q.id, q.name, q.source ?? `any (${q.language})`, q.shared === true, q.ownerName, q.updatedAt, q.version]), ['code', 'text', 'text', 'bool', 'text', 'datetime', 'number']);
                        env.out.info(`${items.length} of ${data.total} saved quer${data.total === 1 ? 'y' : 'ies'}`);
                    },
                ),
        },
        'saved ',
    );
    const savedShow = make(
        {
            command: 'show',
            mark: 'R',
            aliases: ['get'],
            description: 'Show one saved query: its text, source, default parameters, owner and version',
            usage: '<id> [--json]',
            examples: [{ command: 'data saved show 3f2a', description: 'One saved query' }],
            run: async (env) => {
                const [id] = need(env, 'id');
                return finish(env, await env.facade.savedGet({ id }, env.call), (data) => savedWrite(data, env.out));
            },
        },
        'saved ',
    );
    const savedCreate = make(
        {
            command: 'create',
            description: 'Save a query under a name (private to you unless --shared, which needs data:manage)',
            usage: '<name> <text...> [--source <name>] [--language <l>] [--description <t>] [--shared] [--param name=value ...] [--json]',
            documentation: 'Saves a query. --param values become the default parameters of the saved query (text, or name:json=... / name:boolean=...). Give --source, or --language for a query any source of that language may run.',
            parameters: [...savedFlags, queryParam],
            examples: [{ command: 'data saved create "Active users" "select * from users where active = 1" --source main', description: 'A private saved query' }],
            run: async (env) => {
                const [name] = need(env, 'name');
                const { parameters } = parseParameters(env.command);
                const source = text(env.command, 'source');
                return finish(
                    env,
                    await env.facade.savedCreate(
                        { name, query: queryText(env, 1), source: source ?? null, ...(text(env.command, 'language') ? { language: text(env.command, 'language') } : {}), ...(text(env.command, 'description') !== undefined ? { description: text(env.command, 'description') } : {}), ...(parameters ? { parameters } : {}), ...(flag(env.command, 'shared') !== undefined ? { shared: bool(env.command, 'shared') } : {}) },
                        env.call,
                    ),
                    (data) => {
                        env.out.success('Saved.');
                        savedWrite(data, env.out);
                    },
                );
            },
        },
        'saved ',
    );
    const savedUpdate = make(
        {
            command: 'update',
            mark: 'D',
            description: 'Change a saved query (the fields you give replace the saved ones; a shared query needs data:manage)',
            usage: '<id> [--name <n>] [--query <text>] [--source <name>] [--clear-source] [--language <l>] [--description <t>] [--shared|--shared false] [--param name=value ...] [--expected-version <n>] [--json]',
            documentation: 'Reads the saved query, replaces the fields you give and saves it with the version you read (--expected-version, default the one just read; --version is accepted as an alias, but clients keep a global --version flag, so prefer --expected-version). When someone changed it meanwhile the answer is a version_conflict error that holds the current query.',
            parameters: [new CliCommandParameterDescriptor('name', 'The new name', false, 'string'), new CliCommandParameterDescriptor('query', 'The new query text', false, 'string'), new CliCommandParameterDescriptor('clear-source', 'Make the query not tied to a source (then it needs a language)', false, 'boolean'), new CliCommandParameterDescriptor('expected-version', 'The version you read (default: the current one); a different current version fails with version_conflict', false, 'number', ['version']), ...savedFlags],
            examples: [{ command: 'data saved update 3f2a --query "select 1" --expected-version 4', description: 'Changes the text; fails with version_conflict when the query is at another version' }],
            run: async (env) => {
                const [id] = need(env, 'id');
                const current = await env.facade.savedGet({ id }, env.call);
                if (!current.ok) return finish(env, current, () => undefined);
                const q = current.data;
                const { parameters } = parseParameters(env.command);
                const source = text(env.command, 'source');
                const body = {
                    id,
                    version: whole(env.command, 'expected-version', 'expectedVersion', 'version') ?? q.version,
                    name: text(env.command, 'name') ?? q.name,
                    description: text(env.command, 'description') ?? q.description,
                    source: bool(env.command, 'clear-source') ? null : (source ?? q.source),
                    language: text(env.command, 'language') ?? q.language,
                    query: text(env.command, 'query') ?? q.query,
                    parameters: parameters ?? q.parameters,
                    shared: flag(env.command, 'shared') !== undefined ? bool(env.command, 'shared') : q.shared,
                };
                return finish(env, await env.facade.savedUpdate(body, env.call), (data) => {
                    env.out.success('Updated.');
                    savedWrite(data, env.out);
                });
            },
        },
        'saved ',
    );
    const savedDelete = make(
        {
            command: 'delete',
            mark: 'D',
            description: 'Delete a saved query for good (a shared query needs data:manage)',
            usage: '<id> [--json]',
            examples: [{ command: 'data saved delete 3f2a', description: 'Deletes the saved query' }],
            run: async (env) => {
                const [id] = need(env, 'id');
                return finish(env, await env.facade.savedDelete({ id }, env.call), (data) => env.out.success(`Deleted saved query ${safeCell(String(data.id))}.`));
            },
        },
        'saved ',
    );
    const savedRun = make(
        {
            command: 'run',
            mark: 'D',
            description: 'Run a saved query by its id or --name, with values for its parameters',
            usage: '(<id> | --name <name>) [--source <name>] [--param name[:type]=value ...] [--max-rows <n>] [--statement <n|all>] [--request-id <id>] [--confirm <token>] [--json]',
            documentation: 'Runs like data query (the same confirmation rule: a statement that changes data answers a token and exit code 2, then --confirm <token>). --param values replace the defaults saved with the query.',
            parameters: [new CliCommandParameterDescriptor('name', 'The saved query\'s name, when you do not have its id', false, 'string'), new CliCommandParameterDescriptor('source', 'The source to run on, for a query not tied to one', false, 'string'), paramParam, maxRowsParam, statementParam, requestIdParam, confirmParam],
            examples: [{ command: 'data saved run 3f2a --param since:datetime=2026-01-01', description: 'Runs the saved query with a typed parameter' }, { command: 'data saved run --name "Active users"', description: 'By name' }],
            run: async (env) => {
                const name = text(env.command, 'name');
                const id = env.positionals[0];
                if ((name === undefined) === (id === undefined)) throw new UsageError('Give either the <id> or --name of the saved query.');
                const source = text(env.command, 'source');
                return finish(env, await env.facade.savedRun({ ...(name !== undefined ? { name } : { id }), ...(source ? { source } : {}), ...runArguments(env) }, env.call), (data) => writeResult(env.out, data));
            },
        },
        'saved ',
    );

    const saved = new (class extends CliCommandProcessor {
        command = 'saved';
        description = 'Saved queries: list, show, create, update, delete, run';
        module = 'data';
        processors = [savedList, savedShow, savedCreate, savedUpdate, savedDelete, savedRun];
        examples = [{ command: 'data saved list', description: 'The saved queries you may see' }];
        async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
            const refused = refuseUnknownInGroup(command, out, 'data saved <sub-command>');
            if (refused !== undefined) return refused;
            out.info('Saved queries: data saved list | show <id> | create <name> <text...> | update <id> | delete <id> | run <id>');
            return DATA_EXIT.ok;
        }
    })();

    return [sources, schema, objects, describe, count, browse, query, explain, cancel, exporter, relations, access, saved];
}

/** The `data` command (the sub-commands call the facade the server shares as `data-explorer.facade`). */
export class DataCommandProcessor extends CliCommandProcessor {
    command = 'data';
    /** The 18 `data_*` tools of the data explorer's own provider serve the commands: the command tree is not offered a second time. */
    exposeToMcp = false;
    description = 'Work with the server\'s data sources: sources, schema, objects, query, browse, export, saved queries';
    documentation =
        'The data explorer from the server\'s command line: what scripts and agents that run server commands use (the browser-side data-explorer plugin runs in the browser and talks to the HTTP API). Every sub-command runs as you, with the permissions, row cap, allowed objects, masking and read-only rules of the REST API. Add --json for exactly the REST JSON. Exit codes: 0 done, 1 failed or refused, 2 a write needs confirmation (re-run with --confirm <token>) or the command line is wrong.\n\n' +
        'Sub-commands: sources (and sources list|types|add|set|rm for those who hold data:admin), schema, objects, describe, count, browse, query, explain, cancel, export, relations, access, saved list|show|create|update|delete|run.';
    module = 'data';
    icon = '🔍';
    requiredPermissions = [QUERY_PERMISSION];
    examples = [
        { command: 'data sources', description: 'The sources you may use' },
        { command: 'data query main "select count(*) as n from users" --json', description: 'Run a query, print the REST JSON' },
    ];
    processors: ICliCommandProcessor[];

    constructor(facade: () => DataExplorerFacade | undefined, sourceManager?: () => DataExplorerSourceManager | undefined) {
        super();
        this.processors = leaves(facade, sourceManager);
    }

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const refused = refuseUnknownInGroup(command, out, 'data <sub-command>');
        if (refused !== undefined) return refused;
        out.info('Usage: data <sub-command>. Sub-commands: ' + this.processors.map((p) => p.command).join(', ') + '. Run `help data` for the details.');
        return DATA_EXIT.ok;
    }
}

