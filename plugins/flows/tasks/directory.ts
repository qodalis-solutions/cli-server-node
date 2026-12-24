import type { TaskDirectory } from './service';

/** The groups of an account from the users plugin's service (`users`: its `userStore`), or undefined without that plugin. */
export function usersDirectory(services: { get<T = unknown>(name: string): T | undefined }): TaskDirectory | undefined {
    const users = services.get<{ userStore?: { getUser(idOrName: string): Promise<{ groups?: string[] } | undefined> } }>('users');
    const store = users?.userStore;
    if (!store) return undefined;
    return { groupsOf: async (idOrName) => (await store.getUser(idOrName))?.groups ?? [] };
}
