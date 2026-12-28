import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    CliConfigConflictError,
    SecretConflictError,
    type CliPluginLogger,
    type CliSecretRecord,
    type ICliConfigStore,
    type ICliSecretStore,
} from '@qodalis/cli-server-abstractions';

export { SecretConflictError };

function checkVersion(name: string, current: CliSecretRecord | undefined, expectedVersion: number | undefined): void {
    if (expectedVersion !== undefined && (current?.version ?? 0) !== expectedVersion) throw new SecretConflictError(name);
}

/**
 * Records in a JSON file `{ "format": 1, "items": [...] }`: read once, rewritten on every change (temporary file, then
 * rename, mode 0600). A file that does not parse is moved to `<file>.corrupt-<time>` and the store starts empty.
 */
export class JsonFileSecretStore implements ICliSecretStore {
    readonly shared = false;
    private items?: Map<string, CliSecretRecord>;

    constructor(
        readonly file: string,
        private readonly logger?: CliPluginLogger,
    ) {}

    private load(): Map<string, CliSecretRecord> {
        if (this.items) return this.items;
        const items = new Map<string, CliSecretRecord>();
        if (fs.existsSync(this.file)) {
            const text = fs.readFileSync(this.file, 'utf8');
            try {
                const parsed = text.trim() ? (JSON.parse(text) as { items?: unknown }) : {};
                if (!parsed || typeof parsed !== 'object' || (parsed.items !== undefined && !Array.isArray(parsed.items))) throw new Error('not a secrets file');
                for (const item of (parsed.items ?? []) as CliSecretRecord[]) {
                    if (item && typeof item.name === 'string') items.set(item.name, item);
                }
            } catch (err) {
                const aside = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
                fs.renameSync(this.file, aside);
                items.clear();
                this.logger?.warn(`secrets file ${this.file} is corrupt (${(err as Error).message}); moved to ${path.basename(aside)}, starting empty`);
            }
        }
        this.items = items;
        return items;
    }

    private save(items: Map<string, CliSecretRecord>): void {
        fs.mkdirSync(path.dirname(path.resolve(this.file)), { recursive: true });
        const temp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(temp, `${JSON.stringify({ format: 1, items: [...items.values()] }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(temp, 0o600);
        fs.renameSync(temp, this.file);
    }

    async list(): Promise<CliSecretRecord[]> {
        return [...this.load().values()].map((r) => ({ ...r }));
    }

    async get(name: string): Promise<CliSecretRecord | undefined> {
        const r = this.load().get(name);
        return r ? { ...r } : undefined;
    }

    async put(record: CliSecretRecord, expectedVersion?: number): Promise<void> {
        const items = this.load();
        checkVersion(record.name, items.get(record.name), expectedVersion);
        const next = new Map(items);
        next.set(record.name, { ...record });
        this.save(next);
        this.items = next;
    }

    async delete(name: string): Promise<boolean> {
        const items = this.load();
        if (!items.has(name)) return false;
        const next = new Map(items);
        next.delete(name);
        this.save(next);
        this.items = next;
        return true;
    }
}

const PROVIDER = 'qcli.secrets';
const SECTION = 'items';

/** Records in the server's settings store (provider `qcli.secrets`, section `items`, one key per name holding the record's JSON): copies of a server sharing the store share the records. */
export class ConfigStoreSecretStore implements ICliSecretStore {
    readonly shared = true;

    constructor(private readonly store: ICliConfigStore) {}

    private static parse(value: unknown): CliSecretRecord | undefined {
        if (typeof value !== 'string') return undefined;
        try {
            const r = JSON.parse(value) as CliSecretRecord;
            return r && typeof r.name === 'string' ? r : undefined;
        } catch {
            return undefined;
        }
    }

    async list(): Promise<CliSecretRecord[]> {
        const { values } = await this.store.read(PROVIDER, SECTION);
        return Object.values(values).map((v) => ConfigStoreSecretStore.parse(v)).filter((r): r is CliSecretRecord => !!r);
    }

    async get(name: string): Promise<CliSecretRecord | undefined> {
        const { values } = await this.store.read(PROVIDER, SECTION);
        return ConfigStoreSecretStore.parse(values[name]);
    }

    async put(record: CliSecretRecord, expectedVersion?: number): Promise<void> {
        for (let attempt = 0; ; attempt++) {
            const section = await this.store.read(PROVIDER, SECTION);
            checkVersion(record.name, ConfigStoreSecretStore.parse(section.values[record.name]), expectedVersion);
            try {
                await this.store.write(PROVIDER, SECTION, { [record.name]: JSON.stringify(record) }, section.version);
                return;
            } catch (err) {
                // Another copy wrote another name meanwhile: look again (the version check above still guards this name)
                if (!(err instanceof CliConfigConflictError) || attempt >= 5) throw err;
            }
        }
    }

    async delete(name: string): Promise<boolean> {
        for (let attempt = 0; ; attempt++) {
            const section = await this.store.read(PROVIDER, SECTION);
            if (!(name in section.values)) return false;
            try {
                await this.store.write(PROVIDER, SECTION, { [name]: null }, section.version);
                return true;
            } catch (err) {
                if (!(err instanceof CliConfigConflictError) || attempt >= 5) throw err;
            }
        }
    }
}
