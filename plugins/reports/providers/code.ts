/**
 * The built-in `code` provider (contract section 5a): the handlers registered with `addDataSource(id, handler, info?)`.
 * A handler is `(params, context) => rows | { columns, rows }`; it has no query language, builder or schema, only the
 * parameters it declares. Writing reports on handlers needs `reports:admin`.
 */
import { ReportError, type IReportDataProvider, type ReportDataRequest, type ReportDataResult, type ReportDataSourceHandler, type ReportDataSourceMeta, type ReportSourceInfo } from '../model';
import { ReportsPermissions as P } from '../records';

export const CODE_PROVIDER = 'code';

export interface CodeProvider extends IReportDataProvider {
    /** Adds (or replaces) a handler. */
    add(id: string, handler: ReportDataSourceHandler, info?: ReportDataSourceMeta): void;
}

export function createCodeProvider(): CodeProvider {
    const handlers = new Map<string, { handler: ReportDataSourceHandler; info?: ReportDataSourceMeta }>();
    const infoOf = (id: string, meta?: ReportDataSourceMeta): ReportSourceInfo => ({
        id,
        title: meta?.title ?? id,
        ...(meta?.description ? { description: meta.description } : {}),
        capabilities: { query: false, builder: false, schema: false, parameters: true, ...(meta?.params ? { params: meta.params } : {}) },
    });
    return {
        id: CODE_PROVIDER,
        title: 'Code',
        add(id, handler, info) {
            if (!id || typeof handler !== 'function') throw new Error('addDataSource needs an id and a function');
            handlers.set(id, { handler, info });
        },
        sources(caller) {
            if (caller && !caller.can(P.Admin)) return [];
            return [...handlers].map(([id, h]) => infoOf(id, h.info));
        },
        canUse(caller) {
            return caller.can(P.Admin);
        },
        async execute(request: ReportDataRequest): Promise<ReportDataResult> {
            const entry = handlers.get(request.source);
            if (!entry) throw ReportError.of('unknown_source', `the data source "${request.source}" is not registered`);
            const result = await entry.handler(request.resolved, { user: request.user, signal: request.signal, maxRows: request.maxRows, timeZone: request.timeZone, services: request.services as Record<string, unknown> | undefined });
            if (Array.isArray(result)) return { rows: result as ReportDataResult['rows'] };
            return { columns: result.columns as ReportDataResult['columns'], rows: result.rows as ReportDataResult['rows'] };
        },
    };
}
