import {
    IDataExplorerProvider,
    DataExplorerExecutionContext,
    DataExplorerResult,
    DataExplorerSchemaResult,
    DataExplorerSchemaTable,
    DataExplorerProviderOptions,
    bindNamedParameters,
    hasParameters,
} from '@qodalis/cli-server-abstractions';
import * as sql from 'mssql';
import { CLI_INSTALLED_PLUGIN, dataExplorerMssqlInstalledPlugin } from './package-info';

/** Connection configuration for the MSSQL data explorer provider. */
export interface MssqlConnectionOptions {
    /** SQL Server connection string. */
    connectionString: string;
}

/** Data explorer provider for Microsoft SQL Server using the mssql package. */
export class MssqlDataExplorerProvider implements IDataExplorerProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [CLI_INSTALLED_PLUGIN] = dataExplorerMssqlInstalledPlugin;

    private readonly connectionOptions: MssqlConnectionOptions;

    constructor(connectionOptions: MssqlConnectionOptions) {
        this.connectionOptions = connectionOptions;
    }

    /** SQL Server quotes names in brackets: `[Users]`. */
    quoteName(name: string): string {
        return `[${name.replace(/]/g, ']]')}]`;
    }

    async executeAsync(context: DataExplorerExecutionContext): Promise<DataExplorerResult> {
        const startTime = Date.now();
        let pool: sql.ConnectionPool | null = null;
        try {
            pool = await sql.connect(this.connectionOptions.connectionString);
            // Read-only sources (the default): SQL Server has no read-only transaction, so the
            // query runs in a transaction that is always rolled back
            let result: sql.IResult<any>;
            // `@name` parameters stay and are passed by name (a query without parameters runs as it is)
            const bound = hasParameters(context.parameters) ? bindNamedParameters(context.query, context.parameters, 'named') : undefined;
            const withInputs = (request: sql.Request): sql.Request => {
                for (const [name, value] of Object.entries(bound?.values ?? {})) request.input(name, value);
                return request;
            };
            const text = bound?.sql ?? context.query;
            if ((context.options as { readOnly?: boolean }).readOnly !== false) {
                const transaction = new sql.Transaction(pool);
                await transaction.begin();
                try {
                    result = await withInputs(new sql.Request(transaction)).query(text);
                } finally {
                    await transaction.rollback().catch(() => undefined);
                }
            } else {
                result = await withInputs(pool.request()).query(text);
            }

            const recordset = result.recordset ?? [];
            const columns =
                recordset.columns != null
                    ? Object.keys(recordset.columns)
                    : recordset.length > 0
                      ? Object.keys(recordset[0] as Record<string, unknown>)
                      : [];

            const rows = recordset.map((row: Record<string, unknown>) =>
                columns.map((col) => row[col]),
            );

            return {
                success: true,
                source: context.options.name,
                language: context.options.language,
                defaultOutputFormat: context.options.defaultOutputFormat,
                executionTime: Date.now() - startTime,
                columns,
                rows,
                rowCount: rows.length,
                truncated: false,
                error: null,
            };
        } catch (error) {
            return {
                success: false,
                source: context.options.name,
                language: context.options.language,
                defaultOutputFormat: context.options.defaultOutputFormat,
                executionTime: Date.now() - startTime,
                columns: null,
                rows: [],
                rowCount: 0,
                truncated: false,
                error: error instanceof Error ? error.message : String(error),
                ...((error as { code?: string })?.code === 'missing_parameter' ? { errorCode: 'missing_parameter' as const } : {}),
            };
        } finally {
            if (pool) {
                await pool.close();
            }
        }
    }

    async getSchemaAsync(options: DataExplorerProviderOptions): Promise<DataExplorerSchemaResult> {
        let pool: sql.ConnectionPool | null = null;
        try {
            pool = await sql.connect(this.connectionOptions.connectionString);

            const tablesResult = await pool
                .request()
                .query(
                    "SELECT TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'dbo' ORDER BY TABLE_NAME",
                );

            const tables: DataExplorerSchemaTable[] = await Promise.all(
                (tablesResult.recordset as { TABLE_NAME: string; TABLE_TYPE: string }[]).map(
                    async (t) => {
                        const columnsResult = await pool!
                            .request()
                            .input('tableName', sql.NVarChar, t.TABLE_NAME)
                            .query(
                                `SELECT
                                    COLUMN_NAME,
                                    DATA_TYPE,
                                    IS_NULLABLE,
                                    COLUMNPROPERTY(OBJECT_ID(TABLE_SCHEMA + '.' + TABLE_NAME), COLUMN_NAME, 'IsIdentity') as IS_IDENTITY
                                FROM INFORMATION_SCHEMA.COLUMNS
                                WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = @tableName
                                ORDER BY ORDINAL_POSITION`,
                            );

                        const cols = columnsResult.recordset as {
                            COLUMN_NAME: string;
                            DATA_TYPE: string;
                            IS_NULLABLE: string;
                            IS_IDENTITY: number | null;
                        }[];

                        return {
                            name: t.TABLE_NAME,
                            type: t.TABLE_TYPE === 'VIEW' ? 'view' : 'table',
                            columns: cols.map((c) => ({
                                name: c.COLUMN_NAME,
                                type: c.DATA_TYPE,
                                nullable: c.IS_NULLABLE === 'YES',
                                primaryKey: c.IS_IDENTITY === 1,
                            })),
                        };
                    },
                ),
            );

            return { source: options.name, tables };
        } finally {
            if (pool) {
                await pool.close();
            }
        }
    }
}
