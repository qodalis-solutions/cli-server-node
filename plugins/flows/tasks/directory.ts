import type { TaskDirectory } from './service';

interface DirectoryUser {
    id: string;
    name: string;
    groups?: string[];
    disabled?: boolean;
}

/** The groups of an account and the people of users and groups, from the users plugin's service (`users`: its `userStore`), or undefined without that plugin. */
export function usersDirectory(services: { get<T = unknown>(name: string): T | undefined }): TaskDirectory | undefined {
    const users = services.get<{ userStore?: { getUser(idOrName: string): Promise<{ groups?: string[] } | undefined>; getUsers(): Promise<DirectoryUser[]> } }>('users');
    const store = users?.userStore;
    if (!store) return undefined;
    return {
        groupsOf: async (idOrName) => (await store.getUser(idOrName))?.groups ?? [],
        resolvePeople: async (names, groups) => {
            const all = (await store.getUsers()).filter((u) => !u.disabled);
            const wanted = new Set<string>();
            for (const name of names) {
                const user = all.find((u) => u.id === name || u.name.toLowerCase() === name.toLowerCase());
                if (user) wanted.add(user.id);
            }
            const lower = new Set(groups.map((g) => g.toLowerCase()));
            if (lower.size) for (const u of all) if ((u.groups ?? []).some((g) => lower.has(g.toLowerCase()))) wanted.add(u.id);
            return [...wanted];
        },
    };
}
