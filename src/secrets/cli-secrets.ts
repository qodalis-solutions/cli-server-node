import {
    CLI_SECRET_MAX_VALUE_BYTES,
    CLI_SECRET_NAME_PATTERN,
    SecretNoKeyError,
    SecretScopeError,
    SecretUnreadableError,
    SecretValueError,
    isSecretReference,
    matchesText,
    pageOf,
    secretReferenceName,
    type CliPluginLogger,
    type CliSecretFilter,
    type CliSecretInfo,
    type CliSecretRecord,
    type CliSecretSetOptions,
    type ICliSecretStore,
    type ICliSecrets,
} from '@qodalis/cli-server-abstractions';
import { openSecret, rewrapSecret, sealSecret, secretKid } from './secret-crypto';
import type { CliSecretKeySource, CliSecretKeys } from './secret-key';

export { SecretNoKeyError, SecretScopeError };

/** Where a secret is used: a setting (`provider/section/key`) or a connection. */
export interface CliSecretUse {
    kind: 'setting' | 'connection';
    provider?: string;
    section?: string;
    key?: string;
    connection?: string;
}

/** A secret setting that still holds its value as plain text in a settings store. */
export interface CliPlainTextSetting {
    provider: string;
    section: string;
    key: string;
}

/** Values shorter than this are not passed to `redact` (they would mask ordinary text). */
const REDACT_MIN_LENGTH = 8;
const RESERVED_PREFIXES = ['config:', 'connection:'];

type Change = 'set' | 'deleted';
type Listener = (name: string, change: Change) => void;

export interface CliSecretsOptions {
    store: ICliSecretStore;
    keys: CliSecretKeys;
    logger: CliPluginLogger;
    /** Tells the other copies (the `secrets:changed` event); called after every write of this service. */
    publish?: (name: string, change: Change) => void;
    /** How often a shared store is read again for the writes of other copies (default 30000). */
    refreshMs?: number;
    /** Gets every value of 8+ characters, so the server can mask it in logs and output. */
    redact?: (value: string) => void;
    /** Creates the master key on the first write of a vault that has none (file store only); its result replaces `keys`. */
    generateKey?: () => CliSecretKeys;
}

export interface CliSecretsStatus {
    keySource: CliSecretKeySource;
    kid?: string;
    previousKids: string[];
    unreadable: number;
    needsRekey: number;
    writable: boolean;
}

/**
 * The secrets vault: records in an {@link ICliSecretStore}, sealed with the master key ({@link sealSecret}), every
 * readable value kept decrypted in memory so settings can read it synchronously. A record that cannot be opened (wrong
 * or lost key, failed authentication) is listed as unreadable with the `kid` it needs and left as it is.
 */
export class CliSecrets implements ICliSecrets {
    private records = new Map<string, CliSecretRecord>();
    private values = new Map<string, string>();
    private readonly listeners = new Set<(name: string, change: Change, owner: string | null, managed: boolean) => void>();
    private timer?: ReturnType<typeof setInterval>;
    private queue: Promise<unknown> = Promise.resolve();
    private readonly redacted = new Set<string>();
    private keys: CliSecretKeys;
    private readonly usageProviders: Array<(name: string) => CliSecretUse[]> = [];

    constructor(private readonly options: CliSecretsOptions) {
        this.keys = options.keys;
    }

    private get current(): Buffer | undefined {
        return this.keys.current;
    }

    private get writable(): boolean {
        if (this.options.store.shared) return !!this.current && this.keys.source !== 'generated';
        return !!this.current || !!this.options.generateKey;
    }

    /** Loads every record and decrypts the readable ones into memory; a shared store is then read again every `refreshMs`. */
    async start(): Promise<void> {
        const { store, logger } = this.options;
        if (this.keys.source === 'generated') this.warnGenerated();
        else if (this.keys.source === 'none' && store.shared) {
            logger.warn('secrets: no master key (QCLI_SECRETS_KEY): the vault holds nothing and writes to it are refused');
        }
        await this.load(false);
        this.stop();
        if (store.shared) {
            this.timer = setInterval(() => {
                this.refresh().catch((err) => logger.warn(`secrets: refresh failed: ${(err as Error).message}`));
            }, this.options.refreshMs ?? 30000);
            this.timer.unref();
        }
    }

