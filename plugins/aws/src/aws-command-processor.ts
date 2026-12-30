import { AwsPermissions } from './permissions';
import {
    CliCommandProcessor,
    CliCommandParameterDescriptor,
    CliProcessCommand,
    col,
    ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { AwsConfigService } from './services/aws-config-service';
import { AwsCredentialManager } from './services/aws-credential-manager';
import { errorText, withProgress, writeError, writeSubCommands } from './utils/output-helpers';

import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { AwsS3Processor } from './processors/s3-processor';
import { AwsEc2Processor } from './processors/ec2-processor';
import { AwsLambdaProcessor } from './processors/lambda-processor';
import { AwsCloudWatchProcessor } from './processors/cloudwatch-processor';
import { AwsSnsProcessor } from './processors/sns-processor';
import { AwsSqsProcessor } from './processors/sqs-processor';
import { AwsIamProcessor } from './processors/iam-processor';
import { AwsEcsProcessor } from './processors/ecs-processor';
import { AwsDynamoDbProcessor } from './processors/dynamodb-processor';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/** Sub-processor that sets AWS credentials, region, and profile via `aws configure set`. */
class AwsConfigureSetProcessor extends CliCommandProcessor {
    command = 'set';
    requiredPermissions = [AwsPermissions.Write];
    description = 'Set AWS credentials and region';
    parameters = [
        new CliCommandParameterDescriptor('key', 'AWS access key ID', false, 'string', ['-k']),
        new CliCommandParameterDescriptor('secret', 'AWS secret access key', false, 'string', ['-s']),
        new CliCommandParameterDescriptor('region', 'AWS region', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('profile', 'AWS profile name', false, 'string', ['-p'], 'default'),
    ];

    constructor(
        private readonly configService: AwsConfigService,
        private readonly credentialManager: AwsCredentialManager,
    ) {
        super();
    }

    /** Output v2: a success text, then an action Test -> `aws status`. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const key = command.args?.key as string | undefined;
        const secret = command.args?.secret as string | undefined;
        const region = command.args?.region as string | undefined;
        const profile = command.args?.profile as string | undefined;

        if (key && secret) {
            this.configService.setCredentials(key, secret);
            this.credentialManager.clearCache();
        } else if (key || secret) {
            return writeError(out, 'Both --key and --secret must be provided together.');
        }

        if (region) {
            this.configService.setRegion(region);
            this.credentialManager.clearCache();
        }

        if (profile) {
            this.configService.setProfile(profile);
            this.credentialManager.clearCache();
        }

        if (!key && !secret && !region && !profile) {
            return writeError(out, 'Provide at least one of --key/--secret, --region, or --profile.');
        }

        out.success('AWS configuration updated.');
        out.actions([{ label: 'Test the connection', command: 'aws status' }]);
        return 0;
    }
}

/** Sub-processor that displays the current AWS configuration (secrets masked) via `aws configure get`. */
class AwsConfigureGetProcessor extends CliCommandProcessor {
    command = 'get';
    readOnly = true;
    description = 'Show current AWS configuration (secrets masked)';

    constructor(private readonly configService: AwsConfigService) {
        super();
    }

    /** Output v2: a key-value Access Key ID, Secret Access Key, Region, Profile (texts, secrets masked). */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const summary = this.configService.getConfigSummary();
        out.keyValue([
            { key: 'Access Key ID', value: summary.accessKeyId ?? '(not set)' },
            { key: 'Secret Access Key', value: summary.secretAccessKey ?? '(not set)' },
            { key: 'Region', value: summary.region ?? '(not set)' },
            { key: 'Profile', value: summary.profile ?? 'default' },
        ]);
        return 0;
    }
}

/** Sub-processor that lists available AWS profiles from ~/.aws/credentials and ~/.aws/config. */
class AwsConfigureProfilesProcessor extends CliCommandProcessor {
    command = 'profiles';
    readOnly = true;
    description = 'List available AWS profiles from ~/.aws/credentials and ~/.aws/config';

    /** Output v2: a table Profile (text), one row per profile, sorted. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const profiles = new Set<string>();

        const credentialsPath = path.join(os.homedir(), '.aws', 'credentials');
        const configPath = path.join(os.homedir(), '.aws', 'config');

        this.parseProfiles(credentialsPath, /^\[([^\]]+)\]/, profiles);
        this.parseProfiles(configPath, /^\[(?:profile\s+)?([^\]]+)\]/, profiles);

        const items = Array.from(profiles).sort();

        if (items.length === 0) {
            out.info('No AWS profiles found in ~/.aws/credentials or ~/.aws/config.');
            return 0;
        }

        out.table(items.map((p) => [p]), [col.text('Profile')]);
        return 0;
    }

    /**
     * Parses profile names from an AWS configuration file.
     * @param filePath - Path to the AWS credentials or config file.
     * @param pattern - Regex to match section headers and capture profile names.
     * @param profiles - Set to add discovered profile names to.
     */
    private parseProfiles(filePath: string, pattern: RegExp, profiles: Set<string>): void {
        try {
            const content = fs.readFileSync(filePath, 'utf-8');
            for (const line of content.split('\n')) {
                const match = line.trim().match(pattern);
                if (match) {
                    profiles.add(match[1].trim());
                }
            }
        } catch {
            // File doesn't exist or is unreadable
        }
    }
}

/** Parent processor for `aws configure` sub-commands (set, get, profiles). */
class AwsConfigureProcessor extends CliCommandProcessor {
    command = 'configure';
    description = 'Manage AWS credentials and configuration';
    processors: ICliCommandProcessor[];

    constructor(configService: AwsConfigService, credentialManager: AwsCredentialManager) {
        super();
        this.processors = [
            new AwsConfigureSetProcessor(configService, credentialManager),
            new AwsConfigureGetProcessor(configService),
            new AwsConfigureProfilesProcessor(),
        ];
    }

    /** Output v2: the sub-commands ({@link writeSubCommands}). */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws configure', this.description, this.processors);
    }
}

/** Sub-processor that tests AWS connectivity via STS GetCallerIdentity. */
class AwsStatusProcessor extends CliCommandProcessor {
    command = 'status';
    readOnly = true;
    description = 'Test AWS connectivity using STS GetCallerIdentity';

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a progress, a success text, a key-value Account, Arn, UserId. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const client = this.credentialManager.getClient(STSClient);
            const response = await withProgress(out, command, 'Checking the AWS connection ...', () =>
                client.send(new GetCallerIdentityCommand({})),
            );

            out.success('AWS connection successful.');
            out.keyValue([
                { key: 'Account', value: response.Account ?? '(unknown)' },
                { key: 'Arn', value: response.Arn ?? '(unknown)' },
                { key: 'UserId', value: response.UserId ?? '(unknown)' },
            ]);
            return 0;
        } catch (err: any) {
            if (
                err.name === 'CredentialsProviderError' ||
                err.name === 'NoSuchKey' ||
                err.message?.includes('Could not load credentials')
            ) {
                return writeError(
                    out,
                    'No AWS credentials configured. Run "aws configure set --key <key> --secret <secret>" or set AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY environment variables.',
                );
            }
            return writeError(out, `AWS status check failed: ${errorText(err)}`);
        }
    }
}

