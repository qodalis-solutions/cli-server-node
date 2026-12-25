import { eventFields, type CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the audit plugin publishes (its event catalog entries). */
export const AUDIT_EVENTS: CliEventDeclaration[] = [
    { type: 'audit:recorded', description: 'An entry was written to the audit log', group: 'Audit', audience: { permission: 'audit:read' }, triggers: false, schema: eventFields({ id: 'string', event: 'string', username: 'string', details: 'string', userId: 'string', actor: 'string', actorId: 'string', target: 'string', properties: 'object', metadata: 'object' }) },
];
