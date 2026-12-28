import { FlowStepError, hasCliPermission, type FlowStepType } from '@qodalis/cli-server-abstractions';
import { DockerError } from './engine';
import type { DockerCaller, DockerService } from './service';

/** The part of the Docker service the step uses. */
export type DockerFlowService = Pick<DockerService, 'containerAction'>;

const ACTIONS = ['start', 'stop', 'restart'] as const;

/**
 * The flow step `docker.container`, shared with the flows plugin as the service `flows.steps:docker`: starts, stops or restarts a container
 * as the flow, through the plugin's own rules (hidden, protected and locked containers, read-only mode, the audit log).
 */
export function createDockerFlowSteps(service: () => DockerFlowService): FlowStepType[] {
    return [
        {
            type: 'docker.container',
            title: 'Start, stop or restart a container',
            group: 'Docker',
            icon: '🐳',
            description: 'Starts, stops or restarts a container. The plugin\'s rules apply: a protected, locked or hidden container, or a read-only plugin, fail the step.',
            ports: ['out'],
            requiredPermissions: ['docker:manage'],
            configSchema: {
                type: 'object',
                properties: {
                    container: { type: 'string', title: 'Container', description: 'Its name or id', format: 'docker-container', choices: { provider: 'docker.containers', paramsFrom: { host: 'host' }, allowCustom: true } },
                    action: { type: 'string', title: 'Action', enum: [...ACTIONS], default: 'restart' },
                    host: { type: 'string', title: 'Docker host', description: 'A host of the plugin (default: the local one)', choices: { provider: 'docker.hosts' } },
                },
                required: ['container', 'action'],
            },
            outputSchema: { type: 'object', properties: { state: { type: 'string' } } },
            async execute(ctx) {
                const action = String(ctx.config.action ?? '');
                if (!(ACTIONS as readonly string[]).includes(action)) throw new FlowStepError('config_error', `action must be ${ACTIONS.join(', ')}`);
                const permissions = ctx.caller.permissions;
                if (!hasCliPermission(permissions, 'docker:manage')) throw new FlowStepError('permission_denied', 'needs docker:manage');
                const caller: DockerCaller = { name: ctx.caller.userName, signedIn: true, admin: hasCliPermission(permissions, 'docker:admin') };
                const host = typeof ctx.config.host === 'string' && ctx.config.host ? ctx.config.host : undefined;
                try {
                    const result = await service().containerAction(host, String(ctx.config.container ?? ''), action as (typeof ACTIONS)[number], caller);
                    return { port: 'out', output: { state: result.container.state } };
                } catch (err) {
                    if (err instanceof DockerError) throw new FlowStepError(err.status === 403 ? 'permission_denied' : err.status === 404 ? 'config_error' : 'step_error', err.message);
                    throw err;
                }
            },
        },
    ];
}
