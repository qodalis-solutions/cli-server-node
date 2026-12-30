import { CliStructuredOutput, QdTablePage } from '../abstractions';
import { CliOutputBlock, describeTablePage, renderOutputText } from '@qodalis/server-abstractions';
import { CliServerResponse } from '../models';
import { McpToolResult } from './mcp-types';

/**
 * The line under a paged table: which rows these are (1-based) and the `skip` for the next ones,
 * e.g. `(rows 51-100 of 120; next: skip=100)`.
 */
export const describePage: (page: QdTablePage, rowCount: number) => string = describeTablePage;

/**
 * Renders command outputs as plain text (text as-is, tables `a | b`, lists one per line, json pretty, key-value `k: v`).
 * Output v2 blocks are rendered from their downgrade to v1.
 */
export function renderOutputsAsText(outputs: readonly (CliStructuredOutput | CliOutputBlock)[]): string {
    return renderOutputText(outputs);
}

/** Tool result of a command response (`structured` when the outputs are exactly one json object). */
export function commandResult(response: CliServerResponse): McpToolResult {
    const outputs = response.outputs ?? [];
    const result: McpToolResult = { text: renderOutputsAsText(outputs), blocks: outputs as CliOutputBlock[], isError: response.exitCode !== 0 };
    if (outputs.length === 1 && outputs[0].type === 'json') {
        const value = outputs[0].value;
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            result.structured = value as Record<string, unknown>;
        }
    }
    return result;
}

/** Renders rows (arrays or objects) as `a | b` lines under a header. */
export function renderRows(columns: string[] | null, rows: unknown[]): string {
    const cell = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
    let headers = columns ?? [];
    if (headers.length === 0 && rows.length > 0 && rows[0] && typeof rows[0] === 'object' && !Array.isArray(rows[0])) {
        headers = Object.keys(rows[0] as Record<string, unknown>);
    }
    const lines = headers.length > 0 ? [headers.join(' | ')] : [];
    for (const row of rows) {
        if (Array.isArray(row)) {
            lines.push(row.map(cell).join(' | '));
        } else if (row && typeof row === 'object') {
            const obj = row as Record<string, unknown>;
            lines.push((headers.length > 0 ? headers : Object.keys(obj)).map((h) => cell(obj[h])).join(' | '));
        } else {
            lines.push(cell(row));
        }
    }
    return lines.join('\n');
}
