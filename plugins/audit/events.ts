import { eventFields, type CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the audit plugin publishes (its event catalog entries). */
export const AUDIT_EVENTS: CliEventDeclaration[] = [
    { type: 'audit:recorded', description: 'An entry was written to the audit log', group: 'Audit', audience: { permission: 'audit:read' }, triggers: false, schema: eventFields('id', 'event', 'username', 'details', 'userId', 'actor', 'actorId', 'target', 'properties', 'metadata') },
];
