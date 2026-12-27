import { randomUUID } from 'crypto';
import { compareQueries, copyQuery, matchesFilter } from './store';
import type { DataExplorerSavedQueryStore, SavedQuery, SavedQueryFilter, SavedQueryInput, SavedQueryOwner, SavedQueryUpdate } from './store';

/**
 * Keeps saved queries in memory (lost on a restart). The JSON file store extends it: every change calls `persist`, and a
 * change whose `persist` fails is undone.
 */
export class MemorySavedQueryStore implements DataExplorerSavedQueryStore {
    readonly kind: 'memory' | 'json' = 'memory';
    ready: Promise<void> = Promise.resolve();
    protected readonly items = new Map<string, SavedQuery>();

    /** Writes the current state somewhere (nothing in memory). */
    protected async persist(): Promise<void> {}

    async list(filter: SavedQueryFilter): Promise<{ items: SavedQuery[]; total: number }> {
        await this.ready;
        const all = [...this.items.values()].filter((q) => matchesFilter(q, filter)).sort(compareQueries);
        const skip = (filter.page - 1) * filter.size;
        return { items: all.slice(skip, skip + filter.size).map(copyQuery), total: all.length };
    }

    async get(id: string): Promise<SavedQuery | undefined> {
        await this.ready;
        const found = this.items.get(id);
        return found ? copyQuery(found) : undefined;
    }

    async create(input: SavedQueryInput, owner: SavedQueryOwner): Promise<SavedQuery> {
        await this.ready;
        const now = new Date().toISOString();
        const record: SavedQuery = {
            id: randomUUID(),
            name: input.name,
            description: input.description,
            source: input.source,
            language: input.language,
            query: input.query,
            ...(input.parameters ? { parameters: input.parameters } : {}),
            shared: input.shared,
            ownerId: owner.id,
            ownerName: owner.name,
            createdAt: now,
            updatedAt: now,
            version: 1,
        };
        this.items.set(record.id, record);
        try {
            await this.persist();
        } catch (err) {
            this.items.delete(record.id);
            throw err;
        }
        return copyQuery(record);
    }

    async update(id: string, input: SavedQueryInput, expectedVersion: number): Promise<SavedQueryUpdate> {
        await this.ready;
        const current = this.items.get(id);
        if (!current) return { ok: false, reason: 'missing' };
        if (current.version !== expectedVersion) return { ok: false, reason: 'conflict', current: copyQuery(current) };
        const next: SavedQuery = {
            id: current.id,
            name: input.name,
            description: input.description,
            source: input.source,
            language: input.language,
            query: input.query,
            ...(input.parameters ? { parameters: input.parameters } : {}),
            shared: input.shared,
            ownerId: current.ownerId,
            ownerName: current.ownerName,
            createdAt: current.createdAt,
            updatedAt: new Date().toISOString(),
            version: current.version + 1,
        };
        this.items.set(id, next);
        try {
            await this.persist();
        } catch (err) {
            this.items.set(id, current);
            throw err;
        }
        return { ok: true, query: copyQuery(next) };
    }

    async delete(id: string): Promise<boolean> {
        await this.ready;
        const current = this.items.get(id);
        if (!current) return false;
        this.items.delete(id);
        try {
            await this.persist();
        } catch (err) {
            this.items.set(id, current);
            throw err;
        }
        return true;
    }

    async countByOwner(ownerId: string): Promise<number> {
        await this.ready;
        let n = 0;
        for (const q of this.items.values()) if (q.ownerId === ownerId) n++;
        return n;
    }
}
