import { eventFields, type CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the messaging plugin publishes (its event catalog entries). */
export const MESSAGING_EVENTS: CliEventDeclaration[] = [
    { type: 'messaging:status', description: 'A message changed status (queued, sent, delivered, bounced, ...)', group: 'Messaging', audience: { permission: 'messaging:read' }, sample: { id: 'm1', channel: 'email', status: 'sent' }, schema: eventFields({ id: 'string', channel: 'string', status: 'string' }) },
    { type: 'messaging:providers-changed', description: 'A stored provider was created, changed or deleted: every copy reads the providers again (the one-minute reload stays as the safety net)', group: 'Messaging', audience: 'internal', triggers: false, history: false, sample: { id: 'smtp' }, schema: eventFields({ id: 'string' }) },
];
