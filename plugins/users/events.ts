import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the users plugin publishes (its event catalog entries). */
export const USERS_EVENTS: CliEventDeclaration[] = [
    { type: 'user:created', description: 'A user was created', group: 'Users', permission: 'users:read', sample: { userId: 'u1', username: 'ann' } },
    { type: 'user:updated', description: "A user's profile, password, state or groups changed", group: 'Users', permission: 'users:read', sample: { userId: 'u1', username: 'ann' } },
    { type: 'user:deleted', description: 'A user was deleted', group: 'Users', permission: 'users:read', sample: { userId: 'u1', username: 'ann' } },
    { type: 'group:created', description: 'A group was created', group: 'Users', permission: 'groups:read', sample: { group: 'editors' } },
    { type: 'group:updated', description: 'A group was changed', group: 'Users', permission: 'groups:read', sample: { group: 'editors' } },
    { type: 'group:deleted', description: 'A group was deleted', group: 'Users', permission: 'groups:read', sample: { group: 'editors' } },
    { type: 'token:created', description: 'An API token was created', group: 'Users', permission: 'tokens:read', sample: { tokenId: 't1', name: 'ci', userId: 'u1' } },
    { type: 'token:revoked', description: 'An API token was revoked', group: 'Users', permission: 'tokens:read', sample: { tokenId: 't1', name: 'ci', userId: 'u1' } },
    { type: 'session:opened', description: 'A user signed in', group: 'Users', permission: 'sessions:read', sample: { userId: 'u1', username: 'ann', sessionId: 's1' } },
    { type: 'session:closed', description: 'A session ended (sign-out, expiry or kick)', group: 'Users', permission: 'sessions:read', sample: { userId: 'u1', username: 'ann', sessionId: 's1' } },
];
