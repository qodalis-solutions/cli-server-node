import {
    CliCommandProcessor,
    CliCommandParameterDescriptor,
    CliProcessCommand,
    col,
    getPositionalText,
    ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import {
    DynamoDBClient,
    ListTablesCommand,
    DescribeTableCommand,
    ScanCommand,
    QueryCommand,
} from '@aws-sdk/client-dynamodb';
import { AwsCredentialManager } from '../services/aws-credential-manager';
import { DYNAMODB_TABLE_TONES, errorText, isoDate, regionOf, withProgress, writeError, writeList, writeSubCommands } from '../utils/output-helpers';

/** Sub-processor that lists DynamoDB tables. */
class DynamoDbTablesProcessor extends CliCommandProcessor {
    command = 'tables';
    readOnly = true;
    description = 'List DynamoDB tables';
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Table (text); a row opens `aws dynamodb describe <table>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(DynamoDBClient, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Listing DynamoDB tables ...', () => client.send(new ListTablesCommand({})));
            const tableNames = response.TableNames ?? [];

            if (tableNames.length === 0) {
                out.info('No DynamoDB tables found.');
                return 0;
            }

            return writeList(out, command, {
                raw: tableNames,
                textItems: tableNames,
                rows: tableNames.map((name) => [name]),
                columns: [col.text('Table')],
                rowCommand: tableNames.map((name) => `aws dynamodb describe ${name}`),
            });
        } catch (err: any) {
            return writeError(out, `Failed to list DynamoDB tables: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that describes a DynamoDB table's metadata (key schema, item count, etc.). */
class DynamoDbDescribeProcessor extends CliCommandProcessor {
    command = 'describe';
    readOnly = true;
    description = 'Describe a DynamoDB table';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /**
     * Output v2: a heading (the table name), a key-value TableName, TableStatus (status), ItemCount (number),
     * TableSizeBytes (bytes), KeySchema, CreationDateTime (datetime); an action Scan -> `aws dynamodb scan <table>`.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const tableName = getPositionalText(command);
        if (!tableName) {
            return writeError(out, 'Table name is required. Usage: dynamodb describe <table-name>');
        }

        const client = this.credentialManager.getClient(DynamoDBClient, regionOf(command));

        try {
            const response = await withProgress(out, command, `Describing table ${tableName} ...`, () =>
                client.send(new DescribeTableCommand({ TableName: tableName })),
            );
            const table = response.Table;

            if (!table) {
                return writeError(out, `Table "${tableName}" not found.`);
            }

            const keySchema = (table.KeySchema ?? []).map((k) => `${k.AttributeName} (${k.KeyType})`).join(', ');

            out.heading(table.TableName ?? tableName, { icon: 'db' });
            out.keyValue([
                { key: 'TableName', value: table.TableName ?? '(unknown)' },
                { key: 'TableStatus', value: table.TableStatus ?? null, type: 'status', tones: DYNAMODB_TABLE_TONES },
                { key: 'ItemCount', value: table.ItemCount ?? 0, type: 'number' },
                { key: 'TableSizeBytes', value: table.TableSizeBytes ?? 0, type: 'bytes' },
                { key: 'KeySchema', value: keySchema },
                { key: 'CreationDateTime', value: isoDate(table.CreationDateTime), type: 'datetime' },
            ]);
            out.actions([{ label: 'Scan', command: `aws dynamodb scan ${table.TableName ?? tableName}` }]);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to describe DynamoDB table: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that scans items from a DynamoDB table. */
class DynamoDbScanProcessor extends CliCommandProcessor {
    command = 'scan';
    readOnly = true;
    description = 'Scan items from a DynamoDB table';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('limit', 'Maximum number of items to return (default: 25)', false, 'number', ['-l'], '25'),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a progress, then the items (DynamoDB JSON) as a json block, unchanged. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const tableName = getPositionalText(command);
        if (!tableName) {
            return writeError(out, 'Table name is required. Usage: dynamodb scan <table-name>');
        }

        const limit = command.args?.limit ? Number(command.args.limit) : 25;

        const client = this.credentialManager.getClient(DynamoDBClient, regionOf(command));

        try {
            const response = await withProgress(out, command, `Scanning ${tableName} ...`, () =>
                client.send(new ScanCommand({ TableName: tableName, Limit: limit })),
            );
            out.json(response.Items ?? []);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to scan DynamoDB table: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that queries items from a DynamoDB table using a key condition expression. */
class DynamoDbQueryProcessor extends CliCommandProcessor {
    command = 'query';
    readOnly = true;
    description = 'Query items from a DynamoDB table';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('key', 'KeyConditionExpression for the query', true, 'string', ['-k']),
        new CliCommandParameterDescriptor('filter', 'FilterExpression for the query', false, 'string', ['-f']),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a progress, then the items (DynamoDB JSON) as a json block, unchanged. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const tableName = getPositionalText(command);
        if (!tableName) {
            return writeError(out, 'Table name is required. Usage: dynamodb query <table-name> --key <expression>');
        }

        const keyCondition = command.args?.key as string | undefined;
        if (!keyCondition) {
            return writeError(out, '--key (KeyConditionExpression) is required. Usage: dynamodb query <table-name> --key <expression>');
        }

        const filterExpression = command.args?.filter as string | undefined;

        const client = this.credentialManager.getClient(DynamoDBClient, regionOf(command));

        try {
            const response = await withProgress(out, command, `Querying ${tableName} ...`, () =>
                client.send(
                    new QueryCommand({
                        TableName: tableName,
                        KeyConditionExpression: keyCondition,
                        FilterExpression: filterExpression,
                    }),
                ),
            );
            out.json(response.Items ?? []);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to query DynamoDB table: ${errorText(err)}`);
        }
    }
}

/** Parent processor for DynamoDB sub-commands (tables, describe, scan, query). */
export class AwsDynamoDbProcessor extends CliCommandProcessor {
    command = 'dynamodb';
    readOnly = true;
    description = 'AWS DynamoDB operations — tables, describe, scan, query';
    processors: ICliCommandProcessor[];

    constructor(credentialManager: AwsCredentialManager) {
        super();
        this.processors = [
            new DynamoDbTablesProcessor(credentialManager),
            new DynamoDbDescribeProcessor(credentialManager),
            new DynamoDbScanProcessor(credentialManager),
            new DynamoDbQueryProcessor(credentialManager),
        ];
    }

    /** Output v2: the sub-commands. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws dynamodb', this.description, this.processors);
    }
}