    private warnGenerated(): void {
        this.options.logger.warn(
            this.options.store.shared
                ? 'secrets: the master key was generated and sits in the data folder, which copies sharing this settings store do not share: set QCLI_SECRETS_KEY; the vault is read-only until then'
                : 'secrets: the master key was generated and is kept in secrets.key next to the data it protects (it guards a leaked settings file, not a leaked data folder): set QCLI_SECRETS_KEY to keep it elsewhere',
        );
    }

    /** Reads the store again (writes of other copies) and fires `onChange` for what differs. */
    async refresh(): Promise<void> {
        await this.load(true);
    }

    /** Stops the refresh timer. */
    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    private async load(notify: boolean): Promise<void> {
        const stored = await this.options.store.list();
        const records = new Map<string, CliSecretRecord>();
        const values = new Map<string, string>();
        for (const record of stored) {
            records.set(record.name, record);
            try {
                values.set(record.name, openSecret(record, this.keys.keys));
            } catch (err) {
                if (!(err instanceof SecretUnreadableError)) throw err;
                if (!this.records.has(record.name) || this.records.get(record.name)!.version !== record.version || notify === false) {
                    this.options.logger.warn(
                        err.reason === 'unknown_key'
                            ? `secrets: ${record.name} is unreadable: it needs the master key ${err.kid} (QCLI_SECRETS_KEY or QCLI_SECRETS_KEY_PREVIOUS)`
                            : `secrets: ${record.name} is unreadable: it failed authentication`,
                    );
                }
            }
        }
        const before = this.records;
        this.records = records;
        this.values = values;
        for (const value of values.values()) this.redact(value);
        if (!notify) return;
        const same = (a?: CliSecretRecord, b?: CliSecretRecord): boolean => !!a && !!b && a.version === b.version && a.kid === b.kid && a.value === b.value && a.wrappedKey === b.wrappedKey;
        for (const [name, record] of records) if (!same(before.get(name), record)) this.emit(name, 'set', record.owner, record.managed);
        for (const [name, record] of before) if (!records.has(name)) this.emit(name, 'deleted', record.owner, record.managed);
    }

    private redact(value: string): void {
        if (value.length >= REDACT_MIN_LENGTH && this.options.redact && !this.redacted.has(value)) {
            this.redacted.add(value);
            this.options.redact(value);
        }
    }

    private emit(name: string, change: Change, owner: string | null, managed: boolean): void {
        for (const listener of [...this.listeners]) {
            try {
                listener(name, change, owner, managed);
            } catch (err) {
                this.options.logger.warn(`secrets: a change listener failed: ${(err as Error).message}`);
            }
        }
    }

    private info(record: CliSecretRecord): CliSecretInfo {
        const { wrappedKey: _wrapped, value: _value, ...info } = record;
        return { ...info, readable: this.values.has(record.name) };
    }

    // ICliSecrets

    async get(name: string): Promise<string | undefined> {
        return this.getSync(name);
    }

    getSync(name: string): string | undefined {
        return this.values.get(name);
    }

    async resolve(valueOrReference: string): Promise<string | undefined> {
        return this.resolveSync(valueOrReference);
    }

    resolveSync(valueOrReference: string): string | undefined {
        return isSecretReference(valueOrReference) ? this.getSync(secretReferenceName(valueOrReference)) : valueOrReference;
    }

    /** {@link describe} without waiting (the records are in memory). */
    describeSync(name: string): CliSecretInfo | undefined {
        const record = this.records.get(name);
        return record ? this.info(record) : undefined;
    }

