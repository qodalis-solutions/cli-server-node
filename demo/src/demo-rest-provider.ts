/**
 * A custom data provider for the reports plugin: the REST/JSON provider of the docs (reports > data providers > "Writing your
 * own provider"), verbatim. The demo points its `signups` source at its own endpoint (`/demo-data/signups`, see index.ts), so no
 * external network is needed.
 */
import {
    ReportError,
    type IReportDataProvider,
    type ReportDataRequest,
    type ReportDataResult,
    type ReportParameter,
    type ReportSourceInfo,
    type ReportsCaller,
    type SourceSchema,
} from '@qodalis/cli-server-plugin-reports';

interface RestSource {
    title: string;
    url: string;
    /** Dot path to the array of rows in the response ("data.items"); empty: the response is the array. */
    rows?: string;
    fields: { name: string; type: 'string' | 'number' | 'integer' | 'boolean' | 'date' | 'datetime' }[];
    /** Query-string name -> report parameter name as bound ("range_from" for a dateRange "range"). */
    query?: Record<string, string>;
    params?: ReportParameter[];
    headers?: Record<string, string>;
}

export class RestJsonProvider implements IReportDataProvider {
    readonly id = 'rest';
    readonly title = 'REST / JSON';

    constructor(private readonly sources_: Record<string, RestSource>) {}

    sources(caller?: ReportsCaller): ReportSourceInfo[] {
        if (caller && !caller.can('reports:admin')) return [];
        return Object.entries(this.sources_).map(([id, s]) => ({
            id,
            title: s.title,
            description: s.url,
            language: 'text',
            capabilities: { query: false, builder: false, schema: true, parameters: true, params: s.params },
        }));
    }

    canUse(caller: ReportsCaller): boolean {
        return caller.can('reports:admin');
    }

    async schema(source: string): Promise<SourceSchema> {
        const s = this.require(source);
        return { tables: [{ name: source, columns: s.fields.map((f) => ({ name: f.name, type: f.type })) }] };
    }

    validate(dataset: { id: string; source: { source: string; options?: Record<string, unknown> } }): void {
        this.require(dataset.source.source);
        const rows = dataset.source.options?.rows;
        if (rows !== undefined && typeof rows !== 'string') {
            throw ReportError.of('invalid_definition', 'options.rows must be a dot path such as "data.items"', { path: `datasets.${dataset.id}.source.options.rows` });
        }
    }

    async execute(request: ReportDataRequest): Promise<ReportDataResult> {
        const s = this.require(request.source);
        const url = new URL(s.url);
        for (const [name, from] of Object.entries(s.query ?? {})) {
            const value = request.parameters[from];
            if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
        }
        const response = await fetch(url, {
            headers: { accept: 'application/json', ...s.headers },
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]),
        });
        if (!response.ok) throw ReportError.of('dataset_failed', `${s.title}: HTTP ${response.status}`);
        let node: unknown = await response.json();
        const path = (request.options?.rows as string | undefined) ?? s.rows ?? '';
        for (const key of path.split('.').filter(Boolean)) node = (node as Record<string, unknown> | undefined)?.[key];
        if (!Array.isArray(node)) throw ReportError.of('dataset_failed', `${s.title}: no array at "${path}"`);

        const truncated = node.length > request.maxRows;
        const rows = node.slice(0, request.maxRows).map((item) => s.fields.map((f) => (item as Record<string, unknown>)[f.name] ?? null));
        return { columns: s.fields.map((f) => ({ key: f.name, type: f.type })), rows, truncated };
    }

    private require(source: string): RestSource {
        const s = this.sources_[source];
        if (!s) throw ReportError.of('unknown_source', `unknown rest source "${source}"`);
        return s;
    }
}

