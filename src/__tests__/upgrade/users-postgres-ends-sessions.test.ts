import { describe, expect, it } from 'vitest';
import { createPostgresUsersStores } from '@qodalis/server-plugin-users-postgres';

describe('users-postgres on the first start after 3.0.0', () => {
    it('declares its tables, and the sessions and API tokens as the ones that end with 3.0.0 (emptied when renamed)', async () => {
        const stores = createPostgresUsersStores('postgres://nobody@127.0.0.1:1/none');
        try {
            const source = stores.migrationSource;
            expect(source.tables).toEqual(expect.arrayContaining(['QdUsers', 'QdGroups', 'QdSessions', 'QdApiTokens', 'QdIdentities']));
            expect(source.clearedOnRename).toEqual(['QdSessions', 'QdApiTokens']);
        } finally {
            await stores.close();
        }
    });
});
