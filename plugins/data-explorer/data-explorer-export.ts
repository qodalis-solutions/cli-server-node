/**
 * The body of `POST /export`: rows written to the response as CSV, JSON or NDJSON, one chunk at a time, waiting for
 * the socket when it is full. Each format has countable records (a CSV line, an element of the JSON array, an NDJSON
 * line), so a client that received exactly the limit can tell the export may have been cut.
 */
import type { Writable } from 'stream';

/** The formats an export can have. */
export type DataExplorerExportFormat = 'csv' | 'json' | 'ndjson';

/** The formats as a list, for validating a request. */
export const DATA_EXPLORER_EXPORT_FORMATS: readonly DataExplorerExportFormat[] = ['csv', 'json', 'ndjson'];

/** File extension and content type of each format. */
export const DATA_EXPLORER_EXPORT_TYPES: Record<DataExplorerExportFormat, { extension: string; contentType: string }> = {
    csv: { extension: 'csv', contentType: 'text/csv; charset=utf-8' },
    json: { extension: 'json', contentType: 'application/json' },
    ndjson: { extension: 'ndjson', contentType: 'application/x-ndjson' },
};

/** What `writeExport` gives back. */
export interface DataExplorerExportWriter {
    /** Writes a chunk of rows (array rows go with `columns`, object rows carry their own keys). Resolves once the socket took them. */
    onRows(columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]): Promise<void>;
    /** Writes what closes the file (the `]` of a JSON array) and ends the response. */
    end(): Promise<void>;
}

const UTF8_BOM = '﻿';

/** A number as text (bigint and decimal values travel as strings): such a string is not a formula. */
const NUMBER_TEXT = /^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/;

/**
 * Spreadsheet-injection guard for CSV: a text cell that starts (after blanks) with `=`, `+`, `-`, `@`, their full-width forms, a tab or a carriage return is
 * written with a single quote in front (`'=1+1`), which makes a spreadsheet show it as text instead of running it.
 * A string that is a plain number (a 64-bit integer or a decimal, which travel as strings) is left as it is.
 */
export function guardCsvText(text: string): string {
    if (text === '' || NUMBER_TEXT.test(text)) return text;
    // A spreadsheet may trim blanks before the formula and reads the full-width signs as the ASCII ones
    return /^[\s]*[=+\-@\t\r\uFF1D\uFF0B\uFF0D\uFF20]/.test(text) ? `'${text}` : text;
}

/** One value as CSV text before quoting: null is empty, bytes their base64 text, objects and arrays JSON text. */
function csvText(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return guardCsvText(value);
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'object') {
        const binary = (value as { $binary?: unknown }).$binary;
        if (typeof binary === 'string') return guardCsvText(binary);
        return JSON.stringify(value);
    }
    return String(value);
}

