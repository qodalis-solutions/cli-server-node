import {
    DataExplorerProviderOptions,
    DataExplorerResult,
    DataExplorerResultSet,
    SqlParameterStyle,
    ignoredParameterMessages,
    normalizeValue,
} from '@qodalis/cli-server-abstractions';
import { applyColumnPolicy, columnHit, filterListing, maskedResultError, ruleColumns } from './data-explorer-policy';

/** Rows a source returns at most when its options give no `maxRows`. */
export const DEFAULT_MAX_ROWS = 1000;

/** The row limit of a trusted run that has none (a plugin's own access): large enough to mean no cap, small enough for a 32-bit `LIMIT`. */
export const UNLIMITED_ROWS = 2_147_483_646;

/**
 * The most rows a query returns on the source: its `maxRows`, else {@link DEFAULT_MAX_ROWS} for an untrusted caller
 * (the API and MCP). A trusted run (the `data-explorer` service, used by reports) with no limit of the source or
 * the run is not capped, as before the workbench.
 */
export function rowLimitOf(options: Pick<DataExplorerProviderOptions, 'maxRows'>, trusted = false): number {
    if (options.maxRows && options.maxRows > 0) return options.maxRows;
    return trusted ? UNLIMITED_ROWS : DEFAULT_MAX_ROWS;
}

/** What finishing a result set needs to know. */
export interface DataExplorerFinishOptions {
    /** Rows kept at most; the rest is cut and `truncated` set. */
    limit: number;
    /** The query that produced the set: lets the masked column check see a column that came back under another name. */
    query?: string;
    /** The query is a listing (`show collections`) that `allowedObjects` filters. Only for a single statement. */
    listing?: boolean;
    /** The names of the request's parameters (the checks of a PostgreSQL text read `@name` as a parameter only for these). */
    parameterNames?: ReadonlySet<string>;
}

/**
 * Makes a result set safe to send, in place: cuts it to the row limit, withholds it when a masked or dropped
 * column came back under another name, applies the column policy (masks and drops, also in `columnTypes`), then
 * turns every cell into a value JSON can carry (`normalizeValue`) and fills `columnTypes` for array rows.
 * @returns The reason the set is withheld, or undefined.
 */
export function finishSet(
    set: DataExplorerResultSet,
    options: DataExplorerProviderOptions,
    finish: DataExplorerFinishOptions,
): string | undefined {
    if (set.rows.length > finish.limit) {
        set.rows = set.rows.slice(0, finish.limit) as DataExplorerResultSet['rows'];
        set.rowCount = set.rows.length;
        set.truncated = true;
    }
    if (finish.query !== undefined) {
        const masked = maskedResultError(options, finish.query, set.columns, finish.parameterNames);
        if (masked) return masked;
        if (finish.listing) filterListing(set as unknown as DataExplorerResult, options, finish.query);
    }
    const drop = ruleColumns(options).dropColumns;
    const keep = set.columns && drop.length ? set.columns.map((c) => !columnHit(options, 'drop', c)) : undefined;
    applyColumnPolicy(set as unknown as DataExplorerResult, options);
    if (set.columnTypes && keep) set.columnTypes = set.columnTypes.filter((_, i) => keep[i]);
    normalizeRows(set);
    return undefined;
}

/**
 * Normalises the cells of a set in place. Array rows get `columnTypes`: the type the provider gave, else the
 * type of the column's first non-null value (null where every value is null). Object rows (documents) are
 * normalised whole and get no `columnTypes`.
 */
function normalizeRows(set: DataExplorerResultSet): void {
    const rows = set.rows as unknown[];
    const columns = set.columns;
    if (!columns) {
        set.rows = rows.map((row) => normalizeValue(row).value) as DataExplorerResultSet['rows'];
        return;
    }
    const types: (string | null)[] = columns.map((_, i) => set.columnTypes?.[i] ?? null);
    const given = new Set(types.map((t, i) => (t !== null ? i : -1)));
    let sawArrayRow = false;
    set.rows = rows.map((row) => {
        if (!Array.isArray(row)) return normalizeValue(row).value;
        sawArrayRow = true;
        return row.map((cell, i) => {
            const { value, type } = normalizeValue(cell);
            if (i < types.length && !given.has(i) && types[i] === null && type !== 'null') types[i] = type;
            return value;
        });
    }) as DataExplorerResultSet['rows'];
    if (set.columnTypes || sawArrayRow) set.columnTypes = types;
}

/** The result set a result holds as its top-level fields (the first set of a script). */
export function setOfResult(result: DataExplorerResult, statement?: string): DataExplorerResultSet {
    return {
        columns: result.columns,
        ...(result.columnTypes ? { columnTypes: result.columnTypes } : {}),
        rows: result.rows,
        rowCount: result.rowCount,
        truncated: result.truncated,
        ...(result.affectedRows !== undefined ? { affectedRows: result.affectedRows } : {}),
        ...(statement !== undefined ? { statement } : {}),
        executionTime: result.executionTime,
    };
}

/** The binder style that reads each dialect's `@name` (PostgreSQL has none). */
const STYLE_OF_DIALECT: Record<string, SqlParameterStyle> = { mssql: 'named', sqlite: 'named', mysql: 'question' };

/**
 * One notice per supplied parameter that names a variable the statement declares or assigns itself (`DECLARE @x`,
 * `SET @x = 1`, `@x := 1`): its value is not used. Empty for a source without a dialect that has such variables.
 */
export function unusedParameterMessages(options: Pick<DataExplorerProviderOptions, 'dialect'>, query: string, parameters: unknown): string[] {
    const style = STYLE_OF_DIALECT[options.dialect ?? ''];
    if (!style || typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) return [];
    return ignoredParameterMessages(query, parameters as Record<string, unknown>, style);
}

/**
 * The notices of a run, in statement order: the rows a set has, the rows a write changed, and the query that ran
 * when it is not the one sent. Short English text (clients do not translate server messages).
 */
export function messagesOf(sets: readonly Pick<DataExplorerResultSet, 'rowCount' | 'affectedRows'>[], executed?: string): string[] {
    const messages: string[] = [];
    for (const set of sets) {
        if (set.rowCount > 0) messages.push(`${set.rowCount} rows`);
        if (set.affectedRows !== undefined) messages.push(`${set.affectedRows} rows affected`);
    }
    if (executed !== undefined) messages.push(`Ran as: ${executed}`);
    return messages;
}
