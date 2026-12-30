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
    ECSClient,
    ListClustersCommand,
    DescribeClustersCommand,
    ListServicesCommand,
    DescribeServicesCommand,
    ListTasksCommand,
    DescribeTasksCommand,
} from '@aws-sdk/client-ecs';
import { AwsCredentialManager } from '../services/aws-credential-manager';
import {
    ECS_CLUSTER_TONES,
    ECS_SERVICE_TONES,
    ECS_TASK_TONES,
    errorText,
    getOutputFormat,
    isoDate,
    regionOf,
    withProgress,
    writeError,
    writeList,
    writeSubCommands,
} from '../utils/output-helpers';

/** Sub-processor that lists ECS clusters with their status and task counts. */
class EcsClustersProcessor extends CliCommandProcessor {
    command = 'clusters';
    readOnly = true;
    description = 'List ECS clusters';
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /**
     * Output v2: a table Cluster Name (text), Status (status, {@link ECS_CLUSTER_TONES}), Running Tasks, Pending Tasks
     * (numbers); a row opens `aws ecs services <cluster>`.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const client = this.credentialManager.getClient(ECSClient, regionOf(command));

        try {
            const clusters = await withProgress(out, command, 'Listing ECS clusters ...', async () => {
                const listResponse = await client.send(new ListClustersCommand({}));
                const clusterArns = listResponse.clusterArns ?? [];
                if (clusterArns.length === 0) return [];
                const describeResponse = await client.send(new DescribeClustersCommand({ clusters: clusterArns }));
                return describeResponse.clusters ?? [];
            });

            if (clusters.length === 0) {
                out.info('No ECS clusters found.');
                return 0;
            }

            return writeList(out, command, {
                raw: clusters,
                textRows: clusters.map((cluster) => [
                    cluster.clusterName ?? '(unknown)',
                    cluster.status ?? '(unknown)',
                    String(cluster.runningTasksCount ?? 0),
                    String(cluster.pendingTasksCount ?? 0),
                ]),
                rows: clusters.map((cluster) => [
                    cluster.clusterName ?? null,
                    cluster.status ?? null,
                    cluster.runningTasksCount ?? 0,
                    cluster.pendingTasksCount ?? 0,
                ]),
                columns: [col.text('Cluster Name'), col.status('Status', ECS_CLUSTER_TONES), col.number('Running Tasks'), col.number('Pending Tasks')],
                rowCommand: clusters.map((cluster) => (cluster.clusterName ? `aws ecs services ${cluster.clusterName}` : null)),
            });
        } catch (err: any) {
            return writeError(out, `Failed to list ECS clusters: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that lists ECS services within a specified cluster. */
class EcsServicesProcessor extends CliCommandProcessor {
    command = 'services';
    readOnly = true;
    description = 'List ECS services in a cluster';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /**
     * Output v2: a table Service Name (text), Status (status, {@link ECS_SERVICE_TONES}), Desired, Running, Pending
     * (numbers); an action Tasks -> `aws ecs tasks <cluster>`.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const cluster = getPositionalText(command);
        if (!cluster) {
            return writeError(out, 'Cluster name or ARN is required. Usage: ecs services <cluster>');
        }

        const client = this.credentialManager.getClient(ECSClient, regionOf(command));

        try {
            const services = await withProgress(out, command, `Listing ECS services in ${cluster} ...`, async () => {
                const listResponse = await client.send(new ListServicesCommand({ cluster }));
                const serviceArns = listResponse.serviceArns ?? [];
                if (serviceArns.length === 0) return [];
                const describeResponse = await client.send(new DescribeServicesCommand({ cluster, services: serviceArns }));
                return describeResponse.services ?? [];
            });

            if (services.length === 0) {
                out.info(`No ECS services found in cluster "${cluster}".`);
                return 0;
            }

            writeList(out, command, {
                raw: services,
                textRows: services.map((service) => [
                    service.serviceName ?? '(unknown)',
                    service.status ?? '(unknown)',
                    String(service.desiredCount ?? 0),
                    String(service.runningCount ?? 0),
                    String(service.pendingCount ?? 0),
                ]),
                rows: services.map((service) => [
                    service.serviceName ?? null,
                    service.status ?? null,
                    service.desiredCount ?? 0,
                    service.runningCount ?? 0,
                    service.pendingCount ?? 0,
                ]),
                columns: [col.text('Service Name'), col.status('Status', ECS_SERVICE_TONES), col.number('Desired'), col.number('Running'), col.number('Pending')],
            });
            if (getOutputFormat(command) === 'table') {
                out.actions([{ label: 'Tasks', command: `aws ecs tasks ${cluster}` }]);
            }
            return 0;
        } catch (err: any) {
            return writeError(out, `Failed to list ECS services: ${errorText(err)}`);
        }
    }
}

/** Sub-processor that lists ECS tasks within a specified cluster. */
class EcsTasksProcessor extends CliCommandProcessor {
    command = 'tasks';
    readOnly = true;
    description = 'List ECS tasks in a cluster';
    valueRequired = true;
    parameters = [
        new CliCommandParameterDescriptor('region', 'AWS region override', false, 'string', ['-r']),
        new CliCommandParameterDescriptor('output', 'Output format (table|json|text)', false, 'string', ['-o'], 'table'),
    ];

