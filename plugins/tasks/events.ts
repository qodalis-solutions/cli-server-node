import { eventFields, type CliEventDeclaration } from '@qodalis/cli-server-abstractions';

const FIELDS = eventFields({
    projectId: 'string',
    projectKey: 'string',
    ref: 'string',
    taskId: 'string',
    actor: 'object',
    version: 'integer',
    fromStatusId: 'string',
    toStatusId: 'string',
    fromCategory: 'string',
    toCategory: 'string',
    fields: { type: 'array', description: 'The names of the fields that changed, never their values' },
    commentId: 'string',
    commentAction: 'string',
});

const SAMPLE = { projectId: 'p1', projectKey: 'RB', ref: 'RB-42', taskId: 't1', actor: { id: 'u1', name: 'ann' }, version: 3 };

/**
 * The events the tasks plugin publishes (its event catalog entries; source `tasks`). The audience is declared `authenticated` and every
 * publish narrows it to the accounts that can see the project (a list of user ids per event), so a person outside a private project
 * never receives its events.
 */
export const TASKS_EVENTS: CliEventDeclaration[] = [
    { type: 'task:created', description: 'A task was created', group: 'Tasks', audience: 'authenticated', sample: SAMPLE, schema: FIELDS },
    { type: 'task:updated', description: 'A task was changed (the names of the fields, not their values)', group: 'Tasks', audience: 'authenticated', sample: { ...SAMPLE, fields: ['title', 'priority'] }, schema: FIELDS },
    { type: 'task:moved', description: 'A task changed status or place on the board (every status change is a move: the move route, an update, a bulk change, a status deleted with its tasks moved)', group: 'Tasks', audience: 'authenticated', sample: { ...SAMPLE, fields: ['status'], fromStatusId: 's1', toStatusId: 's2', fromCategory: 'todo', toCategory: 'active' }, schema: FIELDS },
    { type: 'task:deleted', description: 'A task was deleted', group: 'Tasks', audience: 'authenticated', sample: SAMPLE, schema: FIELDS },
    { type: 'task:commented', description: 'A comment was added, edited or deleted on a task', group: 'Tasks', audience: 'authenticated', sample: SAMPLE, schema: FIELDS },
    { type: 'task:mentions-read', description: 'A person read their unread mentions (their My work count changed); sent to that person only', group: 'Tasks', audience: 'authenticated', sample: { actor: { id: 'u1', name: 'ann' }, marked: 3 }, schema: eventFields({ actor: 'object', marked: 'integer' }) },
    { type: 'task:project-changed', description: 'A project, its members, workflow or labels changed', group: 'Tasks', audience: 'authenticated', sample: { projectId: 'p1', projectKey: 'RB', actor: { id: 'u1', name: 'ann' }, version: 2, fields: ['members'] }, schema: FIELDS },
];
