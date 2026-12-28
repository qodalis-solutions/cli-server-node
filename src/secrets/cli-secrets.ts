import {
    CLI_SECRET_ON_EXPIRY,
    CLI_SECRET_RESERVED_NAMES,
    CLI_SECRET_TYPES,
    SecretFieldsError,
    SecretNoKeyError,
    SecretNotFoundError,
    SecretScopeError,
    SecretTypeChangeError,
    SecretUnreadableError,
    SecretValueError,
    SecretVersionConflictError,
    isSecretReference,
    isValidSecretName,
    matchesText,
    pageOf,
    parseSecretReference,
    secretFolderOf,
    type CliPluginLogger,
    type CliSecretFilter,
    type CliSecretHistoryEntry,
    type CliSecretInfo,
    type CliSecretOnExpiry,
    type CliSecretPut,
    type CliSecretRecord,
    type CliSecretSetOptions,
    type CliSecretStatus,
    type CliSecretType,
    type CliSecretVersionInfo,
    type ICliSecretStore,
    type ICliSecrets,
} from '@qodalis/cli-server-abstractions';
import { openSecret, rewrapSecret, sealSecret, secretKid } from './secret-crypto';
import type { CliSecretKeySource, CliSecretKeys } from './secret-key';
import { DEFAULT_DUE_SOON_DAYS, secretStatusOf } from './secret-expiry';
import { generateSecret, type SecretGenerateOptions, type SecretRandom } from './secret-generate';
import type { SecretUsageRow, SecretUsageStore } from './secret-usage';
import { buildSecretContent, canonicalJson, fieldsOfSealed, readSecretField, type SecretContent } from './secret-types';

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
const DEFAULT_KEEP_VERSIONS = 10;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const NAME_MESSAGE = 'a secret name is a path of 1 to 8 segments of letters, digits and _ . - (at most 64 characters each, 200 in all), or a first-round name with letters, digits and _ . : -';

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
    /** How many replaced versions a secret keeps (the setting `secrets.keepVersions`; default 10, clamped to 0 to 50). */
    keepVersions?: () => number;
    /** The window of `due_soon` in days (the setting `secrets.dueSoonDays`; default 14). */
    dueSoonDays?: () => number;
    /** The clock (ms); tests move it. */
    now?: () => number;
    /** Counts the run-time use of the secrets (see {@link CliSecrets.use}). */
    usage?: SecretUsageStore;
    /** Where the generator of {@link CliSecrets.rotate} takes randomness (default node:crypto). */
    random?: SecretRandom;
}

/** The body of {@link CliSecrets.rotate}: a new value, generated here or given. */
export interface CliSecretRotate {
    generate?: SecretGenerateOptions;
    /** The field to change in a login (default `password`) or keyvalue secret. */
    field?: string;
    value?: string;
    comment?: string;
    by?: string;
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
    private readonly fieldCache = new Map<string, { sealed: string; fields: Record<string, unknown> | undefined }>();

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
        this.fieldCache.clear();
        for (const [name, value] of values) this.redactSealed(records.get(name)?.type ?? 'text', value);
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

    private nowMs(): number {
        return this.options.now?.() ?? Date.now();
    }

    private dueSoon(): number {
        const n = Number(this.options.dueSoonDays?.() ?? DEFAULT_DUE_SOON_DAYS);
        return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DUE_SOON_DAYS;
    }

    /** The expiry date that counts: the secret's own, else a certificate's `notAfter`. */
    private expiresOf(record: CliSecretRecord): string | undefined {
        return record.expiresAt ?? record.certificate?.notAfter;
    }

    private statusOf(record: CliSecretRecord): CliSecretStatus {
        return this.dated(record).status;
    }

    private dated(record: CliSecretRecord): { status: CliSecretStatus; rotationDueAt?: string } {
        return secretStatusOf({ now: this.nowMs(), rotatedAt: record.rotatedAt, expiresAt: this.expiresOf(record), rotateEveryDays: record.rotateEveryDays, dueSoonDays: this.dueSoon() });
    }