/** Root processor for all AWS CLI commands, providing access to service-specific sub-processors. */
export class AwsCommandProcessor extends CliCommandProcessor {
    command = 'aws';
    description = 'AWS cloud resource management';
    /** Every sub-command; the changing ones also need `aws:write`. */
    requiredPermissions = [AwsPermissions.Read];
    processors: ICliCommandProcessor[];

    private readonly configService: AwsConfigService;
    private readonly credentialManager: AwsCredentialManager;

    constructor() {
        super();
        this.configService = new AwsConfigService();
        this.credentialManager = new AwsCredentialManager(this.configService);
        this.processors = [
            new AwsConfigureProcessor(this.configService, this.credentialManager),
            new AwsStatusProcessor(this.credentialManager),
            new AwsS3Processor(this.credentialManager),
            new AwsEc2Processor(this.credentialManager),
            new AwsLambdaProcessor(this.credentialManager),
            new AwsCloudWatchProcessor(this.credentialManager),
            new AwsSnsProcessor(this.credentialManager),
            new AwsSqsProcessor(this.credentialManager),
            new AwsEcsProcessor(this.credentialManager),
            new AwsDynamoDbProcessor(this.credentialManager),
            new AwsIamProcessor(this.credentialManager),
        ];
    }

    /** Returns the credential manager used by all sub-processors. */
    getCredentialManager(): AwsCredentialManager {
        return this.credentialManager;
    }

    /** Returns the configuration service used by all sub-processors. */
    getConfigService(): AwsConfigService {
        return this.configService;
    }

    /** Output v2: the services and sub-commands ({@link writeSubCommands}). */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws', this.description, this.processors);
    }
}
