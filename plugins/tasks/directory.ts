import { hasCliPermission } from '@qodalis/cli-server-abstractions';

/** An account as the tasks plugin needs it: who they are and what they may do (the union of their groups' permissions). */
export interface DirectoryUser {
    id: string;
    name: string;
    disabled: boolean;
    groups: string[];
    permissions: string[];
}

/** What the users plugin knows that tasks need: the groups of an account, every account with its permissions, and the groups that exist. */
export interface TasksDirectory {
    groupsOf(userId: string): Promise<string[]>;
    users(): Promise<DirectoryUser[]>;
    groupNames(): Promise<string[]>;
}

interface UsersService {
    userStore?: { getUser(idOrName: string): Promise<{ groups?: string[] } | undefined>; getUsers(): Promise<Array<{ id: string; name: string; groups?: string[]; disabled?: boolean }>> };
    groupStore?: { getGroups(): Promise<Array<{ name: string; permissions: string[] }>> };
}

/** The directory of the users plugin (the plugin service `users`), or undefined without that plugin. */
export function usersDirectory(services: { get<T = unknown>(name: string): T | undefined }): TasksDirectory | undefined {
    const users = services.get<UsersService>('users');
    const userStore = users?.userStore;
    const groupStore = users?.groupStore;
    if (!userStore || !groupStore) return undefined;
    return {
        groupsOf: async (userId) => (await userStore.getUser(userId))?.groups ?? [],
        users: async () => {
            const permissionsOf = new Map((await groupStore.getGroups()).map((g) => [g.name.toLowerCase(), g.permissions]));
            return (await userStore.getUsers()).map((u) => ({
                id: u.id,
                name: u.name,
                disabled: !!u.disabled,
                groups: u.groups ?? [],
                permissions: [...new Set((u.groups ?? []).flatMap((g) => permissionsOf.get(g.toLowerCase()) ?? []))],
            }));
        },
        groupNames: async () => (await groupStore.getGroups()).map((g) => g.name),
    };
}

/** Whether an account holds a permission (its groups' permissions, `*` wildcards). */
export const userHolds = (user: Pick<DirectoryUser, 'permissions'>, permission: string): boolean => hasCliPermission(user.permissions, permission);
