import type { CliOutputBlock } from '@qodalis/cli-server-abstractions';
import { CliServerOutput, CliServerResponse } from '../models';

/** The default `maxTableRows` server option: the most rows an unpaged table may return. */
export const DEFAULT_MAX_TABLE_ROWS = 200;

/** Caps unpaged tables at the `maxTableRows` server option. */
export const CliOutputLimits = {
    /**
     * `output`, or for a table without a page that has more than `maxRows` rows, a copy
     * with the first rows and a page marked truncated. `maxRows <= 0` disables the cap.
     * A v2 table keeps its columns and the commands of the rows it keeps (applied before the downgrade to v1).
     */
    apply<T extends CliServerOutput | CliOutputBlock>(output: T, maxRows: number): T {
        if (!(maxRows > 0) || output?.type !== 'table' || output.page || (output.rows?.length ?? 0) <= maxRows) {
            return output;
        }
        const table = output as Extract<CliOutputBlock, { type: 'table' }>;
        const limited: Record<string, unknown> = { type: 'table' };
        if (table.id !== undefined) limited.id = table.id;
        limited.headers = table.headers;
        limited.rows = table.rows.slice(0, maxRows);
        limited.page = { skip: 0, take: maxRows, total: table.rows.length, hasMore: true, truncated: true };
        if (table.columns !== undefined) limited.columns = table.columns;
        if (table.rowCommands !== undefined) limited.rowCommands = table.rowCommands.slice(0, maxRows);
        if (table.interactive !== undefined) limited.interactive = table.interactive;
        return limited as T;
    },

    /** `response` with {@link CliOutputLimits.apply} applied to every output. */
    applyResponse(response: CliServerResponse, maxRows: number): CliServerResponse {
        if (!(maxRows > 0) || !Array.isArray(response?.outputs)) {
            return response;
        }
        return { ...response, outputs: response.outputs.map((o) => CliOutputLimits.apply(o, maxRows)) };
    },
};
