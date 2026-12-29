import { readUpgraded, QdConfigConflictError, type DataExplorerSourceRecord, type DataExplorerSourceStore, type IQdConfigStore } from '@qodalis/server-abstractions';
import { checkSourceVersion, storedSourceOf } from './store';

const PROVIDER = 'qd.data-sources';
const SECTION = 'items';
const ITEM_PREFIX = 'item.';

/**
 * Source records in the server's settings store (provider `qd.data-sources`, section `items`): one key `item.<name>` per record holding its JSON.
 * Copies of a server sharing the store share the records.
 */
export class ConfigStoreDataExplorerSourceStore implements DataExplorerSourceStore {
    readonly shared = true;

    constructor(private readonly store: IQdConfigStore) {}

    private static parse(value: unknown): DataExplorerSourceRecord | undefined {
        if (typeof value !== 'string') return undefined;
        try {
            return storedSourceOf(JSON.parse(value));
        } catch {
            return undefined;
        }
    }

    async list(): Promise<DataExplorerSourceRecord[]> {
        const { values } = await readUpgraded(this.store, PROVIDER, SECTION);
        const items: DataExplorerSourceRecord[] = [];
        for (const [key, value] of Object.entries(values)) {
            if (!key.startsWith(ITEM_PREFIX)) continue;
            const record = ConfigStoreDataExplorerSourceStore.parse(value);
            if (record) items.push(record);
        }
        return items;
    }

    async get(name: string): Promise<DataExplorerSourceRecord | undefined> {
        const { values } = await readUpgraded(this.store, PROVIDER, SECTION);
        return ConfigStoreDataExplorerSourceStore.parse(values[`${ITEM_PREFIX}${name}`]);
    }

    private async change(build: (values: Record<string, unknown>) => Record<string, string | null> | undefined): Promise<boolean> {
        for (let attempt = 0; ; attempt++) {
            const section = await readUpgraded(this.store, PROVIDER, SECTION);
            const changes = build(section.values);
            if (!changes) return false;
            try {
                await this.store.write(PROVIDER, SECTION, changes, section.version);
                return true;
            } catch (err) {
                // Another copy wrote another key meanwhile: look again (the version check in `build` still guards the record)
                if (!(err instanceof QdConfigConflictError) || attempt >= 5) throw err;
            }
        }
    }

    async put(record: DataExplorerSourceRecord, expectedVersion?: number): Promise<void> {
        await this.change((values) => {
            checkSourceVersion(record.name, ConfigStoreDataExplorerSourceStore.parse(values[`${ITEM_PREFIX}${record.name}`]), expectedVersion);
            return { [`${ITEM_PREFIX}${record.name}`]: JSON.stringify(record) };
        });
    }

    async delete(name: string): Promise<boolean> {
        return this.change((values) => (`${ITEM_PREFIX}${name}` in values ? { [`${ITEM_PREFIX}${name}`]: null } : undefined));
    }
}
