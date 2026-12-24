import type { PageRequest } from '@qodalis/cli-server-abstractions';
import type { JobDefinition } from './model';

/** A stored runtime job: the definition, its revision (the optimistic-lock counter) and the version it was last saved as. */
export interface JobDefinitionRecord {
    name: string;
    definition: JobDefinition;
    /** Starts at 1; every save adds one. */
    revision: number;
    /** The number of the latest saved version (every save is a version). */
    version: number;
    createdAt: string;
    createdBy: string | null;
    updatedAt: string;
    updatedBy: string | null;
}

export interface JobDefinitionVersionRecord {
    name: string;
    version: number;
    definition: JobDefinition;
    savedAt: string;
    savedBy: string | null;
    note: string | null;
}

export type JobDefinitionVersionRow = Omit<JobDefinitionVersionRecord, 'definition'>;

/**
 * Where the definitions of runtime jobs are kept (a JSON file by default, a database with the `database` setting).
 * Run history is the scheduler's, not the store's.
 */
export interface ICliJobDefinitionStore {
    readonly kind: 'memory' | 'json' | 'sql';
    ready(): Promise<void>;
    /** Every definition, by name. */
    list(): Promise<JobDefinitionRecord[]>;
    get(name: string): Promise<JobDefinitionRecord | undefined>;
    /** False when the name exists. Inserts the first version too. */
    insert(record: JobDefinitionRecord, version: JobDefinitionVersionRecord): Promise<boolean>;
    /**
     * Replaces the record when its revision is `expectedRevision` (the new one is `record.revision`) and adds the version.
     * False on a revision mismatch or when the name is gone.
     */
    update(record: JobDefinitionRecord, expectedRevision: number, version: JobDefinitionVersionRecord): Promise<boolean>;
    /** Deletes the definition and its versions. */
    remove(name: string): Promise<void>;
    /** Newest first. */
    listVersions(name: string, paging: PageRequest): Promise<{ items: JobDefinitionVersionRow[]; total: number }>;
    getVersion(name: string, version: number): Promise<JobDefinitionVersionRecord | undefined>;
    close(): Promise<void>;
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Definitions in memory (the default without a data directory; lost on a restart). */
export class MemoryJobDefinitionStore implements ICliJobDefinitionStore {
    readonly kind: 'memory' | 'json' | 'sql' = 'memory';
    protected records = new Map<string, JobDefinitionRecord>();
    protected versions = new Map<string, JobDefinitionVersionRecord[]>();

    async ready(): Promise<void> {}
    async close(): Promise<void> {}

    /** Called after each change (the JSON store writes its file). */
    protected async changed(): Promise<void> {}

    async list(): Promise<JobDefinitionRecord[]> {
        return [...this.records.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(copy);
    }

    async get(name: string): Promise<JobDefinitionRecord | undefined> {
        const found = this.records.get(name);
        return found ? copy(found) : undefined;
    }

    async insert(record: JobDefinitionRecord, version: JobDefinitionVersionRecord): Promise<boolean> {
        if (this.records.has(record.name)) return false;
        this.records.set(record.name, copy(record));
        this.versions.set(record.name, [copy(version)]);
        await this.changed();
        return true;
    }

    async update(record: JobDefinitionRecord, expectedRevision: number, version: JobDefinitionVersionRecord): Promise<boolean> {
        const current = this.records.get(record.name);
        if (!current || current.revision !== expectedRevision) return false;
        this.records.set(record.name, { ...copy(record), createdAt: current.createdAt, createdBy: current.createdBy });
        this.versions.set(record.name, [...(this.versions.get(record.name) ?? []), copy(version)]);
        await this.changed();
        return true;
    }

    async remove(name: string): Promise<void> {
        this.records.delete(name);
        this.versions.delete(name);
        await this.changed();
    }

    async listVersions(name: string, paging: PageRequest): Promise<{ items: JobDefinitionVersionRow[]; total: number }> {
        const all = [...(this.versions.get(name) ?? [])].sort((a, b) => b.version - a.version);
        return { items: all.slice(paging.skip, paging.skip + paging.size).map(({ definition: _definition, ...row }) => row), total: all.length };
    }

    async getVersion(name: string, version: number): Promise<JobDefinitionVersionRecord | undefined> {
        const found = (this.versions.get(name) ?? []).find((v) => v.version === version);
        return found ? copy(found) : undefined;
    }
}
