import { AwsPermissions } from '../permissions';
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
    LambdaClient,
    ListFunctionsCommand,
    InvokeCommand,
} from '@aws-sdk/client-lambda';
import {
    CloudWatchLogsClient,
    FilterLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { AwsCredentialManager } from '../services/aws-credential-manager';
import { errorText, isoDate, regionOf, withProgress, writeError, writeList, writeSubCommands } from '../utils/output-helpers';

/** Sub-processor that lists Lambda functions. */
class LambdaListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    description = 'List Lambda functions';
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /**
     * Output v2: a table Name (text), Runtime (text), Memory (bytes: MemorySize MB x 1048576), Last Modified
     * (datetime); a row opens `aws lambda logs <name>`.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(LambdaClient, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Listing Lambda functions ...', () => client.send(new ListFunctionsCommand({})));
            const functions = response.Functions ?? [];

            if (functions.length === 0) {
                out.info('No Lambda functions found.');
                return 0;
            }

            return writeList(out, command, {
                raw: functions,
                textRows: functions.map((fn) => [
                    fn.FunctionName ?? '(unknown)',
                    fn.Runtime ?? '(unknown)',
                    fn.MemorySize !== undefined ? String(fn.MemorySize) : '(unknown)',
                    fn.LastModified ?? '(unknown)',
                ]),
                rows: functions.map((fn) => [
                    fn.FunctionName ?? null,
                    fn.Runtime ?? null,
                    fn.MemorySize !== undefined ? fn.MemorySize * 1024 * 1024 : null,
                    isoDate(fn.LastModified),
                ]),
                columns: [col.text('Name'), col.text('Runtime'), col.bytes('Memory'), col.datetime('Last Modified')],
                rowCommand: functions.map((fn) => (fn.FunctionName ? `aws lambda logs ${fn.FunctionName}` : null)),
            });
        } catch (err: any) {
            return writeError(out, `Failed to list Lambda functions: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that invokes a Lambda function with an optional JSON payload. */
class LambdaInvokeProcessor extends CliCommandProcessor {
    command = 'invoke';
    requiredPermissions = [AwsPermissions.Write];
    description = 'Invoke a Lambda function';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('payload', 'JSON payload to send to the function', false, 'string', ['-p']),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a progress, then a json block { StatusCode, ExecutedVersion, Result } (unchanged). Not destructive. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const functionName = getPositionalText(command);
        if (!functionName) {
            return writeError(out, 'Function name is required. Usage: lambda invoke <function-name>');
        }

        const client = this.credentialManager.getClient(LambdaClient, regionOf(command));

        const payloadStr = command.args?.payload as string | undefined;

        try {
            const params: any = { FunctionName: functionName };
            if (payloadStr) {
                params.Payload = new TextEncoder().encode(payloadStr);
            }

            const response = await withProgress(out, command, `Invoking ${functionName} ...`, () => client.send(new InvokeCommand(params)));

            if (response.FunctionError) {
                const errorBody = response.Payload ? new TextDecoder().decode(response.Payload) : '(no details)';
                return writeError(out, `Function error (${response.FunctionError}): ${errorBody}`);
            }

            const resultBody = response.Payload ? new TextDecoder().decode(response.Payload) : 'null';

            let parsed: any;
            try {
                parsed = JSON.parse(resultBody);
            } catch {
                parsed = resultBody;
            }

            out.json({
                StatusCode: response.StatusCode,
                ExecutedVersion: response.ExecutedVersion ?? '(unknown)',
                Result: parsed,
            });
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to invoke function: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that fetches recent CloudWatch logs for a Lambda function. */
class LambdaLogsProcessor extends CliCommandProcessor {
    command = 'logs';
    readOnly = true;
    description = 'View recent logs for a Lambda function';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('limit', 'Maximum number of log events (default: 50)', false, 'number', ['-l'], '50'),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Time (datetime), Message (text), one row per log event. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const functionName = getPositionalText(command);
        if (!functionName) {
            return writeError(out, 'Function name is required. Usage: lambda logs <function-name>');
        }

        const limit = command.args?.limit ? Number(command.args.limit) : 50;
        if (isNaN(limit) || limit <= 0) {
            return writeError(out, '--limit must be a positive number.');
        }

        const client = this.credentialManager.getClient(CloudWatchLogsClient, regionOf(command));

        const logGroupName = `/aws/lambda/${functionName}`;

        try {
            const response = await withProgress(out, command, `Fetching logs from ${logGroupName} ...`, () =>
                client.send(new FilterLogEventsCommand({ logGroupName, limit })),
            );

            const events = response.events ?? [];

            if (events.length === 0) {
                out.info(`No log events found for ${logGroupName}.`);
                return 0;
            }

            out.table(
                events.map((event) => [isoDate(event.timestamp), (event.message ?? '').trimEnd()]),
                [col.datetime('Time'), col.text('Message')],
            );
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to fetch logs: ${errorText(err)}`);
        }
    }
}

/** Parent processor for Lambda sub-commands (list, invoke, logs). */
export class AwsLambdaProcessor extends CliCommandProcessor {
    command = 'lambda';
    description = 'AWS Lambda operations — list, invoke, and view logs';
    processors: ICliCommandProcessor[];

    constructor(credentialManager: AwsCredentialManager) {
        super();
        this.processors = [
            new LambdaListProcessor(credentialManager),
            new LambdaInvokeProcessor(credentialManager),
            new LambdaLogsProcessor(credentialManager),
        ];
    }

    /** Output v2: the sub-commands. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws lambda', this.description, this.processors);
    }
}
