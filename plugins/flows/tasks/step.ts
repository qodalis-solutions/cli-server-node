import type { FlowStepType } from '@qodalis/cli-server-abstractions';
import type { FlowTasksService } from './service';
import { taskPorts } from './model';

/** The step `human.task` (contract section 7c): creates a task for people and waits for it to be completed. */
export function createTaskStep(tasks: FlowTasksService): FlowStepType {
    return {
        type: 'human.task',
        title: 'Ask a person',
        group: 'People',
        icon: '🙋',
        description: 'Creates a task for people (users, groups or a permission) and waits until one of them completes it; the run leaves by the port of the outcome they choose.',
        ports: (config) => taskPorts(config),
        configSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', title: 'Title', description: 'What the person is asked; a template' },
                description: { type: 'string', format: 'multiline', title: 'Description', description: 'Details, a template' },
                actors: {
                    type: 'object',
                    title: 'Who may act',
                    description: 'users (ids or names), groups (roles of the users plugin) and permission; each text may be a template',
                    properties: { users: { type: 'array', items: { type: 'string' } }, groups: { type: 'array', items: { type: 'string' } }, permission: { type: 'string', format: 'permission' } },
                },
                form: { type: 'array', title: 'Form', description: 'What the person fills in: a parameter list', items: { type: 'object', additionalProperties: true } },
                outcomes: { type: 'array', title: 'Outcomes', description: 'The buttons: name, title, style (default: approve, reject)', items: { type: 'object', additionalProperties: true } },
                due: { type: 'string', format: 'duration', title: 'Due', description: 'After this the task expires and the run leaves by the port timeout (at most 30 days)' },
                remind: { type: 'string', format: 'duration', title: 'Remind after', description: 'A reminder notification to the actors' },
            },
            required: ['title'],
        },
        outputSchema: { type: 'object', properties: { outcome: { type: 'string' }, values: { type: 'object' }, comment: { type: 'string' }, completedBy: { type: 'object' }, completedAt: { type: 'string' } } },
        async execute(ctx) {
            const task = await tasks.createForStep(ctx);
            return { wait: { signal: true, note: { taskId: task.id, title: task.title, actors: task.actors }, ...(task.dueAt ? { until: task.dueAt } : {}) } };
        },
    };
}