/** One CSV field, quoted when it holds a comma, a quote or a line break (RFC 4180). */
function csvField(text: string): string {
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Column names made unique for an object per row: a repeated name gets the suffix `_2`, `_3`. */
export function uniqueNames(columns: readonly string[]): string[] {
    const used = new Set<string>();
    const seen = new Map<string, number>();
    return columns.map((name) => {
        let candidate = name;
        let n = seen.get(name) ?? 1;
        while (used.has(candidate)) candidate = `${name}_${++n}`;
        seen.set(name, n);
        used.add(candidate);
        return candidate;
    });
}

const sameColumns = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((name, i) => name === b[i]);

/**
 * Where each column of `header` is in `columns` (-1: not there). A repeated name takes its occurrences in order, so two
 * columns that share a name (two columns of a SQL result) keep their own cells.
 */
function positionsUnder(header: readonly string[], columns: readonly string[]): number[] {
    const next = new Map<string, number>();
    return header.map((name) => {
        const at = columns.indexOf(name, next.get(name) ?? 0);
        if (at >= 0) next.set(name, at + 1);
        return at;
    });
}

/**
 * Writes an export to `res`. The caller has set the status line and headers already.
 * - CSV: a UTF-8 byte order mark, a header row, `\r\n` line ends, RFC 4180 quoting; null is an empty field, objects and
 *   arrays are JSON text, `{ $binary }` values their base64 text, and text that could run as a formula gets a leading
 *   quote ({@link guardCsvText}). Rows that are objects use the keys of the first row as the header when no columns
 *   are given. A result with no rows writes only the byte order mark, because its columns are not known.
 *   CSV cannot change its columns midway: the header comes from the first chunk, and a later chunk is lined up under
 *   it by column name (a value for a column the header lacks is dropped, a missing one is empty).
 * - JSON: one array with one object per line. Rows that are arrays become objects keyed by their chunk's column names
 *   (a repeated name gets `_2`, `_3`); there is no fixed column list, so a field that first appears in a later chunk
 *   is exported.
 * - NDJSON: one such object per line.
 * `res.write` returning false waits for `drain`; a closed socket rejects.
 * @param format - The format.
 * @param res - The response (or any writable).
 */
export function writeExport(format: DataExplorerExportFormat, res: Writable): DataExplorerExportWriter {
    let started = false;
    let records = 0;
    let csvColumns: string[] | undefined;

    const write = (text: string): Promise<void> =>
        new Promise<void>((resolve, reject) => {
            if (res.destroyed || res.writableEnded) {
                reject(new Error('The connection is closed'));
                return;
            }
            if (res.write(text)) {
                resolve();
                return;
            }
            const cleanup = () => {
                res.off('drain', onDrain);
                res.off('close', onClose);
            };
            const onDrain = () => {
                cleanup();
                resolve();
            };
            const onClose = () => {
                cleanup();
                reject(new Error('The connection is closed'));
            };
            res.once('drain', onDrain);
            res.once('close', onClose);
        });

    /** The object of a row: its own keys when it is an object, else its chunk's column names (made unique). */
    const objectOf = (names: string[] | undefined, row: unknown[] | Record<string, unknown>): Record<string, unknown> => {
        if (!Array.isArray(row)) return row;
        const keys = names ?? uniqueNames(row.map((_, i) => `column${i + 1}`));
        const out: Record<string, unknown> = {};
        keys.forEach((key, i) => (out[key] = row[i]));
        return out;
    };
    /** The keys of a chunk of array rows: no fixed list, so a field that first appears in a later chunk is exported. */
    const keysOf = (columns: string[] | null): string[] | undefined => (columns ? uniqueNames(columns) : undefined);

    const csvChunk = (columns: string[] | null, rows: unknown[][] | Record<string, unknown>[]): string => {
        let text = '';
        let header = false;
        if (!csvColumns) {
            const first = rows[0];
            csvColumns = columns ?? (first && !Array.isArray(first) ? Object.keys(first) : []);
            header = true;
            text += `${csvColumns.map((c) => csvField(guardCsvText(c))).join(',')}\r\n`;
        }
        const names = csvColumns;
        // CSV cannot change its columns midway: a later chunk is lined up under the first chunk's header by column name.
        // A column the header lacks is dropped, a column the chunk lacks is empty.
        const positions = !header && columns && !sameColumns(columns, names) ? positionsUnder(names, columns) : undefined;
        for (const row of rows) {
            const cells = Array.isArray(row)
                ? positions
                    ? positions.map((at) => (at < 0 ? undefined : row[at]))
                    : row
                : names.map((name) => (row as Record<string, unknown>)[name]);
            text += `${cells.map((cell) => csvField(csvText(cell))).join(',')}\r\n`;
            records++;
        }
        return text;
    };

    return {
        async onRows(columns, rows) {
            if (rows.length === 0) return;
            let text = '';
            const keys = keysOf(columns);
            if (format === 'csv') {
                if (!started) text += UTF8_BOM;
                started = true;
                text += csvChunk(columns, rows);
            } else if (format === 'ndjson') {
                started = true;
                for (const row of rows) {
                    text += `${JSON.stringify(objectOf(keys, row))}\n`;
                    records++;
                }
            } else {
                if (!started) text += '[';
                started = true;
                for (const row of rows) {
                    text += `${records === 0 ? '\n' : ',\n'}${JSON.stringify(objectOf(keys, row))}`;
                    records++;
                }
            }
            await write(text);
        },
        async end() {
            if (format === 'csv' && !started) await write(UTF8_BOM);
            else if (format === 'json') await write(started ? '\n]\n' : '[]\n');
            await new Promise<void>((resolve) => {
                res.once('close', resolve);
                res.end(resolve);
            });
        },
    };
}
