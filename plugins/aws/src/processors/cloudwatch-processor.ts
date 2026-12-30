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
    CloudWatchClient,
    DescribeAlarmsCommand,
    ListMetricsCommand,
} from '@aws-sdk/client-cloudwatch';
import {
    CloudWatchLogsClient,
    FilterLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { AwsCredentialManager } from '../services/aws-credential-manager';
import { ALARM_STATE_TONES, errorText, isoDate, regionOf, withProgress, writeError, writeList, writeSubCommands } from '../utils/output-helpers';

/** Sub-processor that lists CloudWatch alarms. */
class CloudWatchAlarmsProcessor extends CliCommandProcessor {
    command = 'alarms';
    readOnly = true;
    description = 'List CloudWatch alarms';
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /**
     * Output v2: a table Name (text), State (status, {@link ALARM_STATE_TONES}), Metric (text), Namespace (text);
     * a row opens `aws cloudwatch metrics <namespace>`.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(CloudWatchClient, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Listing alarms ...', () => client.send(new DescribeAlarmsCommand({})));
            const alarms = response.MetricAlarms ?? [];

            if (alarms.length === 0) {
                out.info('No alarms found.');
                return 0;
            }

            return writeList(out, command, {
                raw: alarms,
                textRows: alarms.map((a) => [a.AlarmName ?? '(unknown)', a.StateValue ?? '(unknown)', a.MetricName ?? '(unknown)', a.Namespace ?? '(unknown)']),
                rows: alarms.map((a) => [a.AlarmName ?? null, a.StateValue ?? null, a.MetricName ?? null, a.Namespace ?? null]),
                columns: [col.text('Name'), col.status('State', ALARM_STATE_TONES), col.text('Metric'), col.text('Namespace')],
                rowCommand: alarms.map((a) => (a.Namespace ? `aws cloudwatch metrics ${a.Namespace}` : null)),
            });
        } catch (err: any) {
            return writeError(out, `Failed to list alarms: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that fetches log events from a CloudWatch log group. */
class CloudWatchLogsProcessor extends CliCommandProcessor {
    command = 'logs';
    readOnly = true;
    description = 'Fetch log events from a CloudWatch log group';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('filter', 'Filter pattern for log events', false, 'string', ['-f']),
        new CliCommandParameterDescriptor('limit', 'Maximum number of events to return (default: 50)', false, 'number', ['-l'], '50'),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Time (datetime), Message (text), one row per log event. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const logGroupName = getPositionalText(command);
        if (!logGroupName) {
            return writeError(out, 'Log group name is required. Usage: cloudwatch logs <log-group>');
        }

        const client = this.credentialManager.getClient(CloudWatchLogsClient, regionOf(command));

        const limit = command.args?.limit ? Number(command.args.limit) : 50;
        const filterPattern = command.args?.filter ? String(command.args.filter) : undefined;

        try {
            const response = await withProgress(out, command, `Fetching log events from ${logGroupName} ...`, () =>
                client.send(new FilterLogEventsCommand({ logGroupName, filterPattern, limit })),
            );

            const events = response.events ?? [];

            if (events.length === 0) {
                out.info('No log events found.');
                return 0;
            }

            out.table(
                events.map((e) => [isoDate(e.timestamp), e.message?.trimEnd() ?? '']),
                [col.datetime('Time'), col.text('Message')],
            );
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to fetch log events: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that lists CloudWatch metrics for a given namespace. */
class CloudWatchMetricsProcessor extends CliCommandProcessor {
    command = 'metrics';
    readOnly = true;
    description = 'List CloudWatch metrics for a namespace';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Metric (text), Dimensions (tags `Name=Value`). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const namespace = getPositionalText(command);
        if (!namespace) {
            return writeError(out, 'Namespace is required. Usage: cloudwatch metrics <namespace>');
        }

        const client = this.credentialManager.getClient(CloudWatchClient, regionOf(command));

        try {
            const response = await withProgress(out, command, `Listing metrics in ${namespace} ...`, () =>
                client.send(new ListMetricsCommand({ Namespace: namespace })),
            );

            const metrics = response.Metrics ?? [];

            if (metrics.length === 0) {
                out.info(`No metrics found for namespace "${namespace}".`);
                return 0;
            }

            const dimensionsOf = (m: (typeof metrics)[number]) => (m.Dimensions ?? []).map((d) => `${d.Name}=${d.Value}`);
            return writeList(out, command, {
                raw: metrics,
                textRows: metrics.map((m) => [m.MetricName ?? '(unknown)', dimensionsOf(m).join(', ')]),
                rows: metrics.map((m) => [m.MetricName ?? null, dimensionsOf(m)]),
                columns: [col.text('Metric'), col.tags('Dimensions')],
            });
        } catch (err: any) {
            return writeError(out, `Failed to list metrics: ${errorText(err)}`);
        }
    }
}

/** Parent processor for CloudWatch sub-commands (alarms, logs, metrics). */
export class AwsCloudWatchProcessor extends CliCommandProcessor {
    command = 'cloudwatch';
    readOnly = true;
    description = 'Amazon CloudWatch — alarms, logs, and metrics';
    processors: ICliCommandProcessor[];

    constructor(credentialManager: AwsCredentialManager) {
        super();
        this.processors = [
            new CloudWatchAlarmsProcessor(credentialManager),
            new CloudWatchLogsProcessor(credentialManager),
            new CloudWatchMetricsProcessor(credentialManager),
        ];
    }

    /** Output v2: the sub-commands. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws cloudwatch', this.description, this.processors);
    }
}