    constructor(private readonly credentialManager: AwsCredentialManager) {
        super();
    }

    /** Output v2: a table Task ID (code), Status (status, {@link ECS_TASK_TONES}), Definition (text), Started (datetime). */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const cluster = getPositionalText(command);
        if (!cluster) {
            return writeError(out, 'Cluster name or ARN is required. Usage: ecs tasks <cluster>');
        }

        const client = this.credentialManager.getClient(ECSClient, regionOf(command));

        try {
            const tasks = await withProgress(out, command, `Listing ECS tasks in ${cluster} ...`, async () => {
                const listResponse = await client.send(new ListTasksCommand({ cluster }));
                const taskArns = listResponse.taskArns ?? [];
                if (taskArns.length === 0) return [];
                const describeResponse = await client.send(new DescribeTasksCommand({ cluster, tasks: taskArns }));
                return describeResponse.tasks ?? [];
            });

            if (tasks.length === 0) {
                out.info(`No ECS tasks found in cluster "${cluster}".`);
                return 0;
            }

            return writeList(out, command, {
                raw: tasks,
                textRows: tasks.map((task) => [
                    task.taskArn?.split('/').pop() ?? '(unknown)',
                    task.lastStatus ?? '(unknown)',
                    task.taskDefinitionArn?.split('/').pop() ?? '(unknown)',
                    task.startedAt ? task.startedAt.toISOString().slice(0, 19).replace('T', ' ') : '(not started)',
                ]),
                rows: tasks.map((task) => [
                    task.taskArn?.split('/').pop() ?? null,
                    task.lastStatus ?? null,
                    task.taskDefinitionArn?.split('/').pop() ?? null,
                    isoDate(task.startedAt),
                ]),
                columns: [col.code('Task ID'), col.status('Status', ECS_TASK_TONES), col.text('Definition'), col.datetime('Started')],
            });
        } catch (err: any) {
            return writeError(out, `Failed to list ECS tasks: ${errorText(err)}`);
        }
    }
}

/** Parent processor for ECS sub-commands (clusters, services, tasks). */
export class AwsEcsProcessor extends CliCommandProcessor {
    command = 'ecs';
    readOnly = true;
    description = 'AWS ECS operations — clusters, services, tasks';
    processors: ICliCommandProcessor[];

    constructor(credentialManager: AwsCredentialManager) {
        super();
        this.processors = [
            new EcsClustersProcessor(credentialManager),
            new EcsServicesProcessor(credentialManager),
            new EcsTasksProcessor(credentialManager),
        ];
    }

    /** Output v2: the sub-commands. */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        return writeSubCommands(out, 'aws ecs', this.description, this.processors);
    }
}
