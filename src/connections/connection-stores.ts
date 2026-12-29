import { readUpgraded } from '@qodalis/server-abstractions';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    QdConfigConflictError,
    QdConnectionError,
    type QdConnectionDocument,
    type QdPluginLogger,
    type QdStoredConnection,
    type IQdConfigStore,
    type IQdConnectionStore,
} from '@qodalis/server-abstractions';

function checkVersion(name: string, current: QdStoredConnection | undefined, expectedVersion: number | undefined): void {
    if (expectedVersion !== undefined && (current?.version ?? 0) !== expectedVersion) {
        throw new QdConnectionError('version_conflict', `the connection ${name} was changed meanwhile`);
    }
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const defaultsOf = (v: unknown): Record<string, string> => {
    const out: Record<string, string> = {};
    if (isRecord(v)) for (const [k, n] of Object.entries(v)) if (typeof n === 'string') out[k] = n;
    return out;
};
const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * Records in a JSON file `{ "format": 1, "items": [...], "defaults": { <kind>: <name> }, "upgraded": [...] }`: read once, rewritten on every
 * change (temporary file, then rename, mode 0600). A file that does not parse is moved to `<file>.corrupt-<time>` and the store starts empty.
 */
export class JsonFileConnectionStore implements IQdConnectionStore {
    readonly shared = false;
    private doc?: { items: Map<string, QdStoredConnection>; defaults: Record<string, string>; upgraded: string[] };

    constructor(
        readonly file: string,
        private readonly logger?: QdPluginLogger,
    ) {}

    private read(): NonNullable<JsonFileConnectionStore['doc']> {
        if (this.doc) return this.doc;
        const doc = { items: new Map<string, QdStoredConnection>(), defaults: {} as Record<string, string>, upgraded: [] as string[] };
        if (fs.existsSync(this.file)) {
            const text = fs.readFileSync(this.file, 'utf8');
            try {
                const parsed = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
                if (!isRecord(parsed) || (parsed.items !== undefined && !Array.isArray(parsed.items))) throw new Error('not a connections file');
                for (const item of (parsed.items ?? []) as QdStoredConnection[]) if (item && typeof item.name === 'string') doc.items.set(item.name, item);
                doc.defaults = defaultsOf(parsed.defaults);
                doc.upgraded = idsOf(parsed.upgraded);
            } catch (err) {
                const aside = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
                fs.renameSync(this.file, aside);
                doc.items.clear();
                doc.defaults = {};
                doc.upgraded = [];
                this.logger?.warn(`connections file ${this.file} is corrupt (${(err as Error).message}); moved to ${path.basename(aside)}, starting empty`);
            }
        }
        this.doc = doc;
        return doc;
    }

    private save(doc: NonNullable<JsonFileConnectionStore['doc']>): void {
        fs.mkdirSync(path.dirname(path.resolve(this.file)), { recursive: true });
        const temp = `${this.file}.${process.pid}.tmp`;
        const body = { format: 1, items: [...doc.items.values()], defaults: doc.defaults, upgraded: doc.upgraded };
        fs.writeFileSync(temp, `${JSON.stringify(body, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(temp, 0o600);
        fs.renameSync(temp, this.file);
        this.doc = doc;
    }

    async load(): Promise<QdConnectionDocument> {
        const doc = this.read();
        return { items: [...doc.items.values()].map((r) => structuredClone(r)), defaults: { ...doc.defaults }, upgraded: [...doc.upgraded] };
    }

    async putItem(record: QdStoredConnection, expectedVersion?: number): Promise<void> {
        const doc = this.read();
        checkVersion(record.name, doc.items.get(record.name), expectedVersion);
        const items = new Map(doc.items);
        items.set(record.name, structuredClone(record));
        this.save({ ...doc, items });
    }

    async deleteItem(name: string): Promise<boolean> {
        const doc = this.read();
        if (!doc.items.has(name)) return false;
        const items = new Map(doc.items);
        items.delete(name);
        this.save({ ...doc, items });
        return true;
    }

    async putDefaults(defaults: Record<string, string>): Promise<void> {
        this.save({ ...this.read(), defaults: { ...defaults } });
    }

    async putUpgraded(upgraded: string[]): Promise<void> {
        this.save({ ...this.read(), upgraded: [...upgraded] });
    }
}

const PROVIDER = 'qd.connections';
const SECTION = 'items';
const ITEM_PREFIX = 'item.';

/**
 * Records in the server's settings store (provider `qd.connections`, section `items`): one key `item.<name>` per record holding its JSON, and the
 * keys `defaults` and `upgraded`. Copies of a server sharing the store share the records.
 */
export class ConfigStoreConnectionStore implements IQdConnectionStore {
    readonly shared = true;

    constructor(private readonly store: IQdConfigStore) {}

    private static parse(value: unknown): QdStoredConnection | undefined {
        if (typeof value !== 'string') return undefined;
        try {
            const r = JSON.parse(value) as QdStoredConnection;
            return r && typeof r.name === 'string' ? r : undefined;
        } catch {
            return undefined;
        }
    }

    private static json(value: unknown): unknown {
        if (typeof value !== 'string') return undefined;
        try {
            return JSON.parse(value);
        } catch {
            return undefined;
        }
    }

    async load(): Promise<QdConnectionDocument> {
        const { values } = await readUpgraded(this.store, PROVIDER, SECTION);
        const items: QdStoredConnection[] = [];
        for (const [key, value] of Object.entries(values)) {
            if (!key.startsWith(ITEM_PREFIX)) continue;
            const record = ConfigStoreConnectionStore.parse(value);
            if (record) items.push(record);
        }
        return { items, defaults: defaultsOf(ConfigStoreConnectionStore.json(values.defaults)), upgraded: idsOf(ConfigStoreConnectionStore.json(values.upgraded)) };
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

    async putItem(record: QdStoredConnection, expectedVersion?: number): Promise<void> {
        await this.change((values) => {
            checkVersion(record.name, ConfigStoreConnectionStore.parse(values[`${ITEM_PREFIX}${record.name}`]), expectedVersion);
            return { [`${ITEM_PREFIX}${record.name}`]: JSON.stringify(record) };
        });
    }

    async deleteItem(name: string): Promise<boolean> {
        return this.change((values) => (`${ITEM_PREFIX}${name}` in values ? { [`${ITEM_PREFIX}${name}`]: null } : undefined));
    }

    async putDefaults(defaults: Record<string, string>): Promise<void> {
        await this.change(() => ({ defaults: JSON.stringify(defaults) }));
    }

    async putUpgraded(upgraded: string[]): Promise<void> {
        await this.change(() => ({ upgraded: JSON.stringify(upgraded) }));
    }
}
