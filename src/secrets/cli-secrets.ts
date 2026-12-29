import { randomUUID } from 'crypto';
import {
    CLI_SECRET_ON_EXPIRY,
    CLI_SECRET_RESERVED_FIRST_SEGMENTS,
    CLI_SECRET_RESERVED_NAMES,
    CLI_SECRET_SEGMENT_PATTERN,
    CLI_SECRET_TYPES,
    CliSecretError,
    SecretFieldsError,
    SecretNoKeyError,
    SecretNotFoundError,
    SecretScopeError,
    SecretTypeChangeError,
    SecretUnreadableError,
    SecretValueError,
    SecretVersionConflictError,
    isSecretReference,
    isValidSecretEnvironment,
    isValidSecretName,
    matchesText,
    pageOf,
    parseSecretReference,
    secretFolderOf,
    secretKey,
    splitSecretKey,
    type CliPluginLogger,
    type CliSecretBackendItem,
    type CliSecretBackendVersion,
    type CliSecretCertificateInfo,
    type CliSecretMountMeta,
    type CliSecretAction,
    type CliSecretFolderRecord,
    type CliSecretRule,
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
import { checkSecretRules, effectiveLevels, evaluateSecretAccess, subjectOfConsumer, type SecretAccessDecision, type SecretLevel, type SecretPerson, type SecretSubject } from './secret-access';
import { CliSecretsView } from './secrets-view';
import { DEFAULT_SECRET_ENVIRONMENTS, parseKnownEnvironments } from './secret-environments';

export { SecretNoKeyError, SecretScopeError };

/** Where a secret is used: a setting (`provider/section/key`), a connection or a mount. */
export interface CliSecretUse {
    kind: 'setting' | 'connection' | 'mount';
    mount?: string;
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
/** Express routes ignore case, so the words of the routes are compared in lower case. */
const isReservedName = (name: string): boolean => CLI_SECRET_RESERVED_NAMES.includes(name.toLowerCase());
const isReservedFirstSegment = (segment: string): boolean => CLI_SECRET_RESERVED_FIRST_SEGMENTS.includes(segment.toLowerCase());
const RESERVED_PREFIXES = ['config:', 'connection:', 'mount:'];
const DEFAULT_KEEP_VERSIONS = 10;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const NAME_MESSAGE = 'a secret name is a path of 1 to 8 segments of letters, digits and _ . - (at most 64 characters each, 200 in all), or a first-round name with letters, digits and _ . : -';

/** The key a record is held under. */
const keyOf = (record: CliSecretRecord): string => secretKey(record.name, record.environment);
/** The sealed envelope of a history entry, with the identity its AAD names. */
const sealedOf = (record: CliSecretRecord, entry: CliSecretHistoryEntry): { name: string; environment?: string } & CliSecretHistoryEntry => ({ name: record.name, ...(record.environment ? { environment: record.environment } : {}), ...entry });
/** A folder path is segments of a name, 1 to 8. */
/** The record that holds the rules of the root folder (everything), kept among the folder records under this internal path. */
export const SECRET_ROOT_FOLDER = '$root';
/** The folder record that holds the journal of a folder rename that is under way. */
const RENAME_JOURNAL = '$rename-journal';
/** A rename journal of another copy that has not been refreshed for this long belongs to a copy that is gone: any copy may recover it. */
export const RENAME_JOURNAL_STALE_MS = 120_000;
/** How often the copy that renames refreshes its journal while it writes. */
const RENAME_HEARTBEAT_MS = 20_000;
const folderPathProblem = (path: unknown): string | undefined => {
    if (typeof path !== 'string' || path === '') return 'a folder is a path of 1 to 8 segments of letters, digits and _ . -';
    const parts = path.split('/');
    if (parts.length > 8 || path.length > 200 || !parts.every((p) => CLI_SECRET_SEGMENT_PATTERN.test(p) && p !== '-' && p !== '.' && p !== '..')) return 'a folder is a path of 1 to 8 segments of letters, digits and _ . - (at most 64 characters each, 200 in all)';
    return undefined;
};

/** A path with the folder `from` replaced by `to`. */
const rename2 = (path: string, from: string, to: string): string => `${to}${path.slice(from.length)}`;

type Change = 'set' | 'deleted';
type Listener = (name: string, change: Change) => void;

export interface CliSecretsOptions {
    store: ICliSecretStore;
    keys: CliSecretKeys;
    logger: CliPluginLogger;
    /** Tells the other copies (the `secrets:changed` event); called after every write of this service (`kind`: what changed, `value` when it is left out). */
    publish?: (name: string, change: Change, kind?: 'value' | 'metadata' | 'rules' | 'folder' | 'mount') => void;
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
    /** Names this copy of the server in the journal of a folder rename (default: a random id); the copies of one shared store must differ. */
    instanceId?: string;
    /** Counts the run-time use of the secrets (see {@link CliSecrets.use}). */
    usage?: SecretUsageStore;
    /** Where the generator of {@link CliSecrets.rotate} takes randomness (default node:crypto). */
    random?: SecretRandom;
    /** The server's environment (spec 1b.6): `secret://name` resolves to the value of this environment when it has one, else the base. */
    environment?: string;
    /** The known environments (the setting `secrets.environments`); the server's own is always known. */
    environments?: () => string[];
}

/** What a put did to the record. */
export type CliSecretChange = 'created' | 'value' | 'metadata' | 'both' | 'none';

/** What a put would do (see {@link CliSecrets.previewPut}); never a value. */
export interface CliSecretPutPreview {
    action: 'create' | 'update' | 'same';
    type: CliSecretType;
    fields: string[];
}

/** One record of an export file, with its plain value (it exists only between the vault and the sealing of the file). */
export interface CliSecretExportItem {
    name: string;
    environment?: string;
    type: CliSecretType;
    fields: Record<string, unknown>;
    description?: string;
    owner: string | null;
    expiresAt?: string;
    rotateEveryDays?: number;
    onExpiry?: 'warn' | 'block';
    version: number;
    createdAt: string;
    updatedAt: string;
    rotatedAt: string;
    history?: Array<{ version: number; fields: Record<string, unknown>; createdAt: string; createdBy?: string; comment?: string }>;
}

/** What a rename of a folder rewrote and could not rewrite. */
export interface CliSecretFolderRename {
    /** The records moved (a secret's environment values count each). */
    renamed: number;
    from: string;
    to: string;
    /** References rewritten in settings and connections (`updated` is the sum). */
    references: { updated: number; settings?: number; connections?: number; mounts?: number };
    /** What still mentions an old name and was not rewritten: flow definitions (reported, not rewritten). */
    unrewritten: Array<{ kind: string; name: string; id?: string }>;
}

/** A rewriter of the references to renamed secrets (settings, connections): gives how many it changed and how to undo it. */
export type SecretRenameRewriter = (renames: ReadonlyMap<string, string>) => Promise<{ updated: number; kind?: 'settings' | 'connections' | 'mounts'; undo?: () => Promise<void> }>;
/** A scan for what still refers to the old names (flows). */
export type SecretReferenceScanner = (names: string[]) => Promise<Array<{ kind: string; name: string; id?: string }>>;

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
/** A secret of a mount handed to the vault by {@link SecretMounts}: what the backend holds (in memory only) and what the server keeps beside it. */
export interface SecretMountedEntry {
    name: string;
    type: CliSecretType;
    /** What is sealed for the type (the text, or the canonical JSON of the fields); undefined for a secret the backend no longer has. */
    sealed?: string;
    fieldNames: string[];
    certificate?: CliSecretCertificateInfo;
    file?: { fileName: string; contentType: string; size: number };
    version: number;
    createdAt: string;
    updatedAt: string;
    rotatedAt: string;
    backendExpiresAt?: string;
    backendDescription?: string;
    /** The dates and description kept here (they win over the backend's). */
    meta: CliSecretMountMeta;
    missing?: true;
}

/** What the vault asks of its mounts (see {@link SecretMounts}). */
export interface SecretMountHost {
    mountAt(name: string): string | undefined;
    overlapping(path: string): string[];
    paths(): Array<{ id: string; path: string }>;
    status(id: string): { serving: boolean; stale: boolean; writable: boolean; readOnly: boolean; versions: boolean } | undefined;
    putSecret(id: string, name: string, content: { type: CliSecretType; value?: string; fields?: Record<string, unknown> }): Promise<void>;
    removeSecret(id: string, name: string): Promise<boolean>;
    setMeta(name: string, meta: CliSecretMountMeta | null): Promise<void>;
    metaOf(name: string): CliSecretMountMeta | undefined;
    versionsOf(id: string, name: string): Promise<CliSecretBackendVersion[]>;
    versionContent(id: string, name: string, version: number): Promise<CliSecretBackendItem | undefined>;
}

export class CliSecrets implements ICliSecrets {
    private mountHost?: SecretMountHost;
    /** What each mount handed over: its records and their sealed texts, put back after the store is read again. */
    private readonly mounted = new Map<string, Array<{ record: CliSecretRecord; sealed?: string }>>();
    private records = new Map<string, CliSecretRecord>();
    private values = new Map<string, string>();
    private readonly listeners = new Set<(name: string, change: Change, owner: string | null, managed: boolean) => void>();
    private timer?: ReturnType<typeof setInterval>;
    private queue: Promise<unknown> = Promise.resolve();
    private readonly redacted = new Set<string>();
    private keys: CliSecretKeys;
    private readonly usageProviders: Array<(name: string) => CliSecretUse[]> = [];
    private readonly fieldCache = new Map<string, { sealed: string; fields: Record<string, unknown> | undefined }>();
    /** Base name to the environments that have a record of their own. */
    private envIndex = new Map<string, string[]>();
    private folderRecs = new Map<string, CliSecretFolderRecord>();
    /** True while any folder or secret has rules or does not inherit: without it nothing is checked (a server with no rules is as before). */
    private ruled = false;
    private readonly renameRewriters: SecretRenameRewriter[] = [];
    /** This copy of the server, in the journal of a rename. */
    private readonly instance: string;
    /** True while this copy renames a folder (its own journal is then not for recovery). */
    private renaming = false;
    /** The names a rename that was completed by a restart moved: the rewriters registered next rewrite their references too. */
    private pendingRenames: ReadonlyMap<string, string> | undefined;
    private readonly referenceScanners: SecretReferenceScanner[] = [];
    /** The server's environment, if it has one. */
    readonly environment?: string;

    constructor(private readonly options: CliSecretsOptions) {
        this.keys = options.keys;
        this.environment = options.environment;
        this.instance = options.instanceId ?? randomUUID();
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
        await this.recoverRename();
        await this.load(false);
        this.stop();
        if (store.shared) {
            this.timer = setInterval(() => {
                this.refresh().catch((err) => logger.warn(`secrets: refresh failed: ${(err as Error).message}`));
            }, this.options.refreshMs ?? 30000);
            this.timer.unref();
        }
    }

    /**
     * A folder rename writes its journal first (a folder record at {@link RENAME_JOURNAL}): while it says `writing` the new names are not
     * all there and the old ones are untouched, so a restart removes the new ones; once it says `deleting` the new names are complete and a
     * restart removes the old ones. Either way the folder ends under one name only.
     */
    private async recoverRename(): Promise<void> {
        const { store, logger } = this.options;
        if (!store.listFolders || !store.deleteFolder) return;
        const entry = (await store.listFolders()).find((f) => f.path === RENAME_JOURNAL);
        if (!entry) return;
        let data: { phase?: string; instance?: string; heartbeat?: number; olds?: string[]; news?: string[]; oldFolders?: string[]; newFolders?: string[]; renames?: Array<[string, string]> } = {};
        try {
            data = JSON.parse(entry.description ?? '{}');
        } catch {
            // An unreadable journal says nothing to undo
        }
        // Several copies share a shared store: a journal that another copy keeps fresh is that copy's rename in progress and is left alone. Only the journal of this
        // copy, or one nobody has refreshed for a while (its copy is gone), is recovered. A store of one copy has nobody else.
        if (store.shared && data.instance !== this.instance && typeof data.heartbeat === 'number' && this.nowMs() - data.heartbeat <= RENAME_JOURNAL_STALE_MS) return;
        const forward = data.phase === 'deleting';
        const keys = (forward ? data.olds : data.news) ?? [];
        const folders = (forward ? data.oldFolders : data.newFolders) ?? [];
        if (data.phase === 'writing' || forward) {
            for (const key of keys) await store.delete(key).catch((err) => logger.warn(`secrets: could not clean up ${key} after an interrupted rename: ${(err as Error).message}`));
            for (const path of folders) await store.deleteFolder(path).catch(() => undefined);
            logger.warn(`secrets: a folder rename was interrupted and has been ${forward ? 'completed' : 'undone'}`);
            // Completed: the references name the new folder now, as the rename would have left them
            if (forward && data.renames?.length) {
                this.pendingRenames = new Map(data.renames);
                const timer = setTimeout(() => (this.pendingRenames = undefined), 60_000);
                timer.unref();
            }
        }
        await store.deleteFolder(RENAME_JOURNAL);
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
        // The journal of a rename whose copy is gone is recovered by whichever copy sees it first (not while this copy renames)
        if (this.options.store.shared && !this.renaming) await this.recoverRename().catch((err) => this.options.logger.warn(`secrets: could not recover an interrupted rename: ${(err as Error).message}`));
        await this.load(true);
    }

    /** Stops the refresh timer. */
    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    private async load(notify: boolean): Promise<void> {
        const stored = await this.options.store.list();
        const folders = new Map<string, CliSecretFolderRecord>((await this.options.store.listFolders?.() ?? []).filter((f) => f.path !== RENAME_JOURNAL).map((f) => [f.path, f]));
        const records = new Map<string, CliSecretRecord>();
        const values = new Map<string, string>();
        for (const record of stored) {
            const key = keyOf(record);
            records.set(key, record);
            try {
                values.set(key, openSecret(record, this.keys.keys));
            } catch (err) {
                if (!(err instanceof SecretUnreadableError)) throw err;
                if (!this.records.has(key) || this.records.get(key)!.version !== record.version || notify === false) {
                    this.options.logger.warn(
                        err.reason === 'unknown_key'
                            ? `secrets: ${key} is unreadable: it needs the master key ${err.kid} (QCLI_SECRETS_KEY or QCLI_SECRETS_KEY_PREVIOUS)`
                            : `secrets: ${key} is unreadable: it failed authentication`,
                    );
                }
            }
        }
        const before = this.records;
        this.records = records;
        this.values = values;
        for (const held of this.mounted.values()) {
            for (const { record, sealed } of held) {
                records.set(record.name, record);
                if (sealed !== undefined) values.set(record.name, sealed);
            }
        }
        this.folderRecs = folders;
        this.reindex();
        this.fieldCache.clear();
        for (const [key, value] of values) this.redactSealed(records.get(key)?.type ?? 'text', value);
        if (!notify) return;
        const same = (a?: CliSecretRecord, b?: CliSecretRecord): boolean => !!a && !!b && a.version === b.version && a.kid === b.kid && a.value === b.value && a.wrappedKey === b.wrappedKey && a.updatedAt === b.updatedAt;
        for (const [key, record] of records) if (!same(before.get(key), record)) this.emit(record.name, 'set', record.owner, record.managed);
        for (const [key, record] of before) if (!records.has(key)) this.emit(record.name, 'deleted', record.owner, record.managed);
    }

    /** Rebuilds what is derived from the records: the environments of each secret and whether any rule exists. */
    private reindex(): void {
        const index = new Map<string, string[]>();
        let ruled = false;
        for (const record of this.records.values()) {
            if (record.environment) index.set(record.name, [...(index.get(record.name) ?? []), record.environment]);
            if ((record.rules?.length ?? 0) > 0 || record.inherit === false) ruled = true;
        }
        for (const environments of index.values()) environments.sort();
        for (const folder of this.folderRecs.values()) if (folder.rules.length > 0 || folder.inherit === false) ruled = true;
        this.envIndex = index;
        this.ruled = ruled;
    }

    /** The environments with a value of their own besides the base, and the environments the server knows (the setting plus its own). */
    knownEnvironments(): string[] {
        const listed = this.options.environments?.() ?? parseKnownEnvironments(DEFAULT_SECRET_ENVIRONMENTS);
        const out = listed.filter(isValidSecretEnvironment);
        if (this.environment && !out.includes(this.environment)) out.push(this.environment);
        return out;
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
        const { wrappedKey: _wrapped, value: _value, history: _history, format: _format, versionBy: _by, versionComment: _comment, rules: _rules, inherit: _inherit, onExpiry, ...info } = record;
        const { status, rotationDueAt } = this.dated(record);
        const expiresAt = this.expiresOf(record);
        const lastUsedAt = this.options.usage?.lastUsedAt(record.name);
        // An environment value shares the description and the owner of its secret
        const shared = record.environment ? this.records.get(record.name) : undefined;
        return {
            ...info,
            ...(shared ? { owner: shared.owner, ...(shared.description ? { description: shared.description } : {}) } : {}),
            type: record.type ?? 'text',
            fields: record.fields ?? [],
            readable: this.served(keyOf(record)),
            ...(record.mount ? this.mountFlags(record.mount) : {}),
            ...(record.environment ? {} : { environments: [...(this.envIndex.get(record.name) ?? [])] }),
            ...(expiresAt ? { expiresAt } : {}),
            onExpiry: onExpiry ?? 'warn',
            status,
            ...(rotationDueAt ? { rotationDueAt } : {}),
            ...(lastUsedAt ? { lastUsedAt } : {}),
        };
    }

    /** Whether the value of a record can be read: it is held, and a mounted one is still within its age. */
    private served(key: string): boolean {
        if (!this.values.has(key)) return false;
        const mount = this.records.get(key)?.mount;
        return !mount || this.mountHost?.status(mount)?.serving === true;
    }

    private mountFlags(mount: string): { stale?: true; mountReadOnly?: true } {
        const status = this.mountHost?.status(mount);
        return { ...(status?.stale ? { stale: true as const } : {}), ...(status && !status.writable ? { mountReadOnly: true as const } : {}) };
    }

    /** True when the secret expired and is set to `block`: it is then unresolved. */
    private blocked(key: string): boolean {
        const record = this.records.get(key);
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

    getSync(name: string, field?: string, exact = false): string | undefined {
        // A reference never names an environment record (`db@prod`): that is unresolved, like a secret that is not there. Only an exact read (a route that asked for the record) takes one
        if (!exact && name.includes('@')) return undefined;
        const key = exact ? name : this.resolveKey(name);
        const sealed = this.values.get(key);
        if (sealed === undefined || this.blocked(key) || !this.served(key)) return undefined;
        const type = this.records.get(key)?.type ?? 'text';
        return type === 'text' ? (field === undefined ? sealed : undefined) : readSecretField(type, sealed, field);
    }

    /**
     * The record a name resolves to on this server: the value of its environment when it has one (even one that cannot be opened: no silent
     * fallback to the base), else the base. A key that names an environment (`name@env`) is itself.
     */
    private resolveKey(name: string): string {
        if (this.environment && !name.includes('@')) {
            const own = secretKey(name, this.environment);
            if (this.records.has(own)) return own;
        }
        return name;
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

    // Mounts (spec 1b.8)

    /** The mounts service attaches itself; without one nothing here is used. */
    attachMounts(host: SecretMountHost): void {
        this.mountHost = host;
    }

    private mountedRecord(mount: string, e: SecretMountedEntry): CliSecretRecord {
        const expiresAt = e.meta.expiresAt ?? e.backendExpiresAt;
        const description = e.meta.description ?? e.backendDescription;
        return {
            name: e.name,
            owner: null,
            managed: false,
            version: e.version,
            createdAt: e.createdAt,
            updatedAt: e.updatedAt,
            rotatedAt: e.meta.rotatedAt ?? e.rotatedAt,
            kid: '',
            wrappedKey: '',
            value: '',
            format: 2,
            type: e.type,
            fields: e.fieldNames,
            mount,
            ...(description ? { description } : {}),
            ...(e.certificate ? { certificate: e.certificate } : {}),
            ...(e.file ? { file: e.file } : {}),
            ...(expiresAt ? { expiresAt } : {}),
            ...(e.meta.rotateEveryDays ? { rotateEveryDays: e.meta.rotateEveryDays } : {}),
            ...(e.meta.onExpiry ? { onExpiry: e.meta.onExpiry } : {}),
            ...(e.missing ? { missing: true as const } : {}),
        };
    }

    /**
     * Replaces what a mount holds with `entries` (the backend's secrets, in memory only; nothing here reaches the store). A secret that is new,
     * changed or gone fires the change listeners, as a write would.
     */
    setMounted(mount: string, entries: SecretMountedEntry[]): void {
        const old = this.mounted.get(mount) ?? [];
        for (const { record } of old) {
            this.records.delete(record.name);
            this.values.delete(record.name);
            this.fieldCache.delete(record.name);
        }
        const held: Array<{ record: CliSecretRecord; sealed?: string }> = [];
        for (const e of entries) {
            const other = this.records.get(e.name);
            if (other && !other.mount) continue;
            const record = this.mountedRecord(mount, e);
            this.records.set(e.name, record);
            if (e.sealed !== undefined) {
                this.values.set(e.name, e.sealed);
                this.redactSealed(e.type, e.sealed);
            }
            held.push({ record, ...(e.sealed !== undefined ? { sealed: e.sealed } : {}) });
        }
        this.mounted.set(mount, held);
        this.reindex();
        const before = new Map(old.map((o) => [o.record.name, o]));
        const now = new Map(held.map((o) => [o.record.name, o]));
        const same = (a: { record: CliSecretRecord; sealed?: string }, b: { record: CliSecretRecord; sealed?: string }): boolean =>
            a.sealed === b.sealed && a.record.version === b.record.version && a.record.updatedAt === b.record.updatedAt && a.record.expiresAt === b.record.expiresAt && a.record.description === b.record.description && a.record.onExpiry === b.record.onExpiry && a.record.rotateEveryDays === b.record.rotateEveryDays && a.record.missing === b.record.missing;
        for (const [name, h] of now) if (!before.has(name) || !same(before.get(name)!, h)) this.emit(name, 'set', null, false);
        for (const name of before.keys()) if (!now.has(name)) this.emit(name, 'deleted', null, false);
    }

    /** Takes a mount's secrets out of the vault (the mount was removed). */
    clearMounted(mount: string): void {
        this.setMounted(mount, []);
        this.mounted.delete(mount);
    }

    private mountedGate(name: string, mount: string, what: string): never {
        throw new CliSecretError('mounted', `${name} is in the mount ${mount}: ${what}`);
    }

    private async putMounted(mount: string, key: string, input: CliSecretPut, dry: true): Promise<CliSecretPutPreview>;
    private async putMounted(mount: string, key: string, input: CliSecretPut): Promise<CliSecretInfo>;
    private async putMounted(mount: string, key: string, input: CliSecretPut, dry?: boolean): Promise<CliSecretInfo | CliSecretPutPreview> {
        const host = this.mountHost!;
        const { name, environment } = splitSecretKey(key);
        if (environment !== undefined) this.mountedGate(name, mount, 'a mounted secret has no environment values');
        if (input.value !== undefined && typeof input.value !== 'string') throw new SecretValueError('a secret value is a string');
        if (input.fields !== undefined && (typeof input.fields !== 'object' || input.fields === null || Array.isArray(input.fields))) throw new SecretFieldsError({ fields: 'must be an object' });
        if (input.type !== undefined && !CLI_SECRET_TYPES.includes(input.type)) throw new SecretFieldsError({ type: `must be one of ${CLI_SECRET_TYPES.join(', ')}` });
        const existing = this.records.get(name);
        const live = existing && !existing.missing ? existing : undefined;
        const existingType: CliSecretType | undefined = live ? (live.type ?? 'text') : undefined;
        const type: CliSecretType = input.type ?? existingType ?? 'text';
        const writesContent = input.value !== undefined || input.fields !== undefined;
        if (live && existingType !== type) throw new SecretTypeChangeError(name, existingType!, type);
        if (live && input.value !== undefined && type !== 'text') throw new SecretTypeChangeError(name, type, 'text');
        if (input.expectedVersion !== undefined && input.expectedVersion !== (live?.version ?? 0)) throw new SecretVersionConflictError(name, input.expectedVersion, live?.version ?? 0);
        if (!live && !writesContent) throw new SecretValueError('value is required to create a secret');
        if (!live && input.type !== undefined && input.type !== 'text' && input.fields === undefined) throw new SecretFieldsError({ fields: 'fields are required to create a secret of this type' });
        if (type === 'text' && input.fields !== undefined) throw new SecretFieldsError({ fields: 'a text secret takes a value, not fields' });
        if (type !== 'text' && input.value !== undefined) throw new SecretFieldsError({ value: `a ${type} secret takes fields, not a value` });
        let content: SecretContent | undefined;
        if (writesContent) {
            let current: Record<string, unknown> | undefined;
            if (type !== 'text' && live) {
                const sealed = this.values.get(name);
                if (sealed === undefined) throw new SecretUnreadableError('unknown_key', '');
                current = this.fieldsOf(name, type, sealed);
            }
            content = buildSecretContent(type, type === 'text' ? { value: input.value } : (input.fields as Record<string, unknown>), current);
        }
        const changed = !!content && (!live || this.values.get(name) !== content.sealed);
        const local = host.metaOf(name) ?? {};
        const dates = this.datesOf(input, { expiresAt: local.expiresAt, rotateEveryDays: local.rotateEveryDays, onExpiry: local.onExpiry } as CliSecretRecord);
        const description = input.description !== undefined ? input.description || undefined : local.description;
        const meta: CliSecretMountMeta = { ...(description ? { description } : {}), ...(dates.expiresAt ? { expiresAt: dates.expiresAt } : {}), ...(dates.rotateEveryDays ? { rotateEveryDays: dates.rotateEveryDays } : {}), ...(dates.onExpiry ? { onExpiry: dates.onExpiry } : {}), ...(local.rotatedAt ? { rotatedAt: local.rotatedAt } : {}) };
        const metaChanged = JSON.stringify(meta) !== JSON.stringify(local);
        if (dry) {
            if (changed && !host.status(mount)?.writable) this.mountedGate(name, mount, host.status(mount) ? 'it is read-only here: change it in the backend' : 'the mount is gone');
            return { action: !live ? 'create' : changed || metaChanged ? 'update' : 'same', type, fields: content?.fieldNames ?? live?.fields ?? [] };
        }
        let change: CliSecretChange = 'none';
        if (changed) {
            await host.putSecret(mount, name, { type, ...(type === 'text' ? { value: content!.sealed } : { fields: content!.fields }) });
            change = !live ? 'created' : 'value';
        }
        if (metaChanged) {
            await host.setMeta(name, meta);
            if (change === 'none') change = 'metadata';
            else if (change === 'value') change = 'both';
            this.options.publish?.(name, 'set', 'mount');
        }
        const record = this.records.get(name);
        if (!record) throw new CliSecretError('backend', `${name} was not found in the backend after it was written`);
        return this.noted(this.info(record), change);
    }

    private mountedGateRecord(record: CliSecretRecord, what: string): { mount: string; status: NonNullable<ReturnType<SecretMountHost['status']>> } {
        const status = this.mountHost?.status(record.mount!);
        if (!status) this.mountedGate(record.name, record.mount!, 'the mount is gone');
        if (!status!.versions) this.mountedGate(record.name, record.mount!, `its backend keeps no versions, so there is nothing to ${what}`);
        return { mount: record.mount!, status: status! };
    }

    private async mountedVersions(record: CliSecretRecord, paging: { page?: number; size?: number }): Promise<{ items: CliSecretVersionInfo[]; total: number }> {
        const { mount } = this.mountedGateRecord(record, 'list');
        const found = await this.mountHost!.versionsOf(mount, record.name);
        const all: CliSecretVersionInfo[] = found
            .sort((a, b) => b.version - a.version)
            .map((v) => ({
                version: v.version,
                createdAt: v.createdAt ?? record.updatedAt,
                ...(v.createdBy ? { createdBy: v.createdBy } : {}),
                current: v.current ?? v.version === record.version,
                fields: [],
                changedFields: [],
                readable: false,
            }));
        const size = paging.size ?? all.length;
        const page = paging.page ?? 1;
        return paging.page === undefined && paging.size === undefined ? { items: all, total: all.length } : pageOf(all, { page, size, skip: (page - 1) * size });
    }

    private async mountedVersionItem(record: CliSecretRecord, version: number): Promise<{ type: CliSecretType; content: SecretContent }> {
        const { mount } = this.mountedGateRecord(record, 'reveal or restore');
        const item = await this.mountHost!.versionContent(mount, record.name, version);
        if (!item) throw new SecretNotFoundError(`${record.name} has no version ${version}`);
        const type: CliSecretType = item.type ?? record.type ?? 'text';
        return { type, content: buildSecretContent(type, type === 'text' ? { value: item.value ?? '' } : (item.fields ?? {})) };
    }

    private async revealMountedVersion(record: CliSecretRecord, version: number, field?: string): Promise<string> {
        const { type, content } = await this.mountedVersionItem(record, version);
        const value = type === 'text' ? (field === undefined ? content.sealed : undefined) : readSecretField(type, content.sealed, field);
        if (value === undefined) throw new SecretNotFoundError(`${record.name} has no field ${field}`);
        return value;
    }

    private async restoreMounted(record: CliSecretRecord, version: number, options: CliSecretSetOptions): Promise<CliSecretInfo> {
        const { type, content } = await this.mountedVersionItem(record, version);
        const now = this.values.get(record.name);
        if (now === content.sealed) return this.info(record);
        if (type === 'text') return this.putMounted(record.mount!, record.name, { ...options, value: content.sealed });
        // Fields the old version lacks are removed
        const old = content.fields;
        const current = now === undefined ? {} : (this.fieldsOf(record.name, type, now) ?? {});
        const patch: Record<string, unknown> = { ...old };
        if (type !== 'json') for (const k of Object.keys(current)) if (!(k in old)) patch[k] = null;
        return this.putMounted(record.mount!, record.name, { ...options, fields: patch });
    }

    // Access rules (spec 1b.4)

    /** The chain of levels a secret's rules come from: the secret itself, then the explicit folders above it, deepest first. */
    private levelsOf(name: string): SecretLevel[] {
        const record = this.records.get(name);
        const levels: SecretLevel[] = [{ path: name, rules: record?.rules ?? [], inherit: record?.inherit !== false }];
        const parts = secretFolderOf(name).split('/').filter(Boolean);
        for (let i = parts.length; i >= 1; i--) {
            const path = parts.slice(0, i).join('/');
            const folder = this.folderRecs.get(path);
            if (folder) levels.push({ path, rules: folder.rules, inherit: folder.inherit !== false });
        }
        const root = this.folderRecs.get(SECRET_ROOT_FOLDER);
        if (root) levels.push({ path: SECRET_ROOT_FOLDER, rules: root.rules, inherit: root.inherit !== false });
        return levels;
    }

    /** The levels of a folder: itself and the folders above it. */
    private folderLevels(path: string, asNew = false): SecretLevel[] {
        const levels: SecretLevel[] = [];
        const parts = path.split('/').filter(Boolean);
        for (let i = parts.length; i >= 1; i--) {
            const p = parts.slice(0, i).join('/');
            // `asNew`: the folder itself as if it had no record (only the folders above it speak)
            const folder = asNew && i === parts.length ? undefined : this.folderRecs.get(p);
            levels.push({ path: p, rules: folder?.rules ?? [], inherit: folder?.inherit !== false });
        }
        const root = this.folderRecs.get(SECRET_ROOT_FOLDER);
        if (root && path !== SECRET_ROOT_FOLDER) levels.push({ path: SECRET_ROOT_FOLDER, rules: root.rules, inherit: root.inherit !== false });
        return levels;
    }

    /**
     * The one decision (spec 1b.4): may the subject do the action on the secret (an environment key counts as its secret). A name that does
     * not exist is judged by the folders above it (for creating). A server with no rules allows everything.
     */
    permit(name: string, subject: SecretSubject, action: CliSecretAction): SecretAccessDecision {
        const base = splitSecretKey(name).name;
        if (!this.ruled && !(subject.kind === 'person' && subject.admin)) return { allowed: true, reason: subject.kind === 'person' ? 'no_person_rules' : 'baseline', effective: [] };
        const record = this.records.get(base);
        const levels = record ? this.levelsOf(base) : this.levelsOf(base).slice(1);
        return evaluateSecretAccess({ levels, subject, action, owner: record?.owner ?? null, managed: record?.managed === true });
    }

    /** The decision for a name as if it were not there yet: only the folders above it speak (what a person may create, whether or not a hidden secret has the name). */
    permitNew(name: string, subject: SecretSubject, action: CliSecretAction): SecretAccessDecision {
        const base = splitSecretKey(name).name;
        if (!this.ruled && !(subject.kind === 'person' && subject.admin)) return { allowed: true, reason: subject.kind === 'person' ? 'no_person_rules' : 'baseline', effective: [] };
        return evaluateSecretAccess({ levels: this.levelsOf(base).slice(1), subject, action });
    }

    /** The same decision for a folder (rules of the folder and the ones above it). */
    permitFolder(path: string, subject: SecretSubject, action: CliSecretAction, asNew = false): SecretAccessDecision {
        if (!this.ruled && !(subject.kind === 'person' && subject.admin)) return { allowed: true, reason: subject.kind === 'person' ? 'no_person_rules' : 'baseline', effective: [] };
        return evaluateSecretAccess({ levels: this.folderLevels(path, asNew), subject, action });
    }

    /** True when a rule of this chain names the person and gives the action (the fallback of "no rule for people here" does not count): who may edit rules. */
    explicitlyGranted(path: string, person: SecretPerson, action: CliSecretAction, isFolder: boolean, asNew = false): boolean {
        if (person.admin) return true;
        const levels = isFolder ? this.folderLevels(path, asNew) : this.levelsOf(splitSecretKey(path).name);
        return evaluateSecretAccess({ levels, subject: { ...person, admin: false }, action }).reason === 'rule';
    }

    /** The effective rules a folder gets from the folders above it (and the root), nearest first, each with where it comes from. */
    inheritedRules(path: string): Array<CliSecretRule & { origin: { kind: 'folder'; path: string } }> {
        const levels = this.folderLevels(path === '' ? SECRET_ROOT_FOLDER : path);
        const above = path === '' || path === SECRET_ROOT_FOLDER ? [] : effectiveLevels(levels).slice(1);
        return above.flatMap((l) => l.rules.map((r) => ({ subject: { ...r.subject }, actions: [...r.actions], origin: { kind: 'folder' as const, path: l.path === SECRET_ROOT_FOLDER ? '' : l.path } })));
    }

    /** The rules that apply to a secret and where each comes from. */
    explainAccess(name: string): { inherit: boolean; rules: Array<CliSecretRule & { origin: { kind: 'secret' | 'folder'; path: string } }>; effective: string[]; cutAt?: string } {
        const base = splitSecretKey(name).name;
        const levels = this.levelsOf(base);
        const effective = effectiveLevels(levels);
        const cut = effective.find((l) => l.inherit === false);
        return {
            inherit: this.records.get(base)?.inherit !== false,
            rules: effective.flatMap((l) => l.rules.map((r) => ({ subject: { ...r.subject }, actions: [...r.actions], origin: { kind: (l.path === base ? 'secret' : 'folder') as 'secret' | 'folder', path: l.path === SECRET_ROOT_FOLDER ? '' : l.path } }))),
            effective: effective.map((l) => l.path),
            ...(cut ? { cutAt: cut.path } : {}),
        };
    }

    /** The decision for a subject written as `kind:id` (`user:ann`, `group:dev`, `plugin:weather`, `flow:f-1`, `token:t`): the "who can use this" view. */
    checkSubject(name: string, subject: string, action: CliSecretAction): SecretAccessDecision & { subject: { kind: string; id: string } } {
        const colon = subject.indexOf(':');
        const kind = colon < 0 ? '' : subject.slice(0, colon);
        const id = colon < 0 ? '' : subject.slice(colon + 1);
        if (!['user', 'group', 'plugin', 'flow', 'token'].includes(kind) || id === '') throw new SecretFieldsError({ subject: 'is kind:id with kind one of user, group, plugin, flow, token' });
        const who: SecretSubject = kind === 'plugin' || kind === 'flow' ? { kind, id } : { kind: 'person', admin: false, ...(kind === 'user' ? { userId: id, userName: id } : kind === 'group' ? { groups: [id] } : { tokenId: id }) };
        return { ...this.permit(name, who, action), subject: { kind, id } };
    }

    /** A view for one caller (a person): every read and write goes through the rules of the vault. */
    forCaller(person: SecretPerson): CliSecretsView {
        return new CliSecretsView(this, person);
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
    use(consumer: string, options: { record?: boolean } = {}): { getSync(name: string, field?: string): string | undefined; resolveSync(valueOrReference: string): string | undefined } {
        const subject = subjectOfConsumer(consumer);
        const record = options.record !== false;
        return {
            getSync: (name, field) => this.counted(name, field, consumer, subject, record),
            resolveSync: (value) => {
                const ref = parseSecretReference(value);
                return ref ? this.counted(ref.name, ref.field, consumer, subject, record) : value;
            },
        };
    }

    /** A read for a consumer: refused where the rules do not let the subject use the secret; counted (under the secret's name) when it succeeds. */
    private counted(name: string, field: string | undefined, consumer: string, subject?: SecretSubject, record = true): string | undefined {
        if (subject && !this.permit(name, subject, 'use').allowed) return undefined;
        const value = this.getSync(name, field);
        if (value !== undefined && record) this.options.usage?.record(splitSecretKey(name).name, consumer);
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

    /** The values of a secret that sit in the vault's memory by key (the secrets of environments included): for the export and the rename. */
    keysSync(): string[] {
        return [...this.records.keys()];
    }

    /** The counts of the page header (managed secrets are not counted: they belong to settings and connections). */
    overview(visible: (record: CliSecretRecord) => boolean = () => true): {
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
            if (record.managed || record.environment || !visible(record)) continue;
            total++;
            byType[record.type ?? 'text']++;
            byStatus[this.statusOf(record)]++;
            if (!this.served(record.name)) unreadable++;
            if (this.lastUsed(record.name) === undefined) neverUsed++;
        }
        const status = this.status(visible);
        return { total, byType, byStatus, unreadable, neverUsed, key: { keySource: status.keySource, ...(status.kid ? { kid: status.kid } : {}), needsRekey: status.needsRekey } };
    }

    async describe(name: string): Promise<CliSecretInfo | undefined> {
        const record = this.records.get(name);
        return record ? this.info(record) : undefined;
    }

    async list(filter: CliSecretFilter = {}): Promise<{ items: CliSecretInfo[]; total: number }> {
        return this.listWhere(filter, () => true);
    }

    /** {@link list} for the records the predicate lets through (a caller's view: a secret it may not read is not listed and not counted). */
    listVisible(filter: CliSecretFilter, visible: (record: CliSecretRecord) => boolean): { items: CliSecretInfo[]; total: number } {
        return this.listWhere(filter, visible);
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
        const resolved = filter.resolved === true && filter.environment !== undefined;
        const source = resolved
            ? [...this.records.values()].filter((r) => !r.environment).map((r) => this.records.get(secretKey(r.name, filter.environment)) ?? r)
            : [...this.records.values()].filter((r) => (filter.environment === undefined ? !r.environment : r.environment === filter.environment));
        const all = source
            .filter(visible)
            .filter((r) => matchesText(filter.q, r.name, r.description))
            .filter((r) => filter.owner === undefined || r.owner === filter.owner)
            .filter((r) => filter.managed === undefined || r.managed === filter.managed)
            .filter((r) => filter.type === undefined || (r.type ?? 'text') === filter.type)
            .filter((r) => filter.readable === undefined || this.served(keyOf(r)) === filter.readable)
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
            .map((r) => (resolved && !r.environment ? { ...this.info(r), fallback: true as const } : this.info(r)));
        if (filter.page === undefined && filter.size === undefined) return { items: all, total: all.length };
        const size = filter.size ?? 20;
        const page = filter.page ?? 1;
        return pageOf(all, { page, size, skip: (page - 1) * size });
    }

    /**
     * The folders: every prefix of a secret's path (with how many secrets are below it) and every folder with a record of its own, even an
     * empty one, with its description. Managed secrets are not counted. `visible` leaves out what a caller may not read, and a folder it
     * would then show empty.
     */
    folders(visible: (record: CliSecretRecord) => boolean = () => true, folderVisible: (path: string) => boolean = () => true): Array<{ path: string; count: number; description?: string; explicit?: true; mount?: string }> {
        const counts = new Map<string, number>();
        const touch = (path: string, by: number): void => void counts.set(path, (counts.get(path) ?? 0) + by);
        for (const record of this.records.values()) {
            if (record.managed || record.environment || !visible(record)) continue;
            const parts = secretFolderOf(record.name).split('/').filter(Boolean);
            for (let i = 1; i <= parts.length; i++) touch(parts.slice(0, i).join('/'), 1);
        }
        const out = new Map<string, { path: string; count: number; description?: string; explicit?: true; mount?: string }>();
        for (const [path, count] of counts) out.set(path, { path, count });
        // A mount's folder is there even when the backend holds nothing
        for (const m of this.mountHost?.paths() ?? []) {
            if ((counts.get(m.path) ?? 0) === 0 && !folderVisible(m.path)) continue;
            const parts = m.path.split('/');
            for (let i = 1; i < parts.length; i++) {
                const above = parts.slice(0, i).join('/');
                if (!out.has(above)) out.set(above, { path: above, count: 0 });
            }
            out.set(m.path, { path: m.path, count: counts.get(m.path) ?? 0, mount: m.id });
        }
        for (const folder of this.folderRecs.values()) {
            if (folder.path === SECRET_ROOT_FOLDER) continue;
            if ((counts.get(folder.path) ?? 0) === 0 && !folderVisible(folder.path)) continue;
            const parts = folder.path.split('/');
            for (let i = 1; i < parts.length; i++) {
                const above = parts.slice(0, i).join('/');
                if (!out.has(above)) out.set(above, { path: above, count: 0 });
            }
            out.set(folder.path, { path: folder.path, count: counts.get(folder.path) ?? 0, ...(folder.description ? { description: folder.description } : {}), explicit: true, ...(out.get(folder.path)?.mount ? { mount: out.get(folder.path)!.mount } : {}) });
        }
        return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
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

    /**
     * What a put would do, without doing it: `create`, `update` (a new version or a changed date) or `same`, with the type and the field
     * names; throws what the put would throw. Never carries a value.
     */
    async previewPut(key: string, input: CliSecretPut): Promise<CliSecretPutPreview> {
        return this.write(() => this.putNow(key, input, true));
    }

    /**
     * Several puts as one: in order (a base before the environment values that need it); when one fails, the ones before it are put back as
     * they were (records, values and the store) and the error is thrown.
     */
    async putMany(items: ReadonlyArray<{ key: string; input: CliSecretPut }>): Promise<CliSecretInfo[]> {
        return this.write(async () => {
            // An import never writes to a mount: the backend cannot be put back as it was when a later row fails
            for (const { key } of items) {
                const id = this.mountHost?.mountAt(splitSecretKey(key).name);
                if (id) throw new CliSecretError('mounted', `${splitSecretKey(key).name} is in the mount ${id}: import into a folder of the vault, or change it in the backend`);
            }
            const done: Array<{ key: string; before?: CliSecretRecord; beforeValue?: string }> = [];
            const out: CliSecretInfo[] = [];
            try {
                for (const { key, input } of items) {
                    const before = this.records.get(key);
                    const beforeValue = this.values.get(key);
                    out.push(await this.putNow(key, input));
                    done.push({ key, ...(before ? { before } : {}), ...(beforeValue !== undefined ? { beforeValue } : {}) });
                }
            } catch (err) {
                for (const d of done.reverse()) await this.undoPut(d.key, d.before, d.beforeValue).catch((e) => this.options.logger.warn(`secrets: could not undo the write of ${d.key}: ${(e as Error).message}`));
                throw err;
            }
            return out;
        });
    }

    /** Puts a record back as it was before a write that is being undone (a new one is deleted). */
    private async undoPut(key: string, before: CliSecretRecord | undefined, beforeValue: string | undefined): Promise<void> {
        const { name } = splitSecretKey(key);
        const now = this.records.get(key);
        if (!before) {
            await this.options.store.delete(key);
            this.records.delete(key);
            this.values.delete(key);
        } else {
            await this.options.store.put(before, now?.version ?? 0);
            this.records.set(key, before);
            if (beforeValue !== undefined) this.values.set(key, beforeValue);
        }
        this.fieldCache.delete(key);
        this.reindex();
        this.emit(name, before ? 'set' : 'deleted', before?.owner ?? now?.owner ?? null, before?.managed ?? now?.managed ?? false);
        this.options.publish?.(name, before ? 'set' : 'deleted');
    }

    /**
     * The records an export holds, with their values (the caller seals them at once and keeps nothing): managed secrets are left out,
     * `paths` keep a secret that is one of them or below one, `visible` the ones a caller may read; a record this server cannot open is counted in `skipped`.
     */
    exportItems(options: { paths?: string[]; history?: boolean; visible?: (record: CliSecretRecord) => boolean } = {}): { items: CliSecretExportItem[]; skipped: number } {
        const paths = (options.paths ?? []).map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean);
        const wanted = (name: string): boolean => paths.length === 0 || paths.some((p) => name === p || name.startsWith(`${p}/`));
        const items: CliSecretExportItem[] = [];
        let skipped = 0;
        const records = [...this.records.values()].filter((r) => !r.managed && !r.mount && wanted(r.name) && (options.visible?.(r) ?? true));
        records.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : (a.environment ?? '') < (b.environment ?? '') ? -1 : 1));
        for (const record of records) {
            const sealed = this.values.get(keyOf(record));
            const type = record.type ?? 'text';
            const fields = sealed === undefined ? undefined : fieldsOfSealed(type, sealed);
            if (!fields) {
                skipped++;
                continue;
            }
            const item: CliSecretExportItem = {
                name: record.name,
                ...(record.environment ? { environment: record.environment } : {}),
                type,
                fields,
                ...(record.description ? { description: record.description } : {}),
                owner: record.owner,
                ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
                ...(record.rotateEveryDays ? { rotateEveryDays: record.rotateEveryDays } : {}),
                ...(record.onExpiry ? { onExpiry: record.onExpiry } : {}),
                version: record.version,
                createdAt: record.createdAt,
                updatedAt: record.updatedAt,
                rotatedAt: record.rotatedAt,
            };
            if (options.history && record.history?.length) {
                const history: NonNullable<CliSecretExportItem['history']> = [];
                for (const h of record.history) {
                    const old = this.tryOpen(record, h);
                    const oldFields = old === undefined ? undefined : fieldsOfSealed(type, old);
                    if (oldFields) history.push({ version: h.version, fields: oldFields, createdAt: h.createdAt, ...(h.createdBy ? { createdBy: h.createdBy } : {}), ...(h.comment ? { comment: h.comment } : {}) });
                }
                if (history.length) item.history = history;
            }
            items.push(item);
        }
        return { items, skipped };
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

    private async putNow(key: string, input: CliSecretPut, dry: true): Promise<CliSecretPutPreview>;
    private async putNow(key: string, input: CliSecretPut): Promise<CliSecretInfo>;
    private async putNow(key: string, input: CliSecretPut, dry?: boolean): Promise<CliSecretInfo | CliSecretPutPreview> {
        const { name, environment } = splitSecretKey(key);
        if (!isValidSecretName(name)) throw new SecretValueError(NAME_MESSAGE);
        const mountId = this.mountHost?.mountAt(name);
        if (mountId) return dry ? this.putMounted(mountId, key, input, true) : this.putMounted(mountId, key, input);
        let baseRecord: CliSecretRecord | undefined;
        if (environment !== undefined) {
            if (!isValidSecretEnvironment(environment)) throw new SecretFieldsError({ env: 'an environment is lower case letters, digits and - (1 to 32 characters)' });
            if (!this.knownEnvironments().includes(environment)) throw new SecretFieldsError({ env: `unknown environment ${environment}: the known ones are ${this.knownEnvironments().join(', ') || '(none)'} (setting secrets.environments)` });
            baseRecord = this.records.get(name);
            if (!baseRecord) throw new CliSecretError('no_base', `there is no secret ${name}: create it before giving it a value for ${environment}`);
            if (baseRecord.managed) throw new SecretValueError(`${name} is managed by the server and has no environment values`, 'managed');
        }
        const existing = this.records.get(key);
        const managed = environment !== undefined ? false : (input.managed ?? existing?.managed ?? false);
        if (!managed && environment === undefined && RESERVED_PREFIXES.some((p) => name.startsWith(p))) {
            throw new SecretValueError(`names starting with ${RESERVED_PREFIXES.join(' or ')} are reserved for managed secrets`);
        }
        if (!existing && environment === undefined && isReservedName(name)) throw new SecretValueError(`${name} is the name of a route of the API: choose another name`);
        if (!existing && environment === undefined && isReservedFirstSegment(name.split('/')[0])) throw new SecretValueError(`${name.split('/')[0]} is the name of a route of the API: a secret's name cannot start with it, choose another name`);
        if (input.value !== undefined && typeof input.value !== 'string') throw new SecretValueError('a secret value is a string');
        if (input.fields !== undefined && (typeof input.fields !== 'object' || input.fields === null || Array.isArray(input.fields))) throw new SecretFieldsError({ fields: 'must be an object' });
        if (input.type !== undefined && !CLI_SECRET_TYPES.includes(input.type)) throw new SecretFieldsError({ type: `must be one of ${CLI_SECRET_TYPES.join(', ')}` });
        const existingType: CliSecretType | undefined = existing ? (existing.type ?? 'text') : undefined;
        const writesContent = input.value !== undefined || input.fields !== undefined;
        // An environment value has the type of its secret
        const type: CliSecretType = baseRecord ? (baseRecord.type ?? 'text') : (input.type ?? existingType ?? 'text');
        if (baseRecord && input.type !== undefined && input.type !== type) throw new SecretTypeChangeError(name, type, input.type);
        if (!existing && !baseRecord && input.type === undefined && input.fields !== undefined && input.value === undefined) throw new SecretFieldsError({ type: 'a type is required to create a secret from fields' });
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
                const sealed = this.values.get(key);
                if (sealed === undefined) throw new SecretUnreadableError('unknown_key', existing.kid);
                current = this.fieldsOf(key, type, sealed);
            }
            content = buildSecretContent(type, type === 'text' ? { value: input.value } : (input.fields as Record<string, unknown>), current);
        }
        const changed = !!content && (!existing || this.values.get(key) !== content.sealed);
        if (dry) {
            if (existing?.managed) throw new SecretValueError(`${name} is managed by the server`, 'managed');
            const dates = this.datesOf(input, existing);
            const metaSame = !!existing && (baseRecord || input.description === undefined || input.description === (existing.description ?? '')) && dates.expiresAt === existing.expiresAt && dates.rotateEveryDays === existing.rotateEveryDays && dates.onExpiry === existing.onExpiry;
            return { action: !existing ? 'create' : changed || !metaSame ? 'update' : 'same', type, fields: content?.fieldNames ?? existing?.fields ?? [] };
        }
        return this.commit(key, existing, type, managed, input, changed ? content : undefined, baseRecord);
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
    private async commit(key: string, existing: CliSecretRecord | undefined, type: CliSecretType, managed: boolean, input: CliSecretSetOptions, content: SecretContent | undefined, baseRecord?: CliSecretRecord): Promise<CliSecretInfo> {
        const { name, environment } = splitSecretKey(key);
        // What an environment value shares with its secret: description and owner
        const description = baseRecord ? undefined : input.description !== undefined ? input.description || undefined : existing?.description;
        const owner = baseRecord ? baseRecord.owner : input.owner !== undefined ? input.owner : (existing?.owner ?? null);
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
            return this.noted(this.info(existing), 'none');
        }
        const metadataChanged =
            !!existing && (description !== existing.description || owner !== existing.owner || managed !== existing.managed || dates.expiresAt !== existing.expiresAt || dates.rotateEveryDays !== existing.rotateEveryDays || dates.onExpiry !== existing.onExpiry);
        const sealKey = this.sealingKey();
        const now = new Date(this.nowMs()).toISOString();
        const base: CliSecretRecord = { ...(existing ?? ({} as CliSecretRecord)), name, ...(environment ? { environment } : {}), owner, managed, createdAt: existing?.createdAt ?? now, updatedAt: now, format: 2, type };
        if (description !== undefined) base.description = description;
        else delete base.description;
        for (const field of ['expiresAt', 'rotateEveryDays', 'onExpiry'] as const) {
            if (dates[field] !== undefined) (base as unknown as Record<string, unknown>)[field] = dates[field];
            else delete base[field];
        }
        let record: CliSecretRecord;
        if (content) {
            const version = (existing?.version ?? 0) + 1;
            record = { ...base, version, rotatedAt: now, ...sealSecret(key, version, content.sealed, sealKey), fields: content.fieldNames };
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
        this.records.set(key, record);
        if (environment && !existing) this.reindex();
        if (content) {
            this.values.set(key, content.sealed);
            this.fieldCache.delete(key);
            this.redactSealed(type, content.sealed);
        }
        this.emit(name, 'set', record.owner, record.managed);
        this.options.publish?.(name, 'set', content ? 'value' : 'metadata');
        return this.noted(this.info(record), !existing ? 'created' : content ? (metadataChanged ? 'both' : 'value') : 'metadata');
    }

    /** What each answer of a put did (the answer object is the key), so a caller decides from what happened and never from timestamps. */
    private readonly changes = new WeakMap<CliSecretInfo, CliSecretChange>();
    private noted(info: CliSecretInfo, change: CliSecretChange): CliSecretInfo {
        this.changes.set(info, change);
        return info;
    }

    /** {@link put}, and what it did: `created`, `value` (a new version), `metadata`, `both`, or `none` (nothing differed). */
    async putWithChange(name: string, input: CliSecretPut): Promise<{ info: CliSecretInfo; change: CliSecretChange }> {
        const info = await this.put(name, input);
        return { info, change: this.changes.get(info) ?? 'none' };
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

    private async deleteNow(key: string): Promise<boolean> {
        const { name, environment } = splitSecretKey(key);
        const mountId = this.mountHost?.mountAt(name);
        if (mountId) {
            if (environment !== undefined) return false;
            if (!this.records.has(name)) return false;
            const done = await this.mountHost!.removeSecret(mountId, name);
            if (done) this.options.usage?.forget(name);
            return done;
        }
        const existing = this.records.get(key);
        // The base takes its environment values with it
        if (environment === undefined) {
            for (const env of this.envIndex.get(name) ?? []) {
                const envKey = secretKey(name, env);
                await this.options.store.delete(envKey);
                this.records.delete(envKey);
                this.values.delete(envKey);
                this.fieldCache.delete(envKey);
            }
        }
        const deleted = await this.options.store.delete(key);
        this.records.delete(key);
        this.values.delete(key);
        this.fieldCache.delete(key);
        this.reindex();
        if (environment === undefined) this.options.usage?.forget(name);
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
        return { record, sealed: openSecret(sealedOf(record, entry), this.keys.keys) };
    }

    private tryOpen(record: CliSecretRecord, entry: CliSecretHistoryEntry): string | undefined {
        try {
            return openSecret(sealedOf(record, entry), this.keys.keys);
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
        if (record.mount) return this.mountedVersions(record, paging);
        const type = record.type ?? 'text';
        const chain: Array<{ entry: CliSecretHistoryEntry; sealed: string | undefined; current: boolean }> = [
            { entry: this.historyEntryOf(record), sealed: this.values.get(name), current: true },
            ...(record.history ?? []).map((entry) => ({ entry, sealed: this.tryOpen(record, entry), current: false })),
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
        const mounted = this.records.get(name);
        if (mounted?.mount) return this.revealMountedVersion(mounted, version, field);
        const { record, sealed } = this.openVersion(name, version);
        const type = record.type ?? 'text';
        const value = type === 'text' ? (field === undefined ? sealed : undefined) : readSecretField(type, sealed, field);
        if (value === undefined) throw new SecretNotFoundError(`${name} has no field ${field}`);
        return value;
    }

    async restore(name: string, version: number, options: CliSecretSetOptions = {}): Promise<CliSecretInfo> {
        const mounted = this.records.get(name);
        if (mounted?.mount) return this.write(() => this.restoreMounted(mounted, version, options));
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
            if (record.mount) throw new CliSecretError('mounted', `${name} is in the mount ${record.mount}: versions are deleted in the backend`);
            if (version === record.version) throw new SecretValueError('the current version cannot be deleted');
            const history = (record.history ?? []).filter((h) => h.version !== version);
            if (history.length === (record.history ?? []).length) throw new SecretNotFoundError(`${name} has no version ${version}`);
            const next: CliSecretRecord = { ...record, format: 2, history };
            if (!history.length) delete next.history;
            await this.options.store.put(next, record.version);
            this.records.set(name, next);
            this.emit(name, 'set', next.owner, next.managed);
            this.options.publish?.(name, 'set', 'metadata');
        });
    }

    onChange(listener: Listener): () => void {
        const wrapped = (name: string, change: Change): void => listener(name, change);
        this.listeners.add(wrapped);
        return () => void this.listeners.delete(wrapped);
    }

    /** What the Console and `GET /secrets/status` show about the keys and the records. */
    status(visible: (record: CliSecretRecord) => boolean = () => true): CliSecretsStatus {
        const kid = this.current ? secretKid(this.current) : undefined;
        let unreadable = 0;
        let needsRekey = 0;
        for (const record of this.records.values()) {
            if (!visible(record)) continue;
            if (record.mount) {
                if (!this.served(keyOf(record))) unreadable++;
                continue;
            }
            if (!this.values.has(keyOf(record))) unreadable++;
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
                if (record.mount) continue;
                if (!this.values.has(keyOf(record))) {
                    unreadable++;
                    continue;
                }
                const wraps = (e: { name: string; environment?: string; version: number; kid: string; wrappedKey: string; value: string }): ReturnType<typeof rewrapSecret> => rewrapSecret(e as CliSecretRecord, this.keys.keys, key);
                let next = record;
                if (record.kid !== kid) next = { ...next, ...pickWrap(wraps(record)) };
                const history = (record.history ?? []).map((h) => {
                    if (h.kid === kid || !this.keys.keys.has(h.kid)) return h;
                    try {
                        return { ...h, ...pickWrap(wraps(sealedOf(record, h))) };
                    } catch (err) {
                        if (err instanceof SecretUnreadableError) return h;
                        throw err;
                    }
                });
                const historyChanged = history.some((h, i) => h !== record.history![i]);
                if (next === record && !historyChanged) continue;
                if (historyChanged) next = { ...next, history };
                await this.options.store.put(next, record.version);
                this.records.set(keyOf(record), next);
                rewrapped++;
            }
            return { rewrapped, unreadable };
        });
    }

    // Folders and rules (spec 1b.4)

    /** The folders with a record of their own, by path. */
    folderRecords(): CliSecretFolderRecord[] {
        return [...this.folderRecs.values()].map((f) => ({ ...f, rules: f.rules.map((r) => ({ subject: { ...r.subject }, actions: [...r.actions] })) })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }

    private needFolderStore(): Required<Pick<ICliSecretStore, 'putFolder' | 'deleteFolder'>> {
        const { putFolder, deleteFolder } = this.options.store;
        if (!putFolder || !deleteFolder) throw new CliSecretError('no_folder_store', 'this secrets store cannot keep folders');
        return { putFolder: putFolder.bind(this.options.store), deleteFolder: deleteFolder.bind(this.options.store) };
    }

    /** Makes or changes a folder record: a description, the rules of everything below it, whether the rules above still count. Fields left out stay. */
    async putFolder(path: string, input: { description?: string | null; rules?: CliSecretRule[]; inherit?: boolean }): Promise<{ folder: CliSecretFolderRecord; created: boolean }> {
        return this.write(async () => {
            const problem = path === SECRET_ROOT_FOLDER ? undefined : folderPathProblem(path);
            if (problem) throw new SecretValueError(problem);
            const problems: Record<string, string> = {};
            let rules: CliSecretRule[] | undefined;
            if (input.rules !== undefined) {
                const checked = checkSecretRules(input.rules);
                if ('problem' in checked) problems.rules = checked.problem;
                else rules = checked.rules;
            }
            if (input.description !== undefined && input.description !== null && (typeof input.description !== 'string' || input.description.length > 500)) problems.description = 'must be text of at most 500 characters';
            if (input.inherit !== undefined && typeof input.inherit !== 'boolean') problems.inherit = 'must be true or false';
            if (Object.keys(problems).length) throw new SecretFieldsError(problems);
            const { putFolder } = this.needFolderStore();
            const existing = this.folderRecs.get(path);
            if (!existing && path !== SECRET_ROOT_FOLDER && isReservedFirstSegment(path.split('/')[0])) throw new SecretValueError(`${path.split('/')[0]} is the name of a route of the API: a folder's path cannot start with it`);
            const now = new Date(this.nowMs()).toISOString();
            const folder: CliSecretFolderRecord = {
                path,
                ...(input.description === null ? {} : input.description !== undefined ? (input.description ? { description: input.description } : {}) : existing?.description ? { description: existing.description } : {}),
                rules: rules ?? existing?.rules ?? [],
                inherit: input.inherit ?? existing?.inherit ?? true,
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
            };
            await putFolder(folder);
            this.folderRecs.set(path, folder);
            this.reindex();
            this.options.publish?.(path, 'set', 'folder');
            return { folder, created: !existing };
        });
    }

    /** Deletes a folder record: only an empty one (no secret below it, no folder below it). False when there is none. */
    async deleteFolder(path: string): Promise<boolean> {
        return this.write(async () => {
            if (!this.folderRecs.has(path)) return false;
            const below = (p: string): boolean => p.startsWith(`${path}/`);
            if ([...this.records.values()].some((r) => !r.managed && below(`${secretFolderOf(r.name)}/`) || (!r.managed && secretFolderOf(r.name) === path))) throw new CliSecretError('not_empty', `the folder ${path} still holds secrets`);
            if ([...this.folderRecs.keys()].some(below)) throw new CliSecretError('not_empty', `the folder ${path} still holds folders`);
            const { deleteFolder } = this.needFolderStore();
            await deleteFolder(path);
            this.folderRecs.delete(path);
            this.reindex();
            this.options.publish?.(path, 'deleted', 'folder');
            return true;
        });
    }

    /** Sets the rules of a secret (and whether the rules above still count). A metadata change: no version. */
    async setRules(name: string, rules: CliSecretRule[], inherit?: boolean): Promise<CliSecretInfo> {
        return this.write(async () => {
            const existing = this.records.get(name);
            if (!existing || existing.environment) throw new SecretNotFoundError(`no secret ${name}`);
            if (existing.managed) throw new SecretValueError(`${name} is managed by the server and takes no rules`, 'managed');
            if (existing.mount) throw new CliSecretError('mounted', `${name} is in the mount ${existing.mount}: put the rule on its folder (a folder rule covers everything in the mount)`);
            const checked = checkSecretRules(rules);
            if ('problem' in checked) throw new SecretFieldsError({ rules: checked.problem });
            if (inherit !== undefined && typeof inherit !== 'boolean') throw new SecretFieldsError({ inherit: 'must be true or false' });
            const next: CliSecretRecord = { ...existing, format: 2, updatedAt: new Date(this.nowMs()).toISOString() };
            if (checked.rules.length) next.rules = checked.rules;
            else delete next.rules;
            const keep = inherit ?? existing.inherit !== false;
            if (keep) delete next.inherit;
            else next.inherit = false;
            await this.options.store.put(next, existing.version);
            this.records.set(name, next);
            this.reindex();
            this.emit(name, 'set', next.owner, next.managed);
            this.options.publish?.(name, 'set', 'rules');
            return this.info(next);
        });
    }

    /** Adds a rewriter of the references to renamed secrets (settings, connections). */
    addRenameRewriter(rewriter: SecretRenameRewriter): () => void {
        this.renameRewriters.push(rewriter);
        if (this.pendingRenames) void rewriter(this.pendingRenames).catch((err) => this.options.logger.warn(`secrets: could not rewrite the references after a completed rename: ${(err as Error).message}`));
        return () => void this.renameRewriters.splice(this.renameRewriters.indexOf(rewriter) >>> 0, 1);
    }

    /** Adds a scan for what still refers to a renamed secret and cannot be rewritten (flow definitions). */
    addReferenceScanner(scanner: SecretReferenceScanner): () => void {
        this.referenceScanners.push(scanner);
        return () => void this.referenceScanners.splice(this.referenceScanners.indexOf(scanner) >>> 0, 1);
    }

    /**
     * Renames a folder (spec 1b.4): every secret below it (versions and environment values too) is sealed again under its new name, since the
     * name is part of what the envelope authenticates; folder records move; the references in settings and connections are rewritten; what
     * still mentions an old name (flow definitions) is reported. All or nothing: a failure puts everything back.
     */
    async renameFolder(from: string, to: string): Promise<CliSecretFolderRename> {
        return this.write(async () => {
            for (const p of [from, to]) {
                const problem = folderPathProblem(p);
                if (problem) throw new SecretValueError(problem);
            }
            if (to === from || to.startsWith(`${from}/`)) throw new SecretValueError('the new path cannot be the folder itself or inside it');
            if (isReservedFirstSegment(to.split('/')[0])) throw new SecretValueError(`${to.split('/')[0]} is the name of a route of the API: a folder cannot be moved to a path that starts with it`);
            const crossing = [...(this.mountHost?.overlapping(from) ?? []), ...(this.mountHost?.overlapping(to) ?? [])];
            if (crossing.length) throw new CliSecretError('mounted', `the folder ${from} or ${to} holds or is inside the mount ${crossing[0]}: a mount's folder cannot be renamed or moved`);
            const inside = (name: string): boolean => name.startsWith(`${from}/`);
            const moving = [...this.records.values()].filter((r) => !r.managed && inside(r.name));
            const movingFolders = [...this.folderRecs.values()].filter((f) => f.path === from || inside(f.path));
            if (moving.length === 0 && movingFolders.length === 0) throw new SecretNotFoundError(`no folder ${from}`);
            const rename = (name: string): string => `${to}${name.slice(from.length)}`;
            for (const r of moving) {
                if (!isValidSecretName(rename(r.name))) throw new SecretValueError(`${rename(r.name)} would not be a valid secret name`);
                if (!r.environment && this.records.has(rename(r.name))) throw new CliSecretError('exists', `there is already a secret ${rename(r.name)}`);
            }
            for (const f of movingFolders) if (this.folderRecs.has(rename2(f.path, from, to)) && !movingFolders.some((m) => m.path === rename2(f.path, from, to))) throw new CliSecretError('exists', `there is already a folder ${rename2(f.path, from, to)}`);
            const sealKey = this.sealingKey();
            if (movingFolders.length) this.needFolderStore();
            // Open everything first: a record that cannot be opened cannot be moved
            const plans: Array<{ record: CliSecretRecord; next: CliSecretRecord }> = [];
            for (const record of moving) {
                const plain = this.values.get(keyOf(record));
                if (plain === undefined) throw new CliSecretError('unreadable', `${keyOf(record)} cannot be read with this server's keys, so it cannot be renamed`);
                const newName = rename(record.name);
                const newKey = secretKey(newName, record.environment);
                const history = (record.history ?? []).map((h) => {
                    const old = this.tryOpen(record, h);
                    if (old === undefined) throw new CliSecretError('unreadable', `version ${h.version} of ${keyOf(record)} cannot be read with this server's keys, so it cannot be renamed`);
                    return { ...h, ...sealSecret(newKey, h.version, old, sealKey) };
                });
                const next: CliSecretRecord = { ...record, name: newName, ...sealSecret(newKey, record.version, plain, sealKey), ...(history.length ? { history } : {}) };
                plans.push({ record, next });
            }
            const renames = new Map<string, string>(moving.filter((r) => !r.environment).map((r) => [r.name, rename(r.name)]));
            const done: CliSecretRecord[] = [];
            const doneFolders: string[] = [];
            const undos: Array<() => Promise<void>> = [];
            const journaled = !!this.options.store.putFolder && !!this.options.store.deleteFolder;
            let lastBeat = 0;
            const writeJournal = async (phase: 'writing' | 'deleting'): Promise<void> => {
                if (!journaled) return;
                lastBeat = this.nowMs();
                await this.options.store.putFolder!({
                    path: RENAME_JOURNAL,
                    rules: [],
                    inherit: true,
                    description: JSON.stringify({
                        phase,
                        instance: this.instance,
                        heartbeat: lastBeat,
                        olds: plans.map((p) => keyOf(p.record)),
                        news: plans.map((p) => keyOf(p.next)),
                        oldFolders: movingFolders.map((f) => f.path),
                        newFolders: movingFolders.map((f) => rename2(f.path, from, to)),
                        renames: [...renames],
                    }),
                });
            };
            /** The journal is this copy's own (no other copy recovered the rename while it wrote) and in the phase it should be in. */
            const journalIsMine = async (phase: 'writing' | 'deleting'): Promise<boolean> => {
                const entry = (await this.options.store.listFolders!()).find((f) => f.path === RENAME_JOURNAL);
                if (!entry) return false;
                try {
                    const data = JSON.parse(entry.description ?? '{}') as { instance?: string; phase?: string };
                    return data.instance === this.instance && data.phase === phase;
                } catch {
                    return false;
                }
            };
            /** Tells the other copies this rename is alive (between writes, not more often than the heartbeat). */
            const beat = async (): Promise<void> => {
                if (journaled && this.nowMs() - lastBeat >= RENAME_HEARTBEAT_MS) await writeJournal('writing');
            };
            const rollback = async (): Promise<void> => {
                for (const undo of undos.reverse()) await undo().catch(() => undefined);
                for (const n of done) {
                    this.records.delete(keyOf(n));
                    this.values.delete(keyOf(n));
                    await this.options.store.delete(keyOf(n)).catch(() => undefined);
                }
                this.reindex();
                for (const p of doneFolders) await this.options.store.deleteFolder?.(p).catch(() => undefined);
                // The journal of another copy (it took the rename over) is not ours to remove
                if (journaled && (await journalIsMine('writing').catch(() => true))) await this.options.store.deleteFolder!(RENAME_JOURNAL).catch(() => undefined);
            };
            let references: CliSecretFolderRename['references'] = { updated: 0 };
            this.renaming = true;
            // Released on every way out, an unexpected throw included: a stale journal is recovered by `refresh()` only while no rename of this copy is under way
            try {
                try {
                    // First on record: a restart that finds this knows what a half-done rename has to undo
                    await writeJournal('writing');
                    for (const { next } of plans) {
                        await this.options.store.put(next, 0);
                        done.push(next);
                        await beat();
                    }
                    for (const f of movingFolders) {
                        const moved: CliSecretFolderRecord = { ...f, path: rename2(f.path, from, to) };
                        await this.options.store.putFolder!(moved);
                        doneFolders.push(moved.path);
                        await beat();
                    }
                    // The new names are in memory beside the old ones while the references are rewritten (they are checked against the vault)
                    for (const { record, next } of plans) {
                        this.records.set(keyOf(next), next);
                        this.values.set(keyOf(next), this.values.get(keyOf(record)) ?? '');
                    }
                    this.reindex();
                    // Another copy may have taken the journal for a dead one and undone the rename: then the new names are gone and the old ones must stay
                    if (journaled && !(await journalIsMine('writing'))) throw new CliSecretError('conflict', 'the folder rename was interrupted by another copy of the server: nothing was changed');
                    // From here on the new names are complete: a restart finishes by removing the old ones (and the references follow them)
                    await writeJournal('deleting');
                    // A copy that took this rename for a dead one may have undone it between the check and the write above: the old names go only when every new one is still there
                    const present = new Set((await this.options.store.listFolders?.().catch(() => [])) ?.map((f) => f.path) ?? []);
                    let intact = doneFolders.every((p) => present.has(p));
                    for (const { next } of plans) intact = intact && !!(await this.options.store.get(keyOf(next)));
                    if (!intact) {
                        throw new CliSecretError('conflict', 'the folder rename was interrupted by another copy of the server: nothing was changed');
                    }
                    // The references follow the names only now that a restart would complete the rename (and rewrite them: see pendingRenames), so no rollback or
                    // restart leaves a reference on a name that is gone. A rewrite that fails undoes the others and the rename
                    for (const rewriter of this.renameRewriters) {
                        const result = await rewriter(renames);
                        if (result.undo) undos.push(result.undo);
                        references = { ...references, updated: references.updated + result.updated, ...(result.kind ? { [result.kind]: (references[result.kind] ?? 0) + result.updated } : {}) };
                    }
                } catch (err) {
                    // The journal is no longer this copy's (another copy took the rename over): it decides what the store ends as, so this copy
                    // touches neither the journal nor the keys and only forgets the new names in its memory
                    if (journaled && !(await journalIsMine('writing').catch(() => false)) && !(await journalIsMine('deleting').catch(() => false))) {
                        for (const undo of undos.reverse()) await undo().catch(() => undefined);
                        for (const n of done) {
                            this.records.delete(keyOf(n));
                            this.values.delete(keyOf(n));
                        }
                        this.reindex();
                        throw err;
                    }
                    // Back to "undo" before the new names go: a restart in the middle of this must not complete a rename that is being given up
                    if (journaled && (await journalIsMine('deleting').catch(() => false))) await writeJournal('writing').catch(() => undefined);
                    await rollback();
                    throw err;
                }
                // Everything new is in place: the old names go
                for (const { record } of plans) await this.options.store.delete(keyOf(record)).catch((err) => this.options.logger.warn(`secrets: could not remove ${keyOf(record)} after the rename: ${(err as Error).message}`));
                for (const f of movingFolders) await this.options.store.deleteFolder?.(f.path).catch((err) => this.options.logger.warn(`secrets: could not remove the folder ${f.path} after the rename: ${(err as Error).message}`));
                if (journaled) await this.options.store.deleteFolder!(RENAME_JOURNAL).catch(() => undefined);
                for (const { record, next } of plans) {
                    this.records.delete(keyOf(record));
                    this.values.delete(keyOf(record));
                    this.fieldCache.delete(keyOf(record));
                    if (!record.environment) this.options.usage?.rename(record.name, next.name);
                    void next;
                }
                for (const f of movingFolders) {
                    this.folderRecs.delete(f.path);
                    this.folderRecs.set(rename2(f.path, from, to), { ...f, path: rename2(f.path, from, to) });
                }
                this.reindex();
                for (const { record, next } of plans) {
                    this.emit(record.name, 'deleted', record.owner, record.managed);
                    this.emit(next.name, 'set', next.owner, next.managed);
                    if (!record.environment) {
                        this.options.publish?.(record.name, 'deleted', 'folder');
                        this.options.publish?.(next.name, 'set', 'folder');
                    }
                }
                const unrewritten: CliSecretFolderRename['unrewritten'] = [];
                for (const scanner of this.referenceScanners) unrewritten.push(...(await scanner([...renames.keys()]).catch(() => [])));
                return { renamed: plans.length, from, to, references, unrewritten };
            } finally {
                this.renaming = false;
            }
        });
    }

    /** A view for one plugin: reads shared secrets and its own, writes and deletes its own only. */
    scoped(pluginId: string): ICliSecrets {
        const subject: SecretSubject = { kind: 'plugin', id: pluginId };
        // A plugin sees what it owns and what is shared, unless a rule cuts it off (spec 1b.4)
        const mine = (record: CliSecretRecord | undefined): record is CliSecretRecord =>
            !!record && (record.owner === pluginId || (record.owner === null && !record.managed)) && this.permit(record.name, subject, 'use').allowed;
        const own = (name: string): CliSecretRecord | undefined => {
            const record = this.records.get(name);
            return mine(record) ? record : undefined;
        };
        const mustOwn = (key: string): void => {
            const name = splitSecretKey(key).name;
            const existing = this.records.get(name);
            if (existing && (existing.owner !== pluginId || existing.managed)) throw new SecretScopeError(name);
            if (existing) return;
            // A new name: not inside a mount (that writes to an outside backend), and not where the rules of the folders above do not let this plugin write
            if (this.mountHost?.mountAt(name) || !this.permit(name, subject, 'write').allowed) throw new SecretScopeError(name);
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
