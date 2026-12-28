import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import type { ICliGroupStore, ICliUserStore } from './stores/interfaces';

/**
 * The lists forms and filters pick from: `groups` (a setting such as the identity sign-up groups, the flow step `users.notify`) and `users` (the
 * accounts, by id). `users:read` sees them; `config:read` also sees the groups (to fill in a setting that names groups).
 */
export function createUsersChoices(userStore: ICliUserStore, groupStore: ICliGroupStore): CliChoiceRegistration[] {
    return [
        {
            id: 'groups',
            permission: ['users:read', 'config:read'],
            provider: async () =>
                (await groupStore.getGroups())
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((g) => ({ value: g.name, ...(g.description ? { description: g.description } : {}), ...(g.builtIn ? { badge: 'built-in' } : {}) })),
        },
        {
            id: 'users',
            permission: 'users:read',
            provider: async () =>
                (await userStore.getUsers())
                    .filter((u) => !u.disabled)
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((u) => ({ value: u.id, label: u.name, ...(u.email ? { description: u.email } : {}) })),
        },
    ];
}
