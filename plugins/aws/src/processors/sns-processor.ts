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
    SNSClient,
    ListTopicsCommand,
    PublishCommand,
    ListSubscriptionsCommand,
    ListSubscriptionsByTopicCommand,
} from '@aws-sdk/client-sns';
import { AwsCredentialManager } from '../services/aws-credential-manager';
import { errorText, regionOf, withProgress, writeError, writeList, writeSubCommands } from '../utils/output-helpers';

/** Sub-processor that lists SNS topics. */
class SnsTopicsProcessor extends CliCommandProcessor {
    command = 'topics';
    readOnly = true;
    description = 'List SNS topics';
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Name (text: the last part of the ARN), Topic ARN (code); a row opens `aws sns subscriptions <arn>`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(SNSClient, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Listing SNS topics ...', () => client.send(new ListTopicsCommand({})));
            const topics = response.Topics ?? [];

            if (topics.length === 0) {
                out.info('No SNS topics found.');
                return 0;
            }

            return writeList(out, command, {
                raw: topics,
                textItems: topics.map((t) => t.TopicArn ?? '(unknown)'),
                rows: topics.map((t) => [t.TopicArn ? (t.TopicArn.split(':').pop() ?? null) : null, t.TopicArn ?? null]),
                columns: [col.text('Name'), col.code('Topic ARN')],
                rowCommand: topics.map((t) => (t.TopicArn ? `aws sns subscriptions ${t.TopicArn}` : null)),
            });
        } catch (err: any) {
            return writeError(out, `Failed to list SNS topics: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that publishes a message to an SNS topic. */
class SnsPublishProcessor extends CliCommandProcessor {
    command = 'publish';
    destructive = true;
    requiredPermissions = [AwsPermissions.Write];
    description = 'Publish a message to an SNS topic';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('message', 'Message to publish', true, 'string', ['-m']),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a progress, a success text with the MessageId. Not destructive. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const topicArn = getPositionalText(command);
        if (!topicArn) {
            return writeError(out, 'Topic ARN is required. Usage: sns publish <topic-arn> --message <message>');
        }

        const message = command.args?.message as string | undefined;
        if (!message) {
            return writeError(out, '--message is required. Usage: sns publish <topic-arn> --message <message>');
        }

        const client = this.credentialManager.getClient(SNSClient, regionOf(command));

        try {
            const response = await withProgress(out, command, `Publishing to ${topicArn} ...`, () =>
                client.send(new PublishCommand({ TopicArn: topicArn, Message: message })),
            );
            out.success(`Message published successfully. MessageId: ${response.MessageId ?? '(unknown)'}`);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to publish message: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that lists SNS subscriptions, optionally filtered by topic ARN. */
class SnsSubscriptionsProcessor extends CliCommandProcessor {
    command = 'subscriptions';
    readOnly = true;
    acceptsValue = true;
    description = 'List SNS subscriptions (optionally filtered by topic ARN)';
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Subscription ARN (code), Protocol (text), Endpoint (text), Topic ARN (code). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const topicArn = getPositionalText(command);

        const client = this.credentialManager.getClient(SNSClient, regionOf(command));

        try {
            const subscriptions: any[] = await withProgress(out, command, 'Listing SNS subscriptions ...', async () => {
                if (topicArn) {
                    const response = await client.send(new ListSubscriptionsByTopicCommand({ TopicArn: topicArn }));
                    return response.Subscriptions ?? [];
                }
                const response = await client.send(new ListSubscriptionsCommand({}));
                return response.Subscriptions ?? [];
            });

            if (subscriptions.length === 0) {
                out.info('No SNS subscriptions found.');
                return 0;
            }

            return writeList(out, command, {
                raw: subscriptions,
                textRows: subscriptions.map((sub) => [
                    sub.SubscriptionArn ?? '(unknown)',
                    sub.Protocol ?? '(unknown)',
                    sub.Endpoint ?? '(unknown)',
                    sub.TopicArn ?? '(unknown)',
                ]),
                rows: subscriptions.map((sub) => [sub.SubscriptionArn ?? null, sub.Protocol ?? null, sub.Endpoint ?? null, sub.TopicArn ?? null]),
                columns: [col.code('Subscription ARN'), col.text('Protocol'), col.text('Endpoint'), col.code('Topic ARN')],
            });
        } catch (err: any) {
            return writeError(out, `Failed to list SNS subscriptions: ${errorText(err)}`);
        }
    }
}

/** Parent processor for SNS sub-commands (topics, publish, subscriptions). */
export class AwsSnsProcessor extends CliCommandProcessor {
    command = 'sns';
    description = 'AWS SNS operations — topics, publish, subscriptions';
    processors: ICliCommandProcessor[];

    constructor(credentialManager: AwsCredentialManager) {
        super();
        this.processors = [
            new SnsTopicsProcessor(credentialManager),
            new SnsPublishProcessor(credentialManager),
            new SnsSubscriptionsProcessor(credentialManager),
        ];
    }

    /** Output v2: the sub-commands. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws sns', this.description, this.processors);
    }
}
