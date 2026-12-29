import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import type { ICliApiTokenStore, ICliGroupStore, ICliUserStore } from './stores/interfaces';

/**
 * The lists forms and filters pick from: `groups` (a setting such as the identity sign-up groups, the flow step `users.notify`) and `users` (the
 * accounts, by id). `users:read` sees them; `config:read` also sees the groups (to fill in a setting that names groups).
 */
export function createUsersChoices(userStore: ICliUserStore, groupStore: ICliGroupStore, tokenStore?: ICliApiTokenStore): CliChoiceRegistration[] {
    const tokens: CliChoiceRegistration[] = tokenStore
        ? [
              {
                  // The API tokens a person may name in a rule: all of them for `users:read`, else their own. Never the token itself.
                  id: 'tokens',
                  permission: ['users:read', 'secrets:admin', 'secrets:write'],
                  provider: async ({ caller }) => {
                      const all = caller?.hasPermission('users:read') !== false;
                      const mine = caller?.caller?.userId;
                      const users = new Map((await userStore.getUsers()).map((u) => [u.id, u.name]));
                      return (await tokenStore.getTokens(all ? undefined : (mine ?? '')))
                          .filter((t) => all || (mine !== undefined && t.userId === mine))
                          .sort((a, b) => a.name.localeCompare(b.name))
                          .map((t) => ({ value: t.id, label: t.name, ...(users.get(t.userId) ? { description: users.get(t.userId) } : {}) }));
                  },
              },
          ]
        : [];
    return [
        ...tokens,
        {
            id: 'groups',
            permission: ['users:read', 'config:read'],
            provider: async () =>
                (await groupStore.getGroups())
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((g) => ({ value: g.name, label: g.name, ...(g.description ? { description: g.description } : {}), ...(g.builtIn ? { badge: 'built-in' } : {}) })),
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