    /** Adds a source of "who uses this secret": the settings (core) and the connections (a later task) each add theirs. Returns a function that removes it. */
    addUsageProvider(provider: (name: string) => CliSecretUse[]): () => void {
        this.usageProviders.push(provider);
        return () => void this.usageProviders.splice(this.usageProviders.indexOf(provider) >>> 0, 1);
    }

    /** The settings and connections that refer to the secret. */
    usages(name: string): CliSecretUse[] {
        return this.usageProviders.flatMap((p) => p(name));
    }

    async describe(name: string): Promise<CliSecretInfo | undefined> {
        const record = this.records.get(name);
        return record ? this.info(record) : undefined;
    }

    async list(filter: CliSecretFilter = {}): Promise<{ items: CliSecretInfo[]; total: number }> {
        return this.listWhere(filter, () => true);
    }

    private listWhere(filter: CliSecretFilter, visible: (record: CliSecretRecord) => boolean): { items: CliSecretInfo[]; total: number } {
        const all = [...this.records.values()]
            .filter(visible)
            .filter((r) => matchesText(filter.q, r.name, r.description))
            .filter((r) => filter.owner === undefined || r.owner === filter.owner)
            .filter((r) => filter.managed === undefined || r.managed === filter.managed)
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            .map((r) => this.info(r));
        if (filter.page === undefined && filter.size === undefined) return { items: all, total: all.length };
        const size = filter.size ?? 20;
        const page = filter.page ?? 1;
        return pageOf(all, { page, size, skip: (page - 1) * size });
    }

    async set(name: string, value: string, options: CliSecretSetOptions = {}): Promise<CliSecretInfo> {
        return this.write(() => this.setNow(name, value, options));
    }

    async delete(name: string): Promise<boolean> {
        return this.write(() => this.deleteNow(name));
    }

