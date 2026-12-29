import { readUpgraded } from '@qodalis/server-abstractions';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    QdConfigConflictError,
    SecretConflictError,
    secretKey,
    type QdSecretFolderRecord,
    type QdPluginLogger,
    type QdSecretRecord,
    type IQdConfigStore,
    type IQdSecretStore,
} from '@qodalis/server-abstractions';

export { SecretConflictError };

/** The key a record is stored under. */
const keyOf = (record: QdSecretRecord): string => secretKey(record.name, record.environment);

function checkVersion(name: string, current: QdSecretRecord | undefined, expectedVersion: number | undefined): void {
    if (expectedVersion !== undefined && (current?.version ?? 0) !== expectedVersion) throw new SecretConflictError(name);
}

/**
 * Records in a JSON file `{ "format": 1, "items": [...] }`: read once, rewritten on every change (temporary file, then
 * rename, mode 0600). A file that does not parse is moved to `<file>.corrupt-<time>` and the store starts empty.
 */
export class JsonFileSecretStore implements IQdSecretStore {
    readonly shared = false;
    private items?: Map<string, QdSecretRecord>;
    private folders?: Map<string, QdSecretFolderRecord>;

    constructor(
        readonly file: string,
        private readonly logger?: QdPluginLogger,
    ) {}

    private load(): Map<string, QdSecretRecord> {
        if (this.items) return this.items;
        const items = new Map<string, QdSecretRecord>();
        const folders = new Map<string, QdSecretFolderRecord>();
        if (fs.existsSync(this.file)) {
            const text = fs.readFileSync(this.file, 'utf8');
            try {
                const parsed = text.trim() ? (JSON.parse(text) as { items?: unknown; folders?: unknown }) : {};
                if (!parsed || typeof parsed !== 'object' || (parsed.items !== undefined && !Array.isArray(parsed.items)) || (parsed.folders !== undefined && !Array.isArray(parsed.folders))) throw new Error('not a secrets file');
                for (const item of (parsed.items ?? []) as QdSecretRecord[]) {
                    if (item && typeof item.name === 'string') items.set(keyOf(item), item);
                }
                for (const folder of (parsed.folders ?? []) as QdSecretFolderRecord[]) {
                    if (folder && typeof folder.path === 'string') folders.set(folder.path, folder);
                }
            } catch (err) {
                const aside = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
                fs.renameSync(this.file, aside);
                items.clear();
                folders.clear();
                this.logger?.warn(`secrets file ${this.file} is corrupt (${(err as Error).message}); moved to ${path.basename(aside)}, starting empty`);
            }
        }
        this.items = items;
        this.folders = folders;
        return items;
    }

