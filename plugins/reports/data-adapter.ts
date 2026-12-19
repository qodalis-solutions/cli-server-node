/**
 * Runs the datasets of a report: `query` and `builder` through the data explorer service (origin `reports`, the plugin's
 * own access), `handler` through the code data sources. Plugs into the run engine's `executeDataset`.
 */
import type { CliDataExplorerSource, DataExplorerSchemaResult, ICliDataExplorerService } from '@qodalis/cli-server-abstractions';
import type { ExecutedDataset, ExecuteDataset } from './run-engine';
import { ReportError, type ReportDataSourceHandler, type SourceSchema } from './model';
import { compileQuery } from './query-builder';
import { sqlParameterNames } from './sql-names';

export interface DataAdapterOptions {
    dataExplorer: () => ICliDataExplorerService | undefined;
    handlers: () => ReadonlyMap<string, ReportDataSourceHandler>;
    services?: () => Record<string, unknown> | undefined;
    /** The clock for the time left of the run's timeout. */
    now?: () => number;
}

/** A data explorer schema as the compiler needs it. */
export function toSourceSchema(result: DataExplorerSchemaResult): SourceSchema {
    return { tables: result.tables.map((t) => ({ name: t.name, columns: t.columns.map((c) => ({ name: c.name, type: c.type })) })) };
}

/** Maps a data explorer refusal or failure to a report error (the dataset's `error.code`). */
export function explorerError(code: string | undefined, message: string): ReportError {
    switch (code) {
        case 'forbidden':
        case 'object_not_allowed':
        case 'masked_column':
            return ReportError.of('source_forbidden', message);
        case 'missing_parameter':
            return new ReportError(400, 'missing_parameter', message);
        case 'unknown_source':
            return new ReportError(404, 'unknown_source', message);
        case 'read_only':
        case 'rate_limited':
            return new ReportError(code === 'rate_limited' ? 429 : 400, code, message);
        default:
            return /parameter/i.test(message) && /support|bind/i.test(message) ? ReportError.of('parameters_unsupported', message) : ReportError.of('dataset_failed', message);
    }
}

export function createDatasetExecutor(options: DataAdapterOptions, timeoutMs: number): ExecuteDataset {
    const started = (options.now ?? Date.now)();
    return async (dataset, bound, signal, context): Promise<ExecutedDataset> => {
        const src = dataset.source;
        if (src.kind === 'handler') {
            const handler = options.handlers().get(src.handler);
            if (!handler) throw ReportError.of('not_found', `the data source "${src.handler}" is not registered`);
            const result = await handler(context.resolved, { user: context.user, signal, maxRows: context.maxRows, timeZone: context.timeZone, services: options.services?.() });
            if (Array.isArray(result)) return { rows: result as ExecutedDataset['rows'] };
            return { columns: result.columns as ExecutedDataset['columns'], rows: result.rows as ExecutedDataset['rows'] };
        }
        const de = options.dataExplorer();
        if (!de) throw ReportError.of('source_forbidden', 'the data explorer is not available on this server');
        let query: string;
        let parameters: Record<string, unknown>;
        if (src.kind === 'builder') {
            const info: CliDataExplorerSource | undefined = de.sources().find((s) => s.name === src.source);
            if (!info) throw new ReportError(404, 'unknown_source', `unknown source "${src.source}"`);
            if (!info.dialect) throw ReportError.of('invalid_definition', `the source "${src.source}" has no known SQL dialect, so it cannot be used with the visual builder`, { path: 'source' });
            const schema = toSourceSchema(await de.schema(src.source));
            const compiled = compileQuery(src.model, info.dialect, schema, context.resolved, { maxRows: context.maxRows });
            query = compiled.sql;
            parameters = compiled.parameters;
        } else {
            query = src.query;
            parameters = {};
            for (const name of sqlParameterNames(query)) if (name in bound) parameters[name] = bound[name];
        }
        const left = Math.max(1, timeoutMs - ((options.now ?? Date.now)() - started));
        const result = await de.execute({
            source: src.source,
            query,
            ...(Object.keys(parameters).length ? { parameters } : {}),
            maxRows: context.maxRows,
            timeoutMs: left,
            signal,
            origin: 'reports',
        });
        if (!result.success) throw explorerError(result.errorCode, result.error ?? 'the query failed');
        return { columns: result.columns ?? undefined, rows: result.rows, truncated: result.truncated };
    };
}