    /** Writes of this service run one after the other. */
    private write<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.queue.then(fn, fn);
        this.queue = run.catch(() => undefined);
        return run;
    }

    private async setNow(name: string, value: string, options: CliSecretSetOptions): Promise<CliSecretInfo> {
        if (typeof name !== 'string' || !CLI_SECRET_NAME_PATTERN.test(name)) {
            throw new SecretValueError('a secret name starts with a letter or digit and holds letters, digits and _ . : - (at most 160 characters)');
        }
        if (typeof value !== 'string') throw new SecretValueError('a secret value is a string');
        if (Buffer.byteLength(value, 'utf8') > CLI_SECRET_MAX_VALUE_BYTES) throw new SecretValueError('a secret value is at most 64 KiB');
        const existing = this.records.get(name);
        const managed = options.managed ?? existing?.managed ?? false;
        if (!managed && RESERVED_PREFIXES.some((p) => name.startsWith(p))) {
            throw new SecretValueError(`names starting with ${RESERVED_PREFIXES.join(' or ')} are reserved for managed secrets`);
        }
        if (!this.current && !this.options.store.shared && this.options.generateKey) {
            this.keys = this.options.generateKey();
            this.warnGenerated();
        }
        const key = this.current;
        if (!key) throw new SecretNoKeyError();
        if (!this.writable) throw new SecretNoKeyError('the secrets vault is read-only: the master key was generated on this copy; set QCLI_SECRETS_KEY (the same on every copy)');
        const now = new Date().toISOString();
        const version = (existing?.version ?? 0) + 1;
        const record: CliSecretRecord = {
            name,
            ...(options.description !== undefined ? { description: options.description } : existing?.description !== undefined ? { description: existing.description } : {}),
            owner: options.owner !== undefined ? options.owner : (existing?.owner ?? null),
            managed,
            version,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
            rotatedAt: existing && this.values.get(name) === value ? existing.rotatedAt : now,
            ...sealSecret(name, version, value, key),
        };
        await this.options.store.put(record, existing?.version ?? 0);
        this.records.set(name, record);
        this.values.set(name, value);
        this.redact(value);
        this.emit(name, 'set', record.owner, record.managed);
        this.options.publish?.(name, 'set');
        return this.info(record);
    }

    private async deleteNow(name: string): Promise<boolean> {
        const existing = this.records.get(name);
        const deleted = await this.options.store.delete(name);
        this.records.delete(name);
        this.values.delete(name);
        if (deleted || existing) {
            this.emit(name, 'deleted', existing?.owner ?? null, existing?.managed ?? false);
            this.options.publish?.(name, 'deleted');
        }
        return deleted || !!existing;
    }

    onChange(listener: Listener): () => void {
        const wrapped = (name: string, change: Change): void => listener(name, change);
        this.listeners.add(wrapped);
        return () => void this.listeners.delete(wrapped);
    }

    /** What the Console and `GET /secrets/status` show about the keys and the records. */
    status(): CliSecretsStatus {
        const kid = this.current ? secretKid(this.current) : undefined;
        let unreadable = 0;
        let needsRekey = 0;
        for (const record of this.records.values()) {
            if (!this.values.has(record.name)) unreadable++;
            else if (kid !== undefined && record.kid !== kid) needsRekey++;
        }
        return {
            keySource: this.keys.source,
            kid,
            previousKids: [...this.keys.keys.keys()].filter((k) => k !== kid),
            unreadable,
            needsRekey,
            writable: this.writable,
        };
    }

    /** Wraps the data key of every readable record that sits under a previous master key under the current one; values are not re-encrypted. */
    async rekey(): Promise<{ rewrapped: number; unreadable: number }> {
        return this.write(async () => {
            const key = this.current;
            if (!key || !this.writable) throw new SecretNoKeyError();
            const kid = secretKid(key);
            let rewrapped = 0;
            let unreadable = 0;
            for (const record of [...this.records.values()]) {
                if (!this.values.has(record.name)) {
                    unreadable++;
                    continue;
                }
                if (record.kid === kid) continue;
                const next = rewrapSecret(record, this.keys.keys, key);
                await this.options.store.put(next, record.version);
                this.records.set(record.name, next);
                rewrapped++;
            }
            return { rewrapped, unreadable };
        });
    }

    /** A view for one plugin: reads shared secrets and its own, writes and deletes its own only. */
    scoped(pluginId: string): ICliSecrets {
        const mine = (record: CliSecretRecord | undefined): record is CliSecretRecord =>
            !!record && (record.owner === pluginId || (record.owner === null && !record.managed));
        return {
            get: async (name) => (mine(this.records.get(name)) ? this.getSync(name) : undefined),
            getSync: (name) => (mine(this.records.get(name)) ? this.getSync(name) : undefined),
            resolve: async (v) => (isSecretReference(v) ? (mine(this.records.get(secretReferenceName(v))) ? this.getSync(secretReferenceName(v)) : undefined) : v),
            resolveSync: (v) => (isSecretReference(v) ? (mine(this.records.get(secretReferenceName(v))) ? this.getSync(secretReferenceName(v)) : undefined) : v),
            describe: async (name) => {
                const record = this.records.get(name);
                return mine(record) ? this.info(record) : undefined;
            },
            list: async (filter = {}) => this.listWhere(filter, (r) => mine(r)),
            set: (name, value, options = {}) =>
                this.write(async () => {
                    const existing = this.records.get(name);
                    if (existing && (existing.owner !== pluginId || existing.managed)) throw new SecretScopeError(name);
                    return this.setNow(name, value, { ...options, owner: pluginId, managed: false });
                }),
            delete: (name) =>
                this.write(async () => {
                    const existing = this.records.get(name);
                    if (!existing) return false;
                    if (existing.owner !== pluginId || existing.managed) throw new SecretScopeError(name);
                    return this.deleteNow(name);
                }),
            onChange: (listener) => {
                const wrapped = (name: string, change: Change, owner: string | null, managed: boolean): void => {
                    if (owner === pluginId || (owner === null && !managed)) listener(name, change);
                };
                this.listeners.add(wrapped);
                return () => void this.listeners.delete(wrapped);
            },
        };
    }
}
