import { DataExplorerSourceError, type DataExplorerSourceRecord } from '@qodalis/cli-server-abstractions';

export type { DataExplorerSourceStore } from '@qodalis/cli-server-abstractions';

/** Refuses a write whose expected version is not the stored one (0: the record must not exist). */
export function checkSourceVersion(name: string, current: DataExplorerSourceRecord | undefined, expectedVersion: number | undefined): void {
    if (expectedVersion !== undefined && (current?.version ?? 0) !== expectedVersion) {
        throw new DataExplorerSourceError('version_conflict', `the source ${name} was changed meanwhile`);
    }
}

/** A record read back from a file or the settings store, or undefined when it is not one (a damaged entry is dropped). */
export function storedSourceOf(value: unknown): DataExplorerSourceRecord | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const r = value as Partial<DataExplorerSourceRecord>;
    if (typeof r.name !== 'string' || typeof r.type !== 'string' || typeof r.connection !== 'string') return undefined;
    if (typeof r.version !== 'number' || typeof r.createdAt !== 'string' || typeof r.updatedAt !== 'string') return undefined;
    return { ...(r as DataExplorerSourceRecord), origin: 'stored' };
}