    private info(record: CliSecretRecord): CliSecretInfo {
        const { wrappedKey: _wrapped, value: _value, history: _history, format: _format, versionBy: _by, versionComment: _comment, onExpiry, ...info } = record;
        const { status, rotationDueAt } = this.dated(record);
        const expiresAt = this.expiresOf(record);
        const lastUsedAt = this.options.usage?.lastUsedAt(record.name);
        return {
            ...info,
            type: record.type ?? 'text',
            fields: record.fields ?? [],
            readable: this.values.has(record.name),
            ...(expiresAt ? { expiresAt } : {}),
            onExpiry: onExpiry ?? 'warn',
            status,
            ...(rotationDueAt ? { rotationDueAt } : {}),
            ...(lastUsedAt ? { lastUsedAt } : {}),
        };
    }

    /** True when the secret expired and is set to `block`: it is then unresolved. */
    private blocked(name: string): boolean {
        const record = this.records.get(name);
        return record?.onExpiry === 'block' && this.statusOf(record) === 'expired';
    }

    /** The values a record's text holds that must never be printed: the text, or every string inside the fields. */
    private redactSealed(type: CliSecretType, sealed: string): void {
        if (type === 'text') return this.redact(sealed);
        const fields = fieldsOfSealed(type, sealed);
        const walk = (v: unknown): void => {
            if (typeof v === 'string') this.redact(v);
            else if (Array.isArray(v)) v.forEach(walk);
            else if (v && typeof v === 'object') Object.values(v).forEach(walk);
        };
        walk(type === 'json' ? fields?.$ : fields);
    }

    // ICliSecrets

    async get(name: string, field?: string): Promise<string | undefined> {
        return this.getSync(name, field);
    }

    getSync(name: string, field?: string): string | undefined {
        const sealed = this.values.get(name);
        if (sealed === undefined || this.blocked(name)) return undefined;
        const type = this.records.get(name)?.type ?? 'text';
        return type === 'text' ? (field === undefined ? sealed : undefined) : readSecretField(type, sealed, field);
    }

    async resolve(valueOrReference: string): Promise<string | undefined> {
        return this.resolveSync(valueOrReference);
    }

