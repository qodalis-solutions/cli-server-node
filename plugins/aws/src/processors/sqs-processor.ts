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
    SQSClient,
    ListQueuesCommand,
    SendMessageCommand,
    ReceiveMessageCommand,
    PurgeQueueCommand,
} from '@aws-sdk/client-sqs';
import { AwsCredentialManager } from '../services/aws-credential-manager';
import {
    confirmDestructive,
    errorText,
    isDryRun,
    regionOf,
    withProgress,
    writeError,
    writeList,
    writeSubCommands,
    yesParameter,
} from '../utils/output-helpers';

/** Sub-processor that lists SQS queues. */
class SqsListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    description = 'List SQS queues';
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Name (text: the last part of the URL), URL (code). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(SQSClient, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Listing SQS queues ...', () => client.send(new ListQueuesCommand({})));
            const queueUrls = response.QueueUrls ?? [];

            if (queueUrls.length === 0) {
                out.info('No SQS queues found.');
                return 0;
            }

            return writeList(out, command, {
                raw: queueUrls,
                textItems: queueUrls,
                rows: queueUrls.map((url) => [url.split('/').pop() || url, url]),
                columns: [col.text('Name'), col.code('URL')],
            });
        } catch (err: any) {
            return writeError(out, `Failed to list SQS queues: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that sends a message to an SQS queue. */
class SqsSendProcessor extends CliCommandProcessor {
    command = 'send';
    destructive = true;
    requiredPermissions = [AwsPermissions.Write];
    description = 'Send a message to an SQS queue';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('message', 'Message body to send', true, 'string', ['-m']),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a progress, a success text with the MessageId. Not destructive. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const queueUrl = getPositionalText(command);
        if (!queueUrl) {
            return writeError(out, 'Queue URL is required. Usage: sqs send <queue-url> --message <body>');
        }

        const messageBody = command.args?.message as string | undefined;
        if (!messageBody) {
            return writeError(out, '--message is required. Usage: sqs send <queue-url> --message <body>');
        }

        const client = this.credentialManager.getClient(SQSClient, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Sending the message ...', () =>
                client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: messageBody })),
            );
            out.success(`Message sent successfully. MessageId: ${response.MessageId}`);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to send message: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that receives messages from an SQS queue. */
class SqsReceiveProcessor extends CliCommandProcessor {
    command = 'receive';
    description = 'Receive messages from an SQS queue';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('max', 'Maximum number of messages to receive (default: 1)', false, 'number', ['-n'], '1'),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Message ID (code), Body (text); `--output json` the messages as before. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const queueUrl = getPositionalText(command);
        if (!queueUrl) {
            return writeError(out, 'Queue URL is required. Usage: sqs receive <queue-url>');
        }

        const max = command.args?.max ? Number(command.args.max) : 1;

        const client = this.credentialManager.getClient(SQSClient, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Receiving messages ...', () =>
                client.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: max })),
            );

            const messages = response.Messages ?? [];

            if (messages.length === 0) {
                out.info('No messages available in the queue.');
                return 0;
            }

            return writeList(out, command, {
                raw: messages,
                textRows: messages.map((m) => [m.MessageId ?? '(unknown)', m.Body ?? '']),
                rows: messages.map((m) => [m.MessageId ?? null, m.Body ?? null]),
                columns: [col.code('Message ID'), col.text('Body')],
            });
        } catch (err: any) {
            return writeError(out, `Failed to receive messages: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that purges all messages from an SQS queue, with optional dry-run support. */
class SqsPurgeProcessor extends CliCommandProcessor {
    command = 'purge';
    destructive = true;
    requiredPermissions = [AwsPermissions.Write];
    description = 'Purge all messages from an SQS queue';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('dry-run', 'Show what would be purged without actually purging', false, 'boolean', ['--dry-run']),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        yesParameter('Purge without asking'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: `--dry-run` a warning; otherwise asks `Purge all messages from <url>?` (flag `yes`), a progress, a success text. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const queueUrl = getPositionalText(command);
        if (!queueUrl) {
            return writeError(out, 'Queue URL is required. Usage: sqs purge <queue-url>');
        }

        if (isDryRun(command)) {
            out.warning(`[dry-run] Would purge all messages from queue: ${queueUrl}`);
            return 0;
        }

        if (!(await confirmDestructive(command, out, `Purge all messages from ${queueUrl}?`))) {
            out.info('Not purged.');
            return 0;
        }

        const client = this.credentialManager.getClient(SQSClient, regionOf(command));

        try {
            await withProgress(out, command, `Purging ${queueUrl} ...`, () => client.send(new PurgeQueueCommand({ QueueUrl: queueUrl })));
            out.success(`Queue purged successfully: ${queueUrl}`);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to purge queue: ${errorText(err)}`);
        }
    }
}

/** Parent processor for SQS sub-commands (list, send, receive, purge). */
export class AwsSqsProcessor extends CliCommandProcessor {
    command = 'sqs';
    description = 'AWS SQS operations — list, send, receive, purge';
    processors: ICliCommandProcessor[];

    constructor(credentialManager: AwsCredentialManager) {
        super();
        this.processors = [
            new SqsListProcessor(credentialManager),
            new SqsSendProcessor(credentialManager),
            new SqsReceiveProcessor(credentialManager),
            new SqsPurgeProcessor(credentialManager),
        ];
    }

    /** Output v2: the sub-commands. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws sqs', this.description, this.processors);
    }
}
