/**
 * The built-in `data-explorer` provider (contract section 5a): every source of the data explorer service (SQL, Mongo,
 * Elasticsearch, Redis, ...). Datasets run through the service with origin `reports` and the plugin's own access; the
 * visual builder is compiled for sources with a known SQL dialect.
 */
import type { CliDataExplorerSource, DataExplorerSchemaResult, ICliDataExplorerService } from '@qodalis/cli-server-abstractions';
import { ReportError, type CompiledQuery, type IReportDataProvider, type ReportDataRequest, type ReportDataResult, type ReportDataset, type ReportQueryModel, type ReportSourceInfo, type SourceSchema } from '../model';
import { compileQuery } from '../query-builder';
import { sqlParameterNames } from '../sql-names';

export const DATA_EXPLORER_PROVIDER = 'data-explorer';

export interface DataExplorerProviderOptions {
    dataExplorer: () => ICliDataExplorerService | undefined;
    /** The row cap the builder compiles its `limit` against (the plugin's `maxRows` setting). */
    maxRows?: () => number;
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

const infoOf = (s: CliDataExplorerSource): ReportSourceInfo => ({
    id: s.name,
    title: s.name,
    ...(s.description ? { description: s.description } : {}),
    language: s.language,
    ...(s.dialect ? { dialect: s.dialect } : {}),
    capabilities: { query: true, builder: !!s.dialect, schema: true, parameters: s.language === 'sql' },
});

export function createDataExplorerProvider(options: DataExplorerProviderOptions): IReportDataProvider {
    const service = (): ICliDataExplorerService => {
        const de = options.dataExplorer();
        if (!de) throw ReportError.of('source_forbidden', 'the data explorer is not available on this server');
        return de;
    };
    const find = (de: ICliDataExplorerService, name: string): CliDataExplorerSource => {
        const info = de.sources().find((s) => s.name === name);
        if (!info) throw new ReportError(404, 'unknown_source', `unknown source "${name}"`);
        return info;
    };
    const compile = async (source: string, model: ReportQueryModel, params: Record<string, unknown>, o: { lenient: boolean }): Promise<CompiledQuery> => {
        const de = service();
        const info = find(de, source);
        if (!info.dialect) throw ReportError.of('builder_unsupported', `the source "${source}" has no known SQL dialect, so it cannot be used with the visual builder`, { path: 'source' });
        const schema = toSourceSchema(await de.schema(source));
        const compiled = compileQuery(model, info.dialect, schema, params, { maxRows: options.maxRows?.(), lenient: o.lenient });
        return { query: compiled.sql, language: 'sql', parameters: compiled.parameters };
    };
    return {
        id: DATA_EXPLORER_PROVIDER,
        title: 'Data explorer',
        sources(caller) {
            const de = options.dataExplorer();
            if (!de) return [];
            return de
                .sources()
                .filter((s) => !caller || de.canQuery(caller.explorer as never, s.name))
                .map(infoOf);
        },
        async schema(source) {
            const de = service();
            find(de, source);
            return toSourceSchema(await de.schema(source));
        },
        compile,
        validate(dataset: ReportDataset) {
            const { query, model } = dataset.source;
            if (query === undefined && model === undefined) throw ReportError.of('invalid_definition', 'a data explorer dataset needs a query or a model', { path: 'source' });
            if (query !== undefined && query.trim() === '') throw ReportError.of('invalid_definition', 'is required', { path: 'source.query' });
        },
        canUse(caller, source) {
            const de = options.dataExplorer();
            return !!de && de.canQuery(caller.explorer as never, source);
        },
        async execute(request: ReportDataRequest): Promise<ReportDataResult> {
            const de = service();
            let query: string;
            let parameters: Record<string, unknown>;
            if (request.model) {
                const compiled = await compile(request.source, request.model, request.resolved, { lenient: false });
                query = compiled.query;
                parameters = compiled.parameters;
            } else {
                query = request.query ?? '';
                parameters = {};
                for (const name of sqlParameterNames(query)) if (name in request.parameters) parameters[name] = request.parameters[name];
            }
            const result = await de.execute({
                source: request.source,
                query,
                ...(Object.keys(parameters).length ? { parameters } : {}),
                maxRows: request.maxRows,
                timeoutMs: request.timeoutMs,
                signal: request.signal,
                origin: 'reports',
            });
            if (!result.success) throw explorerError(result.errorCode, result.error ?? 'the query failed');
            return { columns: result.columns ?? undefined, rows: result.rows, truncated: result.truncated };
        },
    };
}
