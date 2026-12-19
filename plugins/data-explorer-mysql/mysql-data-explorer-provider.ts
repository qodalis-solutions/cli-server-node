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
import * as mysql from 'mysql2/promise';
import type { FieldPacket, RowDataPacket } from 'mysql2/promise';
import { CLI_INSTALLED_PLUGIN, dataExplorerMysqlInstalledPlugin } from './package-info';

/** Connection configuration for the MySQL data explorer provider. */
export interface MysqlConnectionOptions {
    /** MySQL connection URI. */
    connectionString: string;
}

/** Data explorer provider for MySQL databases using mysql2. */
export class MysqlDataExplorerProvider implements IDataExplorerProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [CLI_INSTALLED_PLUGIN] = dataExplorerMysqlInstalledPlugin;

    private readonly connectionOptions: MysqlConnectionOptions;

    constructor(connectionOptions: MysqlConnectionOptions) {
        this.connectionOptions = connectionOptions;
    }

    /** MySQL quotes names in backticks (double quotes are strings without `ANSI_QUOTES`). */
    quoteName(name: string): string {
        return `\`${name.replace(/`/g, '``')}\``;
    }

    async executeAsync(context: DataExplorerExecutionContext): Promise<DataExplorerResult> {
        const startTime = Date.now();
        const connection = await mysql.createConnection(this.connectionOptions.connectionString);
        try {
            // Read-only sources (the default): a read-only transaction, always rolled back
            const readOnly = (context.options as { readOnly?: boolean }).readOnly !== false;
            if (readOnly) await connection.query('START TRANSACTION READ ONLY');
            let rows: RowDataPacket[];
            let fields: FieldPacket[];
            try {
                // `@name` parameters bound as `?` (a query without parameters runs as it is)
                const bound = hasParameters(context.parameters) ? bindNamedParameters(context.query, context.parameters, 'question') : undefined;
                [rows, fields] = bound
                    ? await connection.execute<RowDataPacket[]>(bound.sql, bound.values as any[])
                    : await connection.execute<RowDataPacket[]>(context.query);
            } finally {
                if (readOnly) await connection.query('ROLLBACK').catch(() => undefined);
            }
            const typedFields = fields as FieldPacket[];
            const columns = typedFields.map((f) => f.name);
            const arrayRows = (rows as Record<string, unknown>[]).map((row) =>
                columns.map((col) => row[col]),
            );
            return {
                success: true,
                source: context.options.name,
                language: context.options.language,
                defaultOutputFormat: context.options.defaultOutputFormat,
                executionTime: Date.now() - startTime,
                columns,
                rows: arrayRows,
                rowCount: arrayRows.length,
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
            await connection.end();
        }
    }

    async getSchemaAsync(options: DataExplorerProviderOptions): Promise<DataExplorerSchemaResult> {
        const connection = await mysql.createConnection(this.connectionOptions.connectionString);
        try {
            const [tableRows] = await connection.execute<RowDataPacket[]>(
                'SELECT TABLE_NAME as table_name, TABLE_TYPE as table_type FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME',
            );

            const tables: DataExplorerSchemaTable[] = [];
            for (const tableRow of tableRows as { table_name: string; table_type: string }[]) {
                const [columnRows] = await connection.execute<RowDataPacket[]>(
                    'SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_KEY FROM information_schema.columns WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
                    [tableRow.table_name],
                );
                tables.push({
                    name: tableRow.table_name,
                    type: tableRow.table_type === 'VIEW' ? 'view' : 'table',
                    columns: (
                        columnRows as {
                            COLUMN_NAME: string;
                            DATA_TYPE: string;
                            IS_NULLABLE: string;
                            COLUMN_KEY: string;
                        }[]
                    ).map((c) => ({
                        name: c.COLUMN_NAME,
                        type: c.DATA_TYPE,
                        nullable: c.IS_NULLABLE === 'YES',
                        primaryKey: c.COLUMN_KEY === 'PRI',
                    })),
                });
            }

            return { source: options.name, tables };
        } finally {
            await connection.end();
        }
    }
}
