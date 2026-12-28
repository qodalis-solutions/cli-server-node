import { FlowStepError, actorsEmpty, hasCliPermission, validateActors, type FlowActors, type FlowStepType, type ICliNotifications } from '@qodalis/cli-server-abstractions';
import type { ICliGroupStore, ICliUserStore } from './stores/interfaces';

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * The flow step `users.notify`, shared with the flows plugin as the service `flows.steps:users`: tells people through the server's
 * notifications. The people are the actors of section 7c: named users (id or name), the members of groups (as of now) and, for a
 * permission, everyone who holds it through a group. One notification per flow step: a second run updates it for the people it names.
 */
export function createUsersFlowSteps(userStore: () => ICliUserStore, groupStore: () => ICliGroupStore, notifications: () => ICliNotifications | undefined): FlowStepType[] {
    return [
        {
            type: 'users.notify',
            title: 'Notify a user or a group',
            group: 'Users',
            icon: '🔔',
            description: 'Sends a notification to the named users, the members of the named groups and the holders of a permission (resolved when the step runs). Only they see it in the Console.',
            ports: ['out'],
            requiredPermissions: ['users:read'],
            configSchema: {
                type: 'object',
                properties: {
                    actors: {
                        type: 'object',
                        title: 'Who',
                        description: 'users (ids or names), groups and permission',
                        properties: {
                            users: { type: 'array', items: { type: 'string' }, choices: { provider: 'users', allowCustom: true } },
                            groups: { type: 'array', items: { type: 'string' }, choices: { provider: 'groups' } },
                            permission: { type: 'string', format: 'permission', choices: { provider: 'permissions', allowCustom: true } },
                        },
                    },
                    title: { type: 'string', title: 'Title' },
                    message: { type: 'string', title: 'Message', format: 'multiline' },
                    link: { type: 'string', title: 'Link', description: 'A Console path or an http(s) URL' },
                },
                required: ['actors', 'title'],
            },
            outputSchema: { type: 'object', properties: { count: { type: 'integer' } } },
            async execute(ctx) {
                if (!hasCliPermission(ctx.caller.permissions, 'users:read')) throw new FlowStepError('permission_denied', 'needs users:read');
                const service = notifications();
                if (!service) throw new FlowStepError('step_unavailable', 'the server has no notifications service');
                const given = ctx.config.actors;
                if (!isObject(given) || actorsEmpty(given as FlowActors) || validateActors(given, 'actors').length) throw new FlowStepError('config_error', 'actors must name users, groups or a permission');
                const actors = given as FlowActors;
                const wanted = new Set<string>();
                const users = (await userStore().getUsers()).filter((u) => !(u as { disabled?: boolean }).disabled);
                const byName = (name: string) => users.find((u) => u.id === name || u.name.toLowerCase() === name.toLowerCase());
                for (const name of actors.users ?? []) {
                    const user = byName(name);
                    if (user) wanted.add(user.id);
                }
                const groups = new Set((actors.groups ?? []).map((g) => g.toLowerCase()));
                if (groups.size) for (const u of users) if ((u.groups ?? []).some((g) => groups.has(g.toLowerCase()))) wanted.add(u.id);
                if (actors.permission) {
                    const holding = new Set((await groupStore().getGroups()).filter((g) => hasCliPermission(g.permissions, actors.permission!)).map((g) => g.name.toLowerCase()));
                    for (const u of users) if ((u.groups ?? []).some((g) => holding.has(g.toLowerCase()))) wanted.add(u.id);
                }
                const title = String(ctx.config.title ?? '');
                const message = String(ctx.config.message ?? '');
                const link = typeof ctx.config.link === 'string' && ctx.config.link ? ctx.config.link : undefined;
                const base = { kind: 'flows.notify', severity: 'info' as const, title: title.slice(0, 200), message: message.slice(0, 2000), ...(link ? { link } : {}), data: { flowId: ctx.flow.id, flowName: ctx.flow.name, runId: ctx.runId, nodeId: ctx.nodeId } };
                const key = `flows:${ctx.flow.id}:${ctx.nodeId}`;
                if (wanted.size === 0) return { port: 'out', output: { count: 0 } };
                try {
                    service.notify({ ...base, key: `${key}`, audienceUsers: [...wanted] });
                } catch (err) {
                    throw new FlowStepError('step_error', err instanceof Error ? err.message : String(err));
                }
                return { port: 'out', output: { count: wanted.size } };
            },
        },
    ];
}
