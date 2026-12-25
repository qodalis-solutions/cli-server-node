import { eventFields, type CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the users plugin publishes (its event catalog entries). */
export const USERS_EVENTS: CliEventDeclaration[] = [
    { type: 'user:created', description: 'A user was created', group: 'Users', audience: { permission: 'users:read' }, sample: { userId: 'u1', username: 'ann' }, schema: eventFields({ userId: 'string', username: 'string', actor: 'string' }) },
    { type: 'user:updated', description: "A user's profile, password, state or groups changed", group: 'Users', audience: { permission: 'users:read' }, sample: { userId: 'u1', username: 'ann' }, schema: eventFields({ userId: 'string', username: 'string', actor: 'string' }) },
    { type: 'user:deleted', description: 'A user was deleted', group: 'Users', audience: { permission: 'users:read' }, sample: { userId: 'u1', username: 'ann' }, schema: eventFields({ userId: 'string', username: 'string', actor: 'string' }) },
    { type: 'group:created', description: 'A group was created', group: 'Users', audience: { permission: 'groups:read' }, sample: { group: 'editors' }, schema: eventFields({ group: 'string', actor: 'string' }) },
    { type: 'group:updated', description: 'A group was changed', group: 'Users', audience: { permission: 'groups:read' }, sample: { group: 'editors' }, schema: eventFields({ group: 'string', actor: 'string' }) },
    { type: 'group:deleted', description: 'A group was deleted', group: 'Users', audience: { permission: 'groups:read' }, sample: { group: 'editors' }, schema: eventFields({ group: 'string', actor: 'string' }) },
    { type: 'token:created', description: 'An API token was created', group: 'Users', audience: { permission: 'tokens:read', user: true }, sample: { tokenId: 't1', name: 'ci', userId: 'u1' }, schema: eventFields({ tokenId: 'string', name: 'string', userId: 'string', actor: 'string' }) },
    { type: 'token:revoked', description: 'An API token was revoked', group: 'Users', audience: { permission: 'tokens:read', user: true }, sample: { tokenId: 't1', name: 'ci', userId: 'u1' }, schema: eventFields({ tokenId: 'string', name: 'string', userId: 'string', actor: 'string' }) },
    { type: 'session:opened', description: 'A user signed in', group: 'Users', audience: { permission: 'sessions:read' }, sample: { userId: 'u1', username: 'ann', sessionId: 's1' }, schema: eventFields({ userId: 'string', username: 'string', sessionId: 'string' }) },
    { type: 'session:closed', description: 'A session ended (sign-out, expiry or kick)', group: 'Users', audience: { permission: 'sessions:read' }, sample: { userId: 'u1', username: 'ann', sessionId: 's1' }, schema: eventFields({ userId: 'string', username: 'string', sessionId: 'string' }) },
    { type: 'session-kicked', description: "A user's session was revoked: that user's sockets are told and closed", group: 'Users', audience: { user: true }, triggers: false, schema: eventFields({ data: 'object' }), sample: { data: { sessionId: 's1', reason: 'revoked' } } },
];
