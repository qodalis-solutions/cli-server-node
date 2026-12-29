import { readUpgraded } from '@qodalis/server-abstractions';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    QdConfigConflictError,
    QdSecretMountError,
    type QdPluginLogger,
    type QdSecretMountDocument,
    type QdSecretMountMeta,
    type QdSecretMountRecord,
    type IQdConfigStore,
    type IQdSecretMountStore,
} from '@qodalis/server-abstractions';

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function checkVersion(id: string, current: QdSecretMountRecord | undefined, expected: number | undefined): void {
    if (expected !== undefined && (current?.version ?? 0) !== expected) throw new QdSecretMountError('version_conflict', `the mount ${id} was changed meanwhile`);
}

const metaOf = (v: unknown): Record<string, QdSecretMountMeta> => {
    const out: Record<string, QdSecretMountMeta> = {};
    if (isRecord(v)) for (const [k, m] of Object.entries(v)) if (isRecord(m)) out[k] = m as QdSecretMountMeta;
    return out;
};

/**
 * Mounts in a JSON file `{ "format": 1, "items": [...], "meta": { <vault name>: {...} } }` in the data folder: read once, rewritten on every change
 * (temporary file, then rename, mode 0600). It holds the mounts' plain settings and the local dates and descriptions of mounted secrets, never a value
 * that came from a backend. A file that does not parse is moved to `<file>.corrupt-<time>` and the store starts empty.
 */
export class JsonFileSecretMountStore implements IQdSecretMountStore {
    readonly shared = false;
    private doc?: { items: Map<string, QdSecretMountRecord>; meta: Record<string, QdSecretMountMeta> };

    constructor(
        readonly file: string,
        private readonly logger?: QdPluginLogger,
    ) {}

    private read(): NonNullable<JsonFileSecretMountStore['doc']> {
        if (this.doc) return this.doc;
        const doc = { items: new Map<string, QdSecretMountRecord>(), meta: {} as Record<string, QdSecretMountMeta> };
        if (fs.existsSync(this.file)) {
            const text = fs.readFileSync(this.file, 'utf8');
            try {
                const parsed = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
                if (!isRecord(parsed) || (parsed.items !== undefined && !Array.isArray(parsed.items))) throw new Error('not a mounts file');
                for (const item of (parsed.items ?? []) as QdSecretMountRecord[]) if (item && typeof item.id === 'string') doc.items.set(item.id, item);
                doc.meta = metaOf(parsed.meta);
            } catch (err) {
                const aside = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
                fs.renameSync(this.file, aside);
                doc.items.clear();
                doc.meta = {};
                this.logger?.warn(`mounts file ${this.file} is corrupt (${(err as Error).message}); moved to ${path.basename(aside)}, starting empty`);
            }
        }
        this.doc = doc;
        return doc;
    }