    resolveSync(valueOrReference: string): string | undefined {
        const ref = parseSecretReference(valueOrReference);
        return ref ? this.getSync(ref.name, ref.field) : valueOrReference;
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

    /** A view for one consumer (`flow:<name>`, `setting:...`, `connection:<name>`, `plugin:<id>`): reads like the service and counts each use. */
    use(consumer: string): { getSync(name: string, field?: string): string | undefined; resolveSync(valueOrReference: string): string | undefined } {
        return {
            getSync: (name, field) => this.counted(name, field, consumer),
            resolveSync: (value) => {
                const ref = parseSecretReference(value);
                return ref ? this.counted(ref.name, ref.field, consumer) : value;
            },
        };
    }

    private counted(name: string, field: string | undefined, consumer: string): string | undefined {
        const value = this.getSync(name, field);
        if (value !== undefined) this.options.usage?.record(name, consumer);
        return value;
    }

    /** The consumers that used the secret in the last 90 days, the most recent first. */
    usageOf(name: string): SecretUsageRow[] {
        return this.options.usage?.consumers(name) ?? [];
    }

    /** Every record as the list shows it (unpaged; the expiry check reads this). */
    listSync(): CliSecretInfo[] {
        return [...this.records.values()].map((r) => this.info(r));
    }

    /** The counts of the page header (managed secrets are not counted: they belong to settings and connections). */
    overview(): {
        total: number;
        byType: Record<CliSecretType, number>;
        byStatus: Record<CliSecretStatus, number>;
        unreadable: number;
        neverUsed: number;
        key: { keySource: CliSecretKeySource; kid?: string; needsRekey: number };
    } {
        const byType = Object.fromEntries(CLI_SECRET_TYPES.map((t) => [t, 0])) as Record<CliSecretType, number>;
        const byStatus: Record<CliSecretStatus, number> = { ok: 0, due_soon: 0, overdue: 0, expired: 0 };
        let total = 0;
        let unreadable = 0;
        let neverUsed = 0;
        for (const record of this.records.values()) {
            if (record.managed) continue;
            total++;
            byType[record.type ?? 'text']++;
            byStatus[this.statusOf(record)]++;
            if (!this.values.has(record.name)) unreadable++;
            if (this.lastUsed(record.name) === undefined) neverUsed++;
        }
        const status = this.status();
        return { total, byType, byStatus, unreadable, neverUsed, key: { keySource: status.keySource, ...(status.kid ? { kid: status.kid } : {}), needsRekey: status.needsRekey } };
    }

    async describe(name: string): Promise<CliSecretInfo | undefined> {
        const record = this.records.get(name);
        return record ? this.info(record) : undefined;
    }

    async list(filter: CliSecretFilter = {}): Promise<{ items: CliSecretInfo[]; total: number }> {
        return this.listWhere(filter, () => true);
    }

    /** The key a list is sorted on (a text, so dates sort as they read); undefined sorts last. */
    private sortKey(record: CliSecretRecord, key: NonNullable<CliSecretFilter['sort']>): string | undefined {
        if (key === 'updatedAt') return record.updatedAt;
        if (key === 'name') return record.name;
        if (key === 'expiresAt') return this.expiresOf(record);
        return this.lastUsed(record.name);
    }

    /** When the secret was last used (the usage counters, 90 days back). */
    private lastUsed(name: string): string | undefined {
        return this.options.usage?.lastUsedAt(name);
    }

    private passes(record: CliSecretRecord, filter: CliSecretFilter): boolean {
        if (filter.status !== undefined && this.statusOf(record) !== filter.status) return false;
        if (filter.neverUsed === true && this.lastUsed(record.name) !== undefined) return false;
        return true;
    }

    private inFolder(record: CliSecretRecord, folder: string, direct: boolean): boolean {
        if (folder.startsWith('$')) {
            const prefix = folder === '$settings' ? 'config:' : folder === '$connections' ? 'connection:' : undefined;
            return !!prefix && record.name.startsWith(prefix);
        }
        const own = secretFolderOf(record.name);
        if (direct) return own === folder;
        return folder === '' || own === folder || own.startsWith(`${folder}/`);
    }

    private listWhere(filter: CliSecretFilter, visible: (record: CliSecretRecord) => boolean): { items: CliSecretInfo[]; total: number } {
        const sort = filter.sort ?? 'name';
        const sign = filter.dir === 'desc' ? -1 : 1;
        const all = [...this.records.values()]
            .filter(visible)
            .filter((r) => matchesText(filter.q, r.name, r.description))
            .filter((r) => filter.owner === undefined || r.owner === filter.owner)
            .filter((r) => filter.managed === undefined || r.managed === filter.managed)
            .filter((r) => filter.type === undefined || (r.type ?? 'text') === filter.type)
            .filter((r) => filter.readable === undefined || this.values.has(r.name) === filter.readable)
            .filter((r) => filter.folder === undefined || this.inFolder(r, filter.folder, filter.direct === true))
            .filter((r) => this.passes(r, filter))
            .sort((a, b) => {
                const ka = this.sortKey(a, sort);
                const kb = this.sortKey(b, sort);
                // What has no value sorts last, whichever way; ties by name
                if (ka === undefined && kb !== undefined) return 1;
                if (ka !== undefined && kb === undefined) return -1;
                if (ka !== undefined && kb !== undefined && ka !== kb) return (ka < kb ? -1 : 1) * sign;
                return (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) * (sort === 'name' ? sign : 1);
            })
            .map((r) => this.info(r));
        if (filter.page === undefined && filter.size === undefined) return { items: all, total: all.length };
        const size = filter.size ?? 20;
        const page = filter.page ?? 1;
        return pageOf(all, { page, size, skip: (page - 1) * size });
    }

    /** The folders the secrets live in (every prefix of a name, with how many secrets are below it), the managed ones left out. */
    folders(): Array<{ path: string; count: number }> {
        const counts = new Map<string, number>();
        for (const record of this.records.values()) {
            if (record.managed) continue;
            const parts = secretFolderOf(record.name).split('/').filter(Boolean);
            for (let i = 1; i <= parts.length; i++) {
                const path = parts.slice(0, i).join('/');
                counts.set(path, (counts.get(path) ?? 0) + 1);
            }
        }
        return [...counts].map(([path, count]) => ({ path, count })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }

    /** How many managed secrets the two built-in folders hold. */
    managedCounts(): { settings: number; connections: number } {
        let settings = 0;
        let connections = 0;
        for (const record of this.records.values()) {
            if (record.name.startsWith('config:')) settings++;
            else if (record.name.startsWith('connection:')) connections++;
        }
        return { settings, connections };
    }

    async set(name: string, value: string, options: CliSecretSetOptions = {}): Promise<CliSecretInfo> {
        if (typeof value !== 'string') throw new SecretValueError('a secret value is a string');
        return this.put(name, { ...options, value });
    }

    async put(name: string, input: CliSecretPut): Promise<CliSecretInfo> {
        return this.write(() => this.putNow(name, input));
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

    private keepVersions(): number {
        const n = Number(this.options.keepVersions?.() ?? DEFAULT_KEEP_VERSIONS);
        return Number.isFinite(n) ? Math.min(50, Math.max(0, Math.trunc(n))) : DEFAULT_KEEP_VERSIONS;
    }

    /** A write needs the master key (made now for a file store that has none) and a vault that may write. */
    private sealingKey(): Buffer {
        if (!this.current && !this.options.store.shared && this.options.generateKey) {
            this.keys = this.options.generateKey();
            this.warnGenerated();
        }
        const key = this.current;
        if (!key) throw new SecretNoKeyError();
        if (!this.writable) throw new SecretNoKeyError('the secrets vault is read-only: the master key was generated on this copy; set QCLI_SECRETS_KEY (the same on every copy)');
        return key;
    }

    private async putNow(name: string, input: CliSecretPut): Promise<CliSecretInfo> {
        if (!isValidSecretName(name)) throw new SecretValueError(NAME_MESSAGE);
        const existing = this.records.get(name);
        const managed = input.managed ?? existing?.managed ?? false;
        if (!managed && RESERVED_PREFIXES.some((p) => name.startsWith(p))) {
            throw new SecretValueError(`names starting with ${RESERVED_PREFIXES.join(' or ')} are reserved for managed secrets`);
        }
        if (!existing && CLI_SECRET_RESERVED_NAMES.includes(name)) throw new SecretValueError(`${name} is the name of a route of the API: choose another name`);
        if (input.value !== undefined && typeof input.value !== 'string') throw new SecretValueError('a secret value is a string');
        if (input.fields !== undefined && (typeof input.fields !== 'object' || input.fields === null || Array.isArray(input.fields))) throw new SecretFieldsError({ fields: 'must be an object' });
        if (input.type !== undefined && !CLI_SECRET_TYPES.includes(input.type)) throw new SecretFieldsError({ type: `must be one of ${CLI_SECRET_TYPES.join(', ')}` });
        const existingType: CliSecretType | undefined = existing ? (existing.type ?? 'text') : undefined;
        const writesContent = input.value !== undefined || input.fields !== undefined;
        const type: CliSecretType = input.type ?? existingType ?? 'text';
        if (!existing && input.type === undefined && input.fields !== undefined && input.value === undefined) throw new SecretFieldsError({ type: 'a type is required to create a secret from fields' });
        if (existing && existingType !== type) throw new SecretTypeChangeError(name, existingType!, type);
        if (existing && input.value !== undefined && type !== 'text') throw new SecretTypeChangeError(name, type, 'text');
        if (input.expectedVersion !== undefined && input.expectedVersion !== (existing?.version ?? 0)) {
            throw new SecretVersionConflictError(name, input.expectedVersion, existing?.version ?? 0);
        }
        if (!existing && !writesContent) throw new SecretValueError('value is required to create a secret');
        if (!existing && input.type !== undefined && input.type !== 'text' && input.fields === undefined) throw new SecretFieldsError({ fields: 'fields are required to create a secret of this type' });
        if (type === 'text' && input.fields !== undefined) throw new SecretFieldsError({ fields: 'a text secret takes a value, not fields' });
        if (type !== 'text' && input.value !== undefined) throw new SecretFieldsError({ value: `a ${type} secret takes fields, not a value` });

        let content: SecretContent | undefined;
        if (writesContent) {
            let current: Record<string, unknown> | undefined;
            if (type !== 'text' && existing) {
                const sealed = this.values.get(name);
                if (sealed === undefined) throw new SecretUnreadableError('unknown_key', existing.kid);
                current = this.fieldsOf(name, type, sealed);
            }
            content = buildSecretContent(type, type === 'text' ? { value: input.value } : (input.fields as Record<string, unknown>), current);
        }
        const changed = !!content && (!existing || this.values.get(name) !== content.sealed);
        return this.commit(name, existing, type, managed, input, changed ? content : undefined);
    }

    /** The fields of a record's sealed text, parsed once. */
    private fieldsOf(name: string, type: CliSecretType, sealed: string): Record<string, unknown> | undefined {
        const hit = this.fieldCache.get(name);
        if (hit && hit.sealed === sealed) return hit.fields;
        const fields = fieldsOfSealed(type, sealed);
        this.fieldCache.set(name, { sealed, fields });
        return fields;
    }

    /** Stores the record: a new version when `content` is given (the replaced envelope goes to the history), else only its metadata, and only when that changed. */
    private async commit(name: string, existing: CliSecretRecord | undefined, type: CliSecretType, managed: boolean, input: CliSecretSetOptions, content: SecretContent | undefined): Promise<CliSecretInfo> {
        const description = input.description !== undefined ? input.description || undefined : existing?.description;
        const owner = input.owner !== undefined ? input.owner : (existing?.owner ?? null);
        const dates = this.datesOf(input, existing);
        if (
            existing &&
            !content &&
            description === existing.description &&
            owner === existing.owner &&
            managed === existing.managed &&
            dates.expiresAt === existing.expiresAt &&
            dates.rotateEveryDays === existing.rotateEveryDays &&
            dates.onExpiry === existing.onExpiry
        ) {
            return this.info(existing);
        }
        const key = this.sealingKey();
        const now = new Date(this.nowMs()).toISOString();
        const base: CliSecretRecord = { ...(existing ?? ({} as CliSecretRecord)), name, owner, managed, createdAt: existing?.createdAt ?? now, updatedAt: now, format: 2, type };
        if (description !== undefined) base.description = description;
        else delete base.description;
        for (const key of ['expiresAt', 'rotateEveryDays', 'onExpiry'] as const) {
            if (dates[key] !== undefined) (base as unknown as Record<string, unknown>)[key] = dates[key];
            else delete base[key];
        }
        let record: CliSecretRecord;
        if (content) {
            const version = (existing?.version ?? 0) + 1;
            record = { ...base, version, rotatedAt: now, ...sealSecret(name, version, content.sealed, key), fields: content.fieldNames };
            if (content.certificate) record.certificate = content.certificate;
            else delete record.certificate;
            if (content.file) record.file = content.file;
            else delete record.file;
            if (input.by) record.versionBy = input.by;
            else delete record.versionBy;
            if (input.comment) record.versionComment = input.comment;
            else delete record.versionComment;
            const keep = this.keepVersions();
            const history = existing ? [this.historyEntryOf(existing), ...(existing.history ?? [])].slice(0, keep) : [];
            if (history.length) record.history = history;
            else delete record.history;
        } else {
            record = { ...base, version: existing!.version, rotatedAt: existing!.rotatedAt, fields: existing!.fields ?? [] };
        }
        await this.options.store.put(record, existing?.version ?? 0);
        this.records.set(name, record);
        if (content) {
            this.values.set(name, content.sealed);
            this.fieldCache.delete(name);
            this.redactSealed(type, content.sealed);
        }
        this.emit(name, 'set', record.owner, record.managed);
        this.options.publish?.(name, 'set');
        return this.info(record);
    }

    /** The dates of a write: what it gives, else what the record had; `null` removes one. Throws {@link SecretFieldsError} for a bad one. */
    private datesOf(input: CliSecretSetOptions, existing: CliSecretRecord | undefined): { expiresAt?: string; rotateEveryDays?: number; onExpiry?: CliSecretOnExpiry } {
        const problems: Record<string, string> = {};
        let expiresAt = existing?.expiresAt;
        if (input.expiresAt === null) expiresAt = undefined;
        else if (input.expiresAt !== undefined) {
            const text = input.expiresAt;
            const ms = typeof text === 'string' && DATE_PATTERN.test(text) ? Date.parse(/Z|[+-]\d{2}:?\d{2}$/.test(text) || text.length <= 10 ? text : `${text}Z`) : NaN;
            if (Number.isNaN(ms)) problems.expiresAt = 'must be a date in ISO 8601 form (2027-01-31 or 2027-01-31T12:00:00Z)';
            else expiresAt = new Date(ms).toISOString();
        }
        let rotateEveryDays = existing?.rotateEveryDays;
        if (input.rotateEveryDays === null) rotateEveryDays = undefined;
        else if (input.rotateEveryDays !== undefined) {
            if (!Number.isInteger(input.rotateEveryDays) || input.rotateEveryDays < 1 || input.rotateEveryDays > 3650) problems.rotateEveryDays = 'must be a whole number of days from 1 to 3650';
            else rotateEveryDays = input.rotateEveryDays;
        }
        let onExpiry = existing?.onExpiry;
        if (input.onExpiry !== undefined) {
            if (!CLI_SECRET_ON_EXPIRY.includes(input.onExpiry)) problems.onExpiry = `must be one of ${CLI_SECRET_ON_EXPIRY.join(', ')}`;
            else onExpiry = input.onExpiry === 'warn' ? undefined : input.onExpiry;
        }
        if (Object.keys(problems).length) throw new SecretFieldsError(problems);
        return { expiresAt, rotateEveryDays, onExpiry };
    }

    /** A new version with a value made here (`generate`) or given (`value`); the value is not returned. */
    async rotate(name: string, input: CliSecretRotate): Promise<CliSecretInfo> {
        const record = this.records.get(name);
        if (!record) throw new SecretNotFoundError(`no secret ${name}`);
        const bad = (fields: Record<string, string>): never => {
            throw new SecretFieldsError(fields);
        };
        if ((input.generate === undefined) === (input.value === undefined)) bad({ generate: 'give either generate (the options of a generated value) or value' });
        if (input.value !== undefined && (typeof input.value !== 'string' || input.value === '')) bad({ value: 'must be a text' });
        const type = record.type ?? 'text';
        const value = input.value ?? generateSecret(input.generate!, this.options.random).value;
        const meta = { by: input.by, comment: input.comment ?? 'rotated' };
        if (type === 'text') {
            if (input.field !== undefined) bad({ field: 'a text secret has no fields' });
            return this.put(name, { value, ...meta });
        }
        if (type === 'login' || type === 'keyvalue') {
            const field = input.field ?? (type === 'login' ? 'password' : undefined);
            if (!field) return bad({ field: 'name the field to rotate' });
            return this.put(name, { fields: { [field]: value }, ...meta });
        }
        return bad({ field: `a ${type} secret cannot be rotated here: replace its content` });
    }

    /** The envelope of the current version as a history entry. */
    private historyEntryOf(record: CliSecretRecord): CliSecretHistoryEntry {
        return {
            version: record.version,
            kid: record.kid,
            wrappedKey: record.wrappedKey,
            value: record.value,
            createdAt: record.rotatedAt,
            ...(record.versionBy ? { createdBy: record.versionBy } : {}),
            ...(record.versionComment ? { comment: record.versionComment } : {}),
            fields: record.fields ?? [],
        };
    }

    private async deleteNow(name: string): Promise<boolean> {
        const existing = this.records.get(name);
        const deleted = await this.options.store.delete(name);
        this.records.delete(name);
        this.values.delete(name);
        this.fieldCache.delete(name);
        this.options.usage?.forget(name);
        if (deleted || existing) {
            this.emit(name, 'deleted', existing?.owner ?? null, existing?.managed ?? false);
            this.options.publish?.(name, 'deleted');
        }
        return deleted || !!existing;
    }

    // Versions

    /** The sealed text of a version (the current one from memory, an old one opened from the history); throws {@link SecretNotFoundError} or {@link SecretUnreadableError}. */
    private openVersion(name: string, version: number): { record: CliSecretRecord; sealed: string } {
        const record = this.records.get(name);
        if (!record) throw new SecretNotFoundError(`no secret ${name}`);
        if (version === record.version) {
            const sealed = this.values.get(name);
            if (sealed === undefined) throw new SecretUnreadableError('unknown_key', record.kid);
            return { record, sealed };
        }
        const entry = record.history?.find((h) => h.version === version);
        if (!entry) throw new SecretNotFoundError(`${name} has no version ${version}`);
        return { record, sealed: openSecret({ name, ...entry }, this.keys.keys) };
    }

    private tryOpen(name: string, entry: CliSecretHistoryEntry): string | undefined {
        try {
            return openSecret({ name, ...entry }, this.keys.keys);
        } catch (err) {
            if (err instanceof SecretUnreadableError) return undefined;
            throw err;
        }
    }

    /** The fields whose value differs between two sealed texts of a type, in the order of the newer one, the removed ones last. */
    private changedBetween(type: CliSecretType, newer: string, older: string): string[] {
        if (newer === older) return [];
        if (type === 'text') return ['value'];
        const a = fieldsOfSealed(type, newer);
        const b = fieldsOfSealed(type, older);
        if (!a || !b) return [];
        if (type === 'json') {
            if (!a.$ || !b.$ || typeof a.$ !== 'object' || typeof b.$ !== 'object' || Array.isArray(a.$) || Array.isArray(b.$)) return ['$'];
            return this.changedBetween('keyvalue', canonicalJson(a.$), canonicalJson(b.$));
        }
        const out: string[] = [];
        for (const key of Object.keys(a)) if (canonicalJson(a[key]) !== canonicalJson(b[key])) out.push(key);
        for (const key of Object.keys(b)) if (!(key in a)) out.push(key);
        return out;
    }

    async versions(name: string, paging: { page?: number; size?: number } = {}): Promise<{ items: CliSecretVersionInfo[]; total: number }> {
        const record = this.records.get(name);
        if (!record) throw new SecretNotFoundError(`no secret ${name}`);
        const type = record.type ?? 'text';
        const chain: Array<{ entry: CliSecretHistoryEntry; sealed: string | undefined; current: boolean }> = [
            { entry: this.historyEntryOf(record), sealed: this.values.get(name), current: true },
            ...(record.history ?? []).map((entry) => ({ entry, sealed: this.tryOpen(name, entry), current: false })),
        ];
        const all: CliSecretVersionInfo[] = chain.map((c, i) => {
            const before = chain[i + 1];
            let changedFields: string[] = [];
            if (c.sealed !== undefined && before?.sealed !== undefined) changedFields = this.changedBetween(type, c.sealed, before.sealed);
            else if (!before && c.entry.version === 1) changedFields = type === 'text' ? ['value'] : [...c.entry.fields];
            return {
                version: c.entry.version,
                createdAt: c.entry.createdAt,
                ...(c.entry.createdBy ? { createdBy: c.entry.createdBy } : {}),
                ...(c.entry.comment ? { comment: c.entry.comment } : {}),
                current: c.current,
                fields: [...c.entry.fields],
                changedFields,
                readable: c.sealed !== undefined,
            };
        });
        const size = paging.size ?? all.length;
        const page = paging.page ?? 1;
        return paging.page === undefined && paging.size === undefined ? { items: all, total: all.length } : pageOf(all, { page, size, skip: (page - 1) * size });
    }

    async revealVersion(name: string, version: number, field?: string): Promise<string> {
        const { record, sealed } = this.openVersion(name, version);
        const type = record.type ?? 'text';
        const value = type === 'text' ? (field === undefined ? sealed : undefined) : readSecretField(type, sealed, field);
        if (value === undefined) throw new SecretNotFoundError(`${name} has no field ${field}`);
        return value;
    }

    async restore(name: string, version: number, options: CliSecretSetOptions = {}): Promise<CliSecretInfo> {
        return this.write(async () => {
            const { record, sealed } = this.openVersion(name, version);
            const type = record.type ?? 'text';
            const fields = fieldsOfSealed(type, sealed);
            if (!fields) throw new SecretValueError(`version ${version} of ${name} cannot be read as a ${type} secret`);
            const content = buildSecretContent(type, fields);
            if (this.values.get(name) === content.sealed) return this.info(record);
            return this.commit(name, record, type, record.managed, { ...options, comment: options.comment ?? `restored from v${version}` }, content);
        });
    }

    async deleteVersion(name: string, version: number): Promise<void> {
        return this.write(async () => {
            const record = this.records.get(name);
            if (!record) throw new SecretNotFoundError(`no secret ${name}`);
            if (version === record.version) throw new SecretValueError('the current version cannot be deleted');
            const history = (record.history ?? []).filter((h) => h.version !== version);
            if (history.length === (record.history ?? []).length) throw new SecretNotFoundError(`${name} has no version ${version}`);
            const next: CliSecretRecord = { ...record, format: 2, history };
            if (!history.length) delete next.history;
            await this.options.store.put(next, record.version);
            this.records.set(name, next);
        });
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
            else if (kid !== undefined && (record.kid !== kid || (record.history ?? []).some((h) => h.kid !== kid && this.keys.keys.has(h.kid)))) needsRekey++;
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

    /** Wraps the data key of every readable record (and of each version in its history) that sits under a previous master key under the current one; values are not re-encrypted. */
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
                const wraps = (e: { name: string; version: number; kid: string; wrappedKey: string; value: string }): ReturnType<typeof rewrapSecret> => rewrapSecret(e as CliSecretRecord, this.keys.keys, key);
                let next = record;
                if (record.kid !== kid) next = { ...next, ...pickWrap(wraps(record)) };
                const history = (record.history ?? []).map((h) => {
                    if (h.kid === kid || !this.keys.keys.has(h.kid)) return h;
                    try {
                        return { ...h, ...pickWrap(wraps({ name: record.name, ...h })) };
                    } catch (err) {
                        if (err instanceof SecretUnreadableError) return h;
                        throw err;
                    }
                });
                const historyChanged = history.some((h, i) => h !== record.history![i]);
                if (next === record && !historyChanged) continue;
                if (historyChanged) next = { ...next, history };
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
        const own = (name: string): CliSecretRecord | undefined => {
            const record = this.records.get(name);
            return mine(record) ? record : undefined;
        };
        const mustOwn = (name: string): void => {
            const existing = this.records.get(name);
            if (existing && (existing.owner !== pluginId || existing.managed)) throw new SecretScopeError(name);
        };
        return {
            get: async (name, field) => (own(name) ? this.counted(name, field, `plugin:${pluginId}`) : undefined),
            getSync: (name, field) => (own(name) ? this.counted(name, field, `plugin:${pluginId}`) : undefined),
            resolve: async (v) => this.scopedResolve(v, own, pluginId),
            resolveSync: (v) => this.scopedResolve(v, own, pluginId),
            describe: async (name) => {
                const record = own(name);
                return record ? this.info(record) : undefined;
            },
            list: async (filter = {}) => this.listWhere(filter, (r) => mine(r)),
            set: (name, value, options = {}) =>
                this.write(async () => {
                    mustOwn(name);
                    return this.putNow(name, { ...options, value, owner: pluginId, managed: false });
                }),
            put: (name, input) =>
                this.write(async () => {
                    mustOwn(name);
                    return this.putNow(name, { ...input, owner: pluginId, managed: false });
                }),
            delete: (name) =>
                this.write(async () => {
                    const existing = this.records.get(name);
                    if (!existing) return false;
                    if (existing.owner !== pluginId || existing.managed) throw new SecretScopeError(name);
                    return this.deleteNow(name);
                }),
            versions: async (name, paging) => {
                if (!own(name)) throw new SecretNotFoundError(`no secret ${name}`);
                return this.versions(name, paging);
            },
            revealVersion: async (name, version, field) => {
                if (!own(name)) throw new SecretNotFoundError(`no secret ${name}`);
                return this.revealVersion(name, version, field);
            },
            restore: async (name, version, options) => {
                if (!own(name)) throw new SecretNotFoundError(`no secret ${name}`);
                mustOwn(name);
                return this.restore(name, version, options);
            },
            deleteVersion: async (name, version) => {
                if (!own(name)) throw new SecretNotFoundError(`no secret ${name}`);
                mustOwn(name);
                return this.deleteVersion(name, version);
            },
            onChange: (listener) => {
                const wrapped = (name: string, change: Change, owner: string | null, managed: boolean): void => {
                    if (owner === pluginId || (owner === null && !managed)) listener(name, change);
                };
                this.listeners.add(wrapped);
                return () => void this.listeners.delete(wrapped);
            },
        };
    }

    private scopedResolve(value: string, own: (name: string) => CliSecretRecord | undefined, pluginId: string): string | undefined {
        const ref = parseSecretReference(value);
        if (!ref) return value;
        return own(ref.name) ? this.counted(ref.name, ref.field, `plugin:${pluginId}`) : undefined;
    }
}

/** The part of a re-wrapped record that changed. */
function pickWrap(r: { kid: string; wrappedKey: string }): { kid: string; wrappedKey: string } {
    return { kid: r.kid, wrappedKey: r.wrappedKey };
}