    private save(items: Map<string, QdSecretRecord>, folders: Map<string, QdSecretFolderRecord> = this.folders ?? new Map()): void {
        fs.mkdirSync(path.dirname(path.resolve(this.file)), { recursive: true });
        const temp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(temp, `${JSON.stringify({ format: 1, items: [...items.values()], ...(folders.size ? { folders: [...folders.values()] } : {}) }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(temp, 0o600);
        fs.renameSync(temp, this.file);
    }

    async list(): Promise<QdSecretRecord[]> {
        return [...this.load().values()].map((r) => ({ ...r }));
    }

    async get(key: string): Promise<QdSecretRecord | undefined> {
        const r = this.load().get(key);
        return r ? { ...r } : undefined;
    }

    async put(record: QdSecretRecord, expectedVersion?: number): Promise<void> {
        const items = this.load();
        const key = keyOf(record);
        checkVersion(key, items.get(key), expectedVersion);
        const next = new Map(items);
        next.set(key, { ...record });
        this.save(next);
        this.items = next;
    }

    async delete(key: string): Promise<boolean> {
        const items = this.load();
        if (!items.has(key)) return false;
        const next = new Map(items);
        next.delete(key);
        this.save(next);
        this.items = next;
        return true;
    }

    async listFolders(): Promise<QdSecretFolderRecord[]> {
        this.load();
        return [...this.folders!.values()].map((f) => ({ ...f, rules: f.rules.map((r) => ({ ...r })) }));
    }

    async putFolder(folder: QdSecretFolderRecord): Promise<void> {
        const items = this.load();
        const next = new Map(this.folders);
        next.set(folder.path, { ...folder });
        this.save(items, next);
        this.folders = next;
    }

    async deleteFolder(path: string): Promise<boolean> {
        const items = this.load();
        if (!this.folders!.has(path)) return false;
        const next = new Map(this.folders);
        next.delete(path);
        this.save(items, next);
        this.folders = next;
        return true;
    }
}

const PROVIDER = 'qd.secrets';
const SECTION = 'items';
const FOLDERS_SECTION = 'folders';

/** Records in the server's settings store (provider `qd.secrets`, section `items`, one key per name holding the record's JSON): copies of a server sharing the store share the records. */
export class ConfigStoreSecretStore implements IQdSecretStore {
    readonly shared = true;

    constructor(private readonly store: IQdConfigStore) {}

    private static parse(value: unknown): QdSecretRecord | undefined {
        if (typeof value !== 'string') return undefined;
        try {
            const r = JSON.parse(value) as QdSecretRecord;
            return r && typeof r.name === 'string' ? r : undefined;
        } catch {
            return undefined;
        }
    }

    async list(): Promise<QdSecretRecord[]> {
        const { values } = await readUpgraded(this.store, PROVIDER, SECTION);
        return Object.values(values).map((v) => ConfigStoreSecretStore.parse(v)).filter((r): r is QdSecretRecord => !!r);
    }

    async get(key: string): Promise<QdSecretRecord | undefined> {
        const { values } = await readUpgraded(this.store, PROVIDER, SECTION);
        return ConfigStoreSecretStore.parse(values[key]);
    }

    async put(record: QdSecretRecord, expectedVersion?: number): Promise<void> {
        const key = keyOf(record);
        for (let attempt = 0; ; attempt++) {
            const section = await readUpgraded(this.store, PROVIDER, SECTION);
            checkVersion(key, ConfigStoreSecretStore.parse(section.values[key]), expectedVersion);
            try {
                await this.store.write(PROVIDER, SECTION, { [key]: JSON.stringify(record) }, section.version);
                return;
            } catch (err) {
                // Another copy wrote another name meanwhile: look again (the version check above still guards this name)
                if (!(err instanceof QdConfigConflictError) || attempt >= 5) throw err;
            }
        }
    }

    async delete(name: string): Promise<boolean> {
        for (let attempt = 0; ; attempt++) {
            const section = await readUpgraded(this.store, PROVIDER, SECTION);
            if (!(name in section.values)) return false;
            try {
                await this.store.write(PROVIDER, SECTION, { [name]: null }, section.version);
                return true;
            } catch (err) {
                if (!(err instanceof QdConfigConflictError) || attempt >= 5) throw err;
            }
        }
    }

    async listFolders(): Promise<QdSecretFolderRecord[]> {
        const { values } = await readUpgraded(this.store, PROVIDER, FOLDERS_SECTION);
        const out: QdSecretFolderRecord[] = [];
        for (const v of Object.values(values)) {
            try {
                const f = typeof v === 'string' ? (JSON.parse(v) as QdSecretFolderRecord) : undefined;
                if (f && typeof f.path === 'string') out.push(f);
            } catch {
                // a damaged folder record is skipped
            }
        }
        return out;
    }

    async putFolder(folder: QdSecretFolderRecord): Promise<void> {
        for (let attempt = 0; ; attempt++) {
            const section = await readUpgraded(this.store, PROVIDER, FOLDERS_SECTION);
            try {
                await this.store.write(PROVIDER, FOLDERS_SECTION, { [folder.path]: JSON.stringify(folder) }, section.version);
                return;
            } catch (err) {
                if (!(err instanceof QdConfigConflictError) || attempt >= 5) throw err;
            }
        }
    }

    async deleteFolder(path: string): Promise<boolean> {
        for (let attempt = 0; ; attempt++) {
            const section = await readUpgraded(this.store, PROVIDER, FOLDERS_SECTION);
            if (!(path in section.values)) return false;
            try {
                await this.store.write(PROVIDER, FOLDERS_SECTION, { [path]: null }, section.version);
                return true;
            } catch (err) {
                if (!(err instanceof QdConfigConflictError) || attempt >= 5) throw err;
            }
        }
    }
}