    private save(doc: NonNullable<JsonFileSecretMountStore['doc']>): void {
        fs.mkdirSync(path.dirname(path.resolve(this.file)), { recursive: true });
        const temp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(temp, `${JSON.stringify({ format: 1, items: [...doc.items.values()], meta: doc.meta }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(temp, 0o600);
        fs.renameSync(temp, this.file);
        this.doc = doc;
    }

    async load(): Promise<QdSecretMountDocument> {
        const doc = this.read();
        return { items: [...doc.items.values()].map((r) => structuredClone(r)), meta: structuredClone(doc.meta) };
    }

    async putItem(record: QdSecretMountRecord, expectedVersion?: number): Promise<void> {
        const doc = this.read();
        checkVersion(record.id, doc.items.get(record.id), expectedVersion);
        const items = new Map(doc.items);
        items.set(record.id, structuredClone(record));
        this.save({ ...doc, items });
    }

    async deleteItem(id: string): Promise<boolean> {
        const doc = this.read();
        if (!doc.items.has(id)) return false;
        const items = new Map(doc.items);
        items.delete(id);
        this.save({ ...doc, items });
        return true;
    }

    async putMeta(name: string, meta: QdSecretMountMeta | null): Promise<void> {
        const doc = this.read();
        const next = { ...doc.meta };
        if (meta && Object.keys(meta).length) next[name] = structuredClone(meta);
        else delete next[name];
        this.save({ ...doc, meta: next });
    }
}

const PROVIDER = 'qd.secrets';
const SECTION = 'mounts';
const ITEM_PREFIX = 'item.';

/** Mounts in the server's settings store (provider `qd.secrets`, section `mounts`): a key `item.<id>` per mount and the key `meta` (JSON). Copies sharing the store share the mounts. */
export class ConfigStoreSecretMountStore implements IQdSecretMountStore {
    readonly shared = true;

    constructor(private readonly store: IQdConfigStore) {}

    private static parse(value: unknown): QdSecretMountRecord | undefined {
        if (typeof value !== 'string') return undefined;
        try {
            const r = JSON.parse(value) as QdSecretMountRecord;
            return r && typeof r.id === 'string' ? r : undefined;
        } catch {
            return undefined;
        }
    }

    async load(): Promise<QdSecretMountDocument> {
        const { values } = await readUpgraded(this.store, PROVIDER, SECTION);
        const items: QdSecretMountRecord[] = [];
        for (const [key, value] of Object.entries(values)) {
            if (!key.startsWith(ITEM_PREFIX)) continue;
            const record = ConfigStoreSecretMountStore.parse(value);
            if (record) items.push(record);
        }
        let meta: Record<string, QdSecretMountMeta> = {};
        if (typeof values.meta === 'string') {
            try {
                meta = metaOf(JSON.parse(values.meta));
            } catch {
                meta = {};
            }
        }
        return { items, meta };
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
                if (!(err instanceof QdConfigConflictError) || attempt >= 5) throw err;
            }
        }
    }

    async putItem(record: QdSecretMountRecord, expectedVersion?: number): Promise<void> {
        await this.change((values) => {
            checkVersion(record.id, ConfigStoreSecretMountStore.parse(values[`${ITEM_PREFIX}${record.id}`]), expectedVersion);
            return { [`${ITEM_PREFIX}${record.id}`]: JSON.stringify(record) };
        });
    }

    async deleteItem(id: string): Promise<boolean> {
        return this.change((values) => (`${ITEM_PREFIX}${id}` in values ? { [`${ITEM_PREFIX}${id}`]: null } : undefined));
    }

    async putMeta(name: string, meta: QdSecretMountMeta | null): Promise<void> {
        await this.change((values) => {
            let all: Record<string, QdSecretMountMeta> = {};
            if (typeof values.meta === 'string') {
                try {
                    all = metaOf(JSON.parse(values.meta));
                } catch {
                    all = {};
                }
            }
            if (meta && Object.keys(meta).length) all[name] = meta;
            else delete all[name];
            return { meta: JSON.stringify(all) };
        });
    }
}

/** Mounts in memory only (tests, and a host that keeps none). */
export class MemorySecretMountStore implements IQdSecretMountStore {
    readonly shared = false;
    private items = new Map<string, QdSecretMountRecord>();
    private meta: Record<string, QdSecretMountMeta> = {};
    async load(): Promise<QdSecretMountDocument> {
        return { items: [...this.items.values()].map((r) => structuredClone(r)), meta: structuredClone(this.meta) };
    }
    async putItem(record: QdSecretMountRecord, expectedVersion?: number): Promise<void> {
        checkVersion(record.id, this.items.get(record.id), expectedVersion);
        this.items.set(record.id, structuredClone(record));
    }
    async deleteItem(id: string): Promise<boolean> {
        return this.items.delete(id);
    }
    async putMeta(name: string, meta: QdSecretMountMeta | null): Promise<void> {
        if (meta && Object.keys(meta).length) this.meta[name] = structuredClone(meta);
        else delete this.meta[name];
    }
}
