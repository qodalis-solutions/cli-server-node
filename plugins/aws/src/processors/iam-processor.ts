import {
    CliCommandProcessor,
    CliCommandParameterDescriptor,
    CliProcessCommand,
    col,
    ICliCommandProcessor,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { IAMClient, ListUsersCommand, ListRolesCommand, ListPoliciesCommand } from '@aws-sdk/client-iam';
import { AwsCredentialManager } from '../services/aws-credential-manager';
import { errorText, isoDate, regionOf, withProgress, writeError, writeList, writeSubCommands } from '../utils/output-helpers';

const listParameters = () => [
    new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
    new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
];

/** Sub-processor that lists IAM users. */
class IamUsersProcessor extends CliCommandProcessor {
    command = 'users';
    readOnly = true;
    description = 'List IAM users';
    parameters = listParameters();

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table User Name (text), User ID (code), ARN (code), Created (datetime). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(IAMClient, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Listing IAM users ...', () => client.send(new ListUsersCommand({})));
            const users = response.Users ?? [];

            if (users.length === 0) {
                out.info('No IAM users found.');
                return 0;
            }

            return writeList(out, command, {
                raw: users,
                textRows: users.map((user) => [
                    user.UserName ?? '(unknown)',
                    user.UserId ?? '(unknown)',
                    user.Arn ?? '(unknown)',
                    user.CreateDate ? user.CreateDate.toISOString().slice(0, 10) : '(unknown)',
                ]),
                rows: users.map((user) => [user.UserName ?? null, user.UserId ?? null, user.Arn ?? null, isoDate(user.CreateDate)]),
                columns: [col.text('User Name'), col.code('User ID'), col.code('ARN'), col.datetime('Created')],
            });
        } catch (err: any) {
            return writeError(out, `Failed to list IAM users: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that lists IAM roles. */
class IamRolesProcessor extends CliCommandProcessor {
    command = 'roles';
    readOnly = true;
    description = 'List IAM roles';
    parameters = listParameters();

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Role Name (text), Role ID (code), ARN (code), Created (datetime). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(IAMClient, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Listing IAM roles ...', () => client.send(new ListRolesCommand({})));
            const roles = response.Roles ?? [];

            if (roles.length === 0) {
                out.info('No IAM roles found.');
                return 0;
            }

            return writeList(out, command, {
                raw: roles,
                textRows: roles.map((role) => [
                    role.RoleName ?? '(unknown)',
                    role.RoleId ?? '(unknown)',
                    role.Arn ?? '(unknown)',
                    role.CreateDate ? role.CreateDate.toISOString().slice(0, 10) : '(unknown)',
                ]),
                rows: roles.map((role) => [role.RoleName ?? null, role.RoleId ?? null, role.Arn ?? null, isoDate(role.CreateDate)]),
                columns: [col.text('Role Name'), col.code('Role ID'), col.code('ARN'), col.datetime('Created')],
            });
        } catch (err: any) {
            return writeError(out, `Failed to list IAM roles: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that lists customer-managed IAM policies. */
class IamPoliciesProcessor extends CliCommandProcessor {
    command = 'policies';
    readOnly = true;
    description = 'List IAM policies (local/customer-managed)';
    parameters = listParameters();

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Policy Name (text), ARN (code), Attachments (number). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(IAMClient, regionOf(command));

        try {
            const response = await withProgress(out, command, 'Listing IAM policies ...', () => client.send(new ListPoliciesCommand({ Scope: 'Local' })));
            const policies = response.Policies ?? [];

            if (policies.length === 0) {
                out.info('No IAM policies found.');
                return 0;
            }

            return writeList(out, command, {
                raw: policies,
                textRows: policies.map((policy) => [policy.PolicyName ?? '(unknown)', policy.Arn ?? '(unknown)', String(policy.AttachmentCount ?? 0)]),
                rows: policies.map((policy) => [policy.PolicyName ?? null, policy.Arn ?? null, policy.AttachmentCount ?? 0]),
                columns: [col.text('Policy Name'), col.code('ARN'), col.number('Attachments')],
            });
        } catch (err: any) {
            return writeError(out, `Failed to list IAM policies: ${errorText(err)}`);
        }
    }
}

/** Parent processor for IAM sub-commands (users, roles, policies). */
export class AwsIamProcessor extends CliCommandProcessor {
    command = 'iam';
    readOnly = true;
    description = 'AWS IAM operations — users, roles, policies';
    processors: ICliCommandProcessor[];

    constructor(credentialManager: AwsCredentialManager) {
        super();
        this.processors = [
            new IamUsersProcessor(credentialManager),
            new IamRolesProcessor(credentialManager),
            new IamPoliciesProcessor(credentialManager),
        ];
    }

    /** Output v2: the sub-commands. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws iam', this.description, this.processors);
    }
}
