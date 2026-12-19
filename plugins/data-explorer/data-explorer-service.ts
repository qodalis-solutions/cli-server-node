import {
    CliDataExplorerRequest,
    CliDataExplorerSource,
    DataExplorerCaller,
    DataExplorerResult,
    DataExplorerSchemaResult,
    ICliDataExplorerService,
} from '@qodalis/cli-server-abstractions';
import { DataExplorerExecutor } from './data-explorer-executor';
import { DataExplorerRegistry } from './data-explorer-registry';
import { filterSchema, missingPermissions } from './data-explorer-policy';

/** Where the service finds what the server builds: read on every call, so it works before the sources are added. */
export interface DataExplorerServiceHost {
    /** The sources' registry (absent until the data explorer is enabled or a source is added). */
    registry(): DataExplorerRegistry | undefined;
    /** The executor the API uses (absent with the registry). */
    executor(): DataExplorerExecutor | undefined;
}

/** The permission the API asks for besides a source's own (an open server has no caller permissions to check). */
const QUERY_PERMISSION = 'data:query';

/**
 * The `data-explorer` service plugins get from `context.services`: the sources, their schemas and a read-only
 * `execute` through the API's executor.
 */
export class DataExplorerService implements ICliDataExplorerService {
    constructor(private readonly host: DataExplorerServiceHost) {}

    sources(): CliDataExplorerSource[] {
        return (this.host.registry()?.getSources() ?? []).map((s) => ({
            name: s.name,
            language: s.language,
            ...(s.dialect ? { dialect: s.dialect } : {}),
            readOnly: true,
            description: s.description,
        }));
    }

    async schema(name: string): Promise<DataExplorerSchemaResult> {
        const entry = this.host.registry()?.get(name);
        if (!entry) throw new Error(`Unknown data source: '${name}'`);
        if (!entry.provider.getSchemaAsync) throw new Error(`Data source '${name}' has no schema support`);
        return filterSchema(await entry.provider.getSchemaAsync(entry.options), entry.options);
    }

    async execute(request: CliDataExplorerRequest): Promise<DataExplorerResult> {
        const executor = this.host.executor();
        if (!executor) {
            return {
                success: false,
                source: request.source,
                language: 'sql' as DataExplorerResult['language'],
                defaultOutputFormat: 'table' as DataExplorerResult['defaultOutputFormat'],
                executionTime: 0,
                columns: null,
                rows: [],
                rowCount: 0,
                truncated: false,
                error: `Unknown data source: '${request.source}'`,
                errorCode: 'unknown_source',
            };
        }
        const { caller, maxRows, timeoutMs, signal, origin, ...query } = request;
        return executor.executeAsync(query, caller, { readOnly: true, maxRows, timeoutMs, signal, origin, trusted: !caller });
    }

    canQuery(caller: DataExplorerCaller, source: string): boolean {
        const entry = this.host.registry()?.get(source);
        if (!entry) return false;
        if (caller?.hasPermission && !caller.hasPermission(QUERY_PERMISSION)) return false;
        return missingPermissions(entry.options.requiredPermissions, caller).length === 0;
    }
}
