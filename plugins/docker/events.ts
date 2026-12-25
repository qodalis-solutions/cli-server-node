import { eventFields, type CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the docker plugin publishes (its event catalog entries). */
export const DOCKER_EVENTS: CliEventDeclaration[] = [
    { type: 'docker:operation', description: 'A long-running Docker operation (compose up, pull, ...) changed state', group: 'Docker', audience: { permission: 'docker:read' }, schema: eventFields({ id: 'string', kind: 'string', title: 'string', state: 'string', startedAt: 'string', finishedAt: 'string', progress: 'object', message: 'string', error: 'string', log: 'string', user: 'string', host: 'string', result: 'object' }) },
];
