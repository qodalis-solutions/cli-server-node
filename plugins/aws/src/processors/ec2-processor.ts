import { AwsPermissions } from '../permissions';
import {
    CliCommandProcessor,
    CliCommandParameterDescriptor,
    CliProcessCommand,
    col,
    getPositionalText,
    ICliCommandProcessor,
    type CliOutputAction,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import {
    EC2Client,
    DescribeInstancesCommand,
    StartInstancesCommand,
    StopInstancesCommand,
    RebootInstancesCommand,
    DescribeSecurityGroupsCommand,
} from '@aws-sdk/client-ec2';
import { AwsCredentialManager } from '../services/aws-credential-manager';
import {
    confirmDestructive,
    EC2_STATE_TONES,
    errorText,
    isDryRun,
    isoDate,
    regionOf,
    withProgress,
    writeError,
    writeList,
    writeSubCommands,
    yesParameter,
} from '../utils/output-helpers';

/** Sub-processor that lists all EC2 instances. */
class Ec2ListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    description = 'List all EC2 instances';
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /**
     * Output v2: a table Instance ID (code), Name (text), State (status, {@link EC2_STATE_TONES}), Type (text),
     * Public IP (text); a row opens `aws ec2 describe <id>`.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(EC2Client, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Listing instances ...', () => client.send(new DescribeInstancesCommand({})));
            const instances = (response.Reservations ?? []).flatMap((r) => r.Instances ?? []);

            if (instances.length === 0) {
                out.info('No instances found.');
                return 0;
            }

            const nameOf = (inst: (typeof instances)[number]) => inst.Tags?.find((t) => t.Key === 'Name')?.Value;
            return writeList(out, command, {
                raw: instances,
                textRows: instances.map((inst) => [
                    inst.InstanceId ?? '(unknown)',
                    nameOf(inst) ?? '(none)',
                    inst.State?.Name ?? '(unknown)',
                    inst.InstanceType ?? '(unknown)',
                    inst.PublicIpAddress ?? '(none)',
                ]),
                rows: instances.map((inst) => [
                    inst.InstanceId ?? null,
                    nameOf(inst) ?? null,
                    inst.State?.Name ?? null,
                    inst.InstanceType ?? null,
                    inst.PublicIpAddress ?? null,
                ]),
                columns: [col.code('Instance ID'), col.text('Name'), col.status('State', EC2_STATE_TONES), col.text('Type'), col.text('Public IP')],
                rowCommand: instances.map((inst) => (inst.InstanceId ? `aws ec2 describe ${inst.InstanceId}` : null)),
            });
        } catch (err: any) {
            return writeError(out, `Failed to list instances: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that describes a single EC2 instance in detail. */
class Ec2DescribeProcessor extends CliCommandProcessor {
    command = 'describe';
    readOnly = true;
    description = 'Describe an EC2 instance';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /**
     * Output v2: a heading (the Name tag, or the id), a key-value Instance ID, Name, State (status), Type,
     * Availability Zone, Public IP, Private IP, Launch Time (datetime), Security Groups; actions Start (stopped),
     * Stop and Reboot (running).
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const instanceId = getPositionalText(command);
        if (!instanceId) {
            return writeError(out, 'Instance ID is required. Usage: ec2 describe <instance-id>');
        }

        const client = this.credentialManager.getClient(EC2Client, regionOf(command));

        try {
            const response = await withProgress(out, command, `Describing instance ${instanceId} ...`, () =>
                client.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] })),
            );
            const instances = (response.Reservations ?? []).flatMap((r) => r.Instances ?? []);

            if (instances.length === 0) {
                return writeError(out, `Instance "${instanceId}" not found.`);
            }

            const inst = instances[0];
            const name = inst.Tags?.find((t) => t.Key === 'Name')?.Value;
            const sgList = (inst.SecurityGroups ?? []).map((sg) => `${sg.GroupId} (${sg.GroupName})`).join(', ') || '(none)';
            const state = inst.State?.Name;

            out.heading(name ?? inst.InstanceId ?? instanceId, { icon: 'server' });
            out.keyValue([
                { key: 'Instance ID', value: inst.InstanceId ?? '(unknown)' },
                { key: 'Name', value: name ?? '(none)' },
                { key: 'State', value: state ?? null, type: 'status', tones: EC2_STATE_TONES },
                { key: 'Type', value: inst.InstanceType ?? '(unknown)' },
                { key: 'Availability Zone', value: inst.Placement?.AvailabilityZone ?? '(unknown)' },
                { key: 'Public IP', value: inst.PublicIpAddress ?? '(none)' },
                { key: 'Private IP', value: inst.PrivateIpAddress ?? '(none)' },
                { key: 'Launch Time', value: isoDate(inst.LaunchTime), type: 'datetime' },
                { key: 'Security Groups', value: sgList },
            ]);

            const id = inst.InstanceId ?? instanceId;
            const actions: CliOutputAction[] = [];
            if (state === 'stopped') actions.push({ label: 'Start', command: `aws ec2 start ${id}` });
            if (state === 'running') {
                actions.push({ label: 'Stop', command: `aws ec2 stop ${id}`, tone: 'error' });
                actions.push({ label: 'Reboot', command: `aws ec2 reboot ${id}` });
            }
            if (actions.length) out.actions(actions);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to describe instance: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that starts an EC2 instance. */
class Ec2StartProcessor extends CliCommandProcessor {
    command = 'start';
    requiredPermissions = [AwsPermissions.Write];
    description = 'Start an EC2 instance';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a progress, a success text. Not destructive: no confirm. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const instanceId = getPositionalText(command);
        if (!instanceId) {
            return writeError(out, 'Instance ID is required. Usage: ec2 start <instance-id>');
        }

        const client = this.credentialManager.getClient(EC2Client, regionOf(command));

        try {
            await withProgress(out, command, `Starting instance ${instanceId} ...`, () => client.send(new StartInstancesCommand({ InstanceIds: [instanceId] })));
            out.success(`Starting instance ${instanceId}... done`);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to start instance: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that stops an EC2 instance, with optional dry-run support. */
class Ec2StopProcessor extends CliCommandProcessor {
    command = 'stop';
    destructive = true;
    requiredPermissions = [AwsPermissions.Write];
    description = 'Stop an EC2 instance';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('dry-run', 'Preview without stopping', false, 'boolean'),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        yesParameter('Stop without asking'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: `--dry-run` a warning; otherwise asks `Stop instance <id>?` (flag `yes`), a progress, a success text. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const instanceId = getPositionalText(command);
        if (!instanceId) {
            return writeError(out, 'Instance ID is required. Usage: ec2 stop <instance-id>');
        }

        if (isDryRun(command)) {
            out.warning(`[DRY RUN] Would stop instance ${instanceId}`);
            return 0;
        }

        if (!(await confirmDestructive(command, out, `Stop instance ${instanceId}?`))) {
            out.info('Not stopped.');
            return 0;
        }

        const client = this.credentialManager.getClient(EC2Client, regionOf(command));

        try {
            await withProgress(out, command, `Stopping instance ${instanceId} ...`, () => client.send(new StopInstancesCommand({ InstanceIds: [instanceId] })));
            out.success(`Stopping instance ${instanceId}... done`);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to stop instance: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that reboots an EC2 instance, with optional dry-run support. */
class Ec2RebootProcessor extends CliCommandProcessor {
    command = 'reboot';
    destructive = true;
    requiredPermissions = [AwsPermissions.Write];
    description = 'Reboot an EC2 instance';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('dry-run', 'Preview without rebooting', false, 'boolean'),
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: `--dry-run` a warning; otherwise a progress, a success text. Not destructive: no confirm. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const instanceId = getPositionalText(command);
        if (!instanceId) {
            return writeError(out, 'Instance ID is required. Usage: ec2 reboot <instance-id>');
        }

        if (isDryRun(command)) {
            out.warning(`[DRY RUN] Would reboot instance ${instanceId}`);
            return 0;
        }

        const client = this.credentialManager.getClient(EC2Client, regionOf(command));

        try {
            await withProgress(out, command, `Rebooting instance ${instanceId} ...`, () => client.send(new RebootInstancesCommand({ InstanceIds: [instanceId] })));
            out.success(`Rebooting instance ${instanceId}... done`);
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to reboot instance: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that lists all EC2 security groups. */
class Ec2SgListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    description = 'List all security groups';
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Group ID (code), Group Name (text), VPC ID (code), Description (text). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(EC2Client, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Listing security groups ...', () => client.send(new DescribeSecurityGroupsCommand({})));
            const groups = response.SecurityGroups ?? [];

            if (groups.length === 0) {
                out.info('No security groups found.');
                return 0;
            }

            return writeList(out, command, {
                raw: groups,
                textRows: groups.map((sg) => [sg.GroupId ?? '(unknown)', sg.GroupName ?? '(unknown)', sg.VpcId ?? '(none)', sg.Description ?? '(none)']),
                rows: groups.map((sg) => [sg.GroupId ?? null, sg.GroupName ?? null, sg.VpcId ?? null, sg.Description ?? null]),
                columns: [col.code('Group ID'), col.text('Group Name'), col.code('VPC ID'), col.text('Description')],
            });
        } catch (err: any) {
            return writeError(out, `Failed to list security groups: ${errorText(err)}`);
        }
    }
}

/** Parent processor for EC2 security group sub-commands. */
class Ec2SgProcessor extends CliCommandProcessor {
    command = 'sg';
    description = 'EC2 security group operations';
    processors: ICliCommandProcessor[];

    constructor(credentialManager: AwsCredentialManager) {
        super();
        this.processors = [new Ec2SgListProcessor(credentialManager)];
    }

    /** Output v2: the sub-commands. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws ec2 sg', this.description, this.processors);
    }
}

/** Parent processor for all EC2 sub-commands (list, describe, start, stop, reboot, sg). */
export class AwsEc2Processor extends CliCommandProcessor {
    command = 'ec2';
    description = 'Amazon EC2 operations — manage instances and security groups';
    processors: ICliCommandProcessor[];

    constructor(credentialManager: AwsCredentialManager) {
        super();
        this.processors = [
            new Ec2ListProcessor(credentialManager),
            new Ec2DescribeProcessor(credentialManager),
            new Ec2StartProcessor(credentialManager),
            new Ec2StopProcessor(credentialManager),
            new Ec2RebootProcessor(credentialManager),
            new Ec2SgProcessor(credentialManager),
        ];
    }

    /** Output v2: the sub-commands. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws ec2', this.description, this.processors);
    }
}
