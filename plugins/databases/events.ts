import { eventFields, type CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the databases plugin publishes (its event catalog entries). */
export const DATABASES_EVENTS: CliEventDeclaration[] = [
    { type: 'databases:migration-run', description: 'A migration run (up or down) finished', group: 'Databases', audience: { permission: 'databases:read' }, sample: { database: 'main', run: 'r1', direction: 'up', status: 'completed', count: 2 }, schema: eventFields({ database: 'string', run: 'string', direction: 'string', status: 'string', count: 'integer', error: 'string' }) },
];
