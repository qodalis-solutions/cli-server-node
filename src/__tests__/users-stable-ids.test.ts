/** An account can get an id of the host's choosing, so a host that keeps records by account id outside the users store (the demo's tasks) survives a restart. */
import { describe, expect, it } from 'vitest';
import { CliUsersBuilder, InMemoryUserStore } from '../../plugins/users/index';

const idOf = (name: string) => `id-of-${name.toLowerCase()}`;

describe('stable account ids', () => {
    it('the store gives each new account the id the host asks for, and a random UUID when it does not', async () => {
        const stable = new InMemoryUserStore({ newId: (d) => idOf(d.name) });
        const ann = await stable.createUser({ name: 'Ann', email: 'ann@x.test' });
        expect(ann.id).toBe('id-of-ann');
        expect((await stable.getUser('id-of-ann'))?.name).toBe('Ann');
        expect((await new InMemoryUserStore().createUser({ name: 'bob', email: 'bob@x.test' })).id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('root and the seeded people have the same ids after a restart (a second plugin on a new store)', async () => {
        const start = async () => {
            const plugin = new CliUsersBuilder().setUserStore(new InMemoryUserStore({ newId: (d) => idOf(d.name) })).setDefaultAdminPassword('a-long-enough-password').setConsoleDir(false).build();
            await plugin.ready;
            const root = await plugin.userStore.getUser('root');
            plugin.dispose();
            return root?.id;
        };
        const first = await start();
        expect(first).toBe('id-of-root');
        expect(await start()).toBe(first);
    });
});
