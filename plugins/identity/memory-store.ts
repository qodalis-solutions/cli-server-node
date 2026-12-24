import { IdentityLink, IdentityLinkConflictError, ICliIdentityStore } from './model';

const key = (provider: string, subject: string) => `${provider}\u0000${subject}`;

/** The default store: links live in memory and are lost on a restart. */
export class InMemoryIdentityStore implements ICliIdentityStore {
    private readonly links = new Map<string, IdentityLink>();

    async find(provider: string, subject: string): Promise<IdentityLink | undefined> {
        const found = [...this.links.values()].find((l) => key(l.provider, l.subject) === key(provider, subject));
        return found ? { ...found } : undefined;
    }

    async listForUser(userId: string): Promise<IdentityLink[]> {
        return [...this.links.values()]
            .filter((l) => l.userId === userId)
            .sort((a, b) => a.createdAt - b.createdAt)
            .map((l) => ({ ...l }));
    }

    async add(link: IdentityLink): Promise<IdentityLink> {
        for (const l of this.links.values()) {
            if (key(l.provider, l.subject) === key(link.provider, link.subject) || (l.userId === link.userId && l.provider === link.provider)) {
                throw new IdentityLinkConflictError();
            }
        }
        this.links.set(link.id, { ...link });
        return { ...link };
    }

    async touch(id: string, login: string | undefined, email: string | undefined, now: number): Promise<void> {
        const link = this.links.get(id);
        if (!link) return;
        if (login !== undefined) link.login = login;
        if (email !== undefined) link.email = email;
        link.lastUsedAt = now;
    }

    async remove(userId: string, provider: string): Promise<boolean> {
        for (const [id, l] of this.links) {
            if (l.userId === userId && l.provider === provider) {
                this.links.delete(id);
                return true;
            }
        }
        return false;
    }

    async unlink(userId: string, provider: string, keepOne: boolean): Promise<'removed' | 'not_linked' | 'last'> {
        // Synchronous from the count to the delete: no other call runs in between
        const mine = [...this.links.values()].filter((l) => l.userId === userId);
        const link = mine.find((l) => l.provider === provider);
        if (!link) return 'not_linked';
        if (keepOne && mine.length <= 1) return 'last';
        this.links.delete(link.id);
        return 'removed';
    }

    async countForUser(userId: string): Promise<number> {
        return [...this.links.values()].filter((l) => l.userId === userId).length;
    }

    async removeAllForUser(userId: string): Promise<void> {
        for (const [id, l] of this.links) if (l.userId === userId) this.links.delete(id);
    }
}
