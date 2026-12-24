import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the docker plugin publishes (its event catalog entries). */
export const DOCKER_EVENTS: CliEventDeclaration[] = [
    { type: 'docker:operation', description: 'A long-running Docker operation (compose up, pull, ...) changed state', group: 'Docker', permission: 'docker:read' },
];
