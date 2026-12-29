/** The secrets vault: encrypted values that settings, connections and plugins refer to by name. */

/** The core service id of the vault. */
export const CLI_SECRETS_SERVICE = 'secrets';
/** A value that starts with this refers to the secret named after it (`secret://db:password`). */
export const CLI_SECRET_REFERENCE_PREFIX = 'secret://';
/** A secret's name (`:` separates namespaces; `config:` and `connection:` are reserved for managed secrets). */
export const CLI_SECRET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
/** The longest value, in UTF-8 bytes. */
export const CLI_SECRET_MAX_VALUE_BYTES = 65536;
/** The longest sealed content of a certificate or a file secret, in UTF-8 bytes. */
export const CLI_SECRET_MAX_LARGE_BYTES = 262144;
/** What a name may hold between the `/`s of a path. */
export const CLI_SECRET_SEGMENT_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
/** At most this many segments and characters in a path name. */
export const CLI_SECRET_MAX_SEGMENTS = 8;
export const CLI_SECRET_MAX_PATH_LENGTH = 200;
/** One-segment names the vault does not create: they are routes of the API (`GET /secrets/status`). */
export const CLI_SECRET_RESERVED_NAMES: readonly string[] = ['status', 'folders', 'overview', 'generate', 'migrate', 'rekey', 'import', 'export', 'restore'];

/** The words of the routes of the API: no new secret's name starts with one as its first segment (`folders/x`), nor is one a name by itself. */
export const CLI_SECRET_RESERVED_FIRST_SEGMENTS: readonly string[] = ['folders', 'environments', 'overview', 'import', 'export', 'restore', 'generate', '-'];

/** What a reference to a secret that is missing, hidden, not for the caller, not shareable or an environment record (`name@env`) answers to anyone who is not an administrator: one message, so a reference tells nothing. */
export const CLI_SECRET_REFERENCE_REFUSAL = 'that secret does not exist or you may not use it';

/**
 * Whether a string is a secret name: a first-round name ({@link CLI_SECRET_NAME_PATTERN}, `:` allowed, no `/`) or a path of 1 to 8
 * segments of `[A-Za-z0-9._-]` (1 to 64 characters, never `-`, `.` or `..`), at most 200 characters.
 */
export function isValidSecretName(name: unknown): name is string {
    if (typeof name !== 'string' || name === '') return false;
    if (CLI_SECRET_NAME_PATTERN.test(name)) return true;
    if (name.length > CLI_SECRET_MAX_PATH_LENGTH) return false;
    const segments = name.split('/');
    if (segments.length > CLI_SECRET_MAX_SEGMENTS) return false;
    return segments.every((s) => CLI_SECRET_SEGMENT_PATTERN.test(s) && s !== '-' && s !== '.' && s !== '..');
}

/** The folder of a name: everything before its last `/`, empty for a name without one. */
export function secretFolderOf(name: string): string {
    const at = name.lastIndexOf('/');
    return at < 0 ? '' : name.slice(0, at);
}

/** The last segment of a name. */
export function secretLeafOf(name: string): string {
    return name.slice(name.lastIndexOf('/') + 1);
}

/** An environment's name (spec 1b.6): lower case letters, digits and `-`, 1 to 32 characters. */
export const CLI_SECRET_ENVIRONMENT_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Whether a string is an environment name. */
export function isValidSecretEnvironment(env: unknown): env is string {
    return typeof env === 'string' && CLI_SECRET_ENVIRONMENT_PATTERN.test(env);
}

/**
 * The key a record is stored under: the name for the base, `<name>@<environment>` for a value of an environment (`@` is no character of a
 * name, so keys never collide). The vault's methods take a key wherever they take a name.
 */
export function secretKey(name: string, environment?: string | null): string {
    return environment ? `${name}@${environment}` : name;
}

/** A key taken apart: the name and, for an environment record, its environment. */
export function splitSecretKey(key: string): { name: string; environment?: string } {
    const at = key.lastIndexOf('@');
    return at < 0 ? { name: key } : { name: key.slice(0, at), environment: key.slice(at + 1) };
}

/** Who a rule is for. */
export type CliSecretSubjectKind = 'user' | 'group' | 'plugin' | 'flow' | 'token';
export const CLI_SECRET_SUBJECT_KINDS: readonly CliSecretSubjectKind[] = ['user', 'group', 'plugin', 'flow', 'token'];
/** What a rule can give: `use` (resolve at run time), `read` (see it listed), `reveal`, `write`, `admin` (rules and deletion). */
export type CliSecretAction = 'use' | 'read' | 'reveal' | 'write' | 'admin';
export const CLI_SECRET_ACTIONS: readonly CliSecretAction[] = ['use', 'read', 'reveal', 'write', 'admin'];

/** One rule of a folder or a secret. */
export interface CliSecretRule {
    subject: { kind: CliSecretSubjectKind; id: string };
    actions: CliSecretAction[];
}

/** A folder with a record of its own (a path prefix; spec 1b.4): a description and the rules of everything below it. */
export interface CliSecretFolderRecord {
    path: string;
    description?: string;
    rules: CliSecretRule[];
    /** False: the rules of the folders above are ignored for what is below. Default true. */
    inherit: boolean;
    createdAt?: string;
    updatedAt?: string;
}

/** What a secret holds: one text, or fields (`login`, `keyvalue`, `certificate`, `file`), or a JSON document. */
export type CliSecretType = 'text' | 'login' | 'keyvalue' | 'json' | 'certificate' | 'file';
export const CLI_SECRET_TYPES: readonly CliSecretType[] = ['text', 'login', 'keyvalue', 'json', 'certificate', 'file'];

/** True for a string that starts with `secret://`. */
export function isSecretReference(value: unknown): value is string {
    return typeof value === 'string' && value.startsWith(CLI_SECRET_REFERENCE_PREFIX);
}

/** The name in a reference: `secret://a:b` gives `a:b` (`secret://a/b#field` gives `a/b`). */
export function secretReferenceName(reference: string): string {
    const rest = reference.slice(CLI_SECRET_REFERENCE_PREFIX.length);
    const at = rest.indexOf('#');
    return at < 0 ? rest : rest.slice(0, at);
}

/** A reference taken apart: the name before the first `#` and, when there is one, the field after it (possibly empty). Undefined for text that is no reference. */
export function parseSecretReference(text: unknown): { name: string; field?: string } | undefined {
    if (!isSecretReference(text)) return undefined;
    const rest = (text as string).slice(CLI_SECRET_REFERENCE_PREFIX.length);
    const at = rest.indexOf('#');
    return at < 0 ? { name: rest } : { name: rest.slice(0, at), field: rest.slice(at + 1) };
}

/** The reference to a secret: `a:b` gives `secret://a:b`. */
export function secretReference(name: string): string {
    return `${CLI_SECRET_REFERENCE_PREFIX}${name}`;
}

/** What is known of a secret without its value. */
export interface CliSecretInfo {
    name: string;
    description?: string;
    /** `null`: shared, anything may reference it; else the id of the plugin that owns it. */
    owner: string | null;
    /** Created by the server for a setting or a connection field; removed with its owner record. */
    managed: boolean;
    /** Grows with every change. */
    version: number;
    createdAt: string;
    updatedAt: string;
    /** When the value last changed. */
    rotatedAt: string;
    /** The master key the record is wrapped under. */
    kid: string;
    /** False when the record cannot be opened (its key is unknown or it failed authentication). */
    readable: boolean;
    /** What it holds (first-round records are `text`). */
    type: CliSecretType;
    /** The names of its fields (a `json` secret: the top-level keys of an object); `text` has none. */
    fields: string[];
    /** A certificate's public part, parsed when it was stored. */
    certificate?: CliSecretCertificateInfo;
    /** A file's name, type and size in bytes. */
    file?: { fileName: string; contentType: string; size: number };
    /** When the secret expires (a certificate's `notAfter` when it has none of its own is used for the status). */
    expiresAt?: string;
    /** The secret is meant to change at least this often (1 to 3650 days). */
    rotateEveryDays?: number;
    /** `rotatedAt` plus `rotateEveryDays`. */
    rotationDueAt?: string;
    /** What an expired secret does: `warn` still resolves, `block` leaves it unresolved. */
    onExpiry: CliSecretOnExpiry;
    /** Where it stands against its dates. */
    status: CliSecretStatus;
    /** The last time anything used it (from the usage counters, 90 days back). */
    lastUsedAt?: string;
    /** The environments that have a value of their own besides the base (a base record only). */
    environments?: string[];
    /** In a resolved list or read: the value shown is the base one because the environment has none of its own. */
    fallback?: true;
    /** The environment this record is the value of (an environment record only; `name` is the secret's name). */
    environment?: string;
    /** The id of the mount this secret comes from (an external backend, spec 1b.8); its value lives in memory only. */
    mount?: string;
    /** A mounted secret the server may not change in the backend (read-only mount or backend). */
    mountReadOnly?: true;
    /** A mounted secret whose last refresh failed: the value shown is the last one read. */
    stale?: true;
    /** A mounted secret the backend no longer has (its local metadata is kept until removed). */
    missing?: true;
}

/** What an expired secret does. */
export type CliSecretOnExpiry = 'warn' | 'block';
export const CLI_SECRET_ON_EXPIRY: readonly CliSecretOnExpiry[] = ['warn', 'block'];

/** The parsed public part of a certificate secret (kept in the record, unencrypted). */
export interface CliSecretCertificateInfo {
    subject: string;
    issuer: string;
    notBefore: string;
    notAfter: string;
    fingerprint256: string;
}

/** A replaced version of a secret: its envelope as it was, who made it and what it held. */
export interface CliSecretHistoryEntry {
    version: number;
    kid: string;
    wrappedKey: string;
    value: string;
    createdAt: string;
    createdBy?: string;
    comment?: string;
    fields: string[];
}

/** A secret as stored: the envelope, never the plain value. A record of the first round has none of the optional fields. */
export interface CliSecretRecord extends Omit<CliSecretInfo, 'readable' | 'type' | 'fields' | 'onExpiry' | 'status' | 'rotationDueAt' | 'lastUsedAt' | 'environments'> {
    onExpiry?: CliSecretOnExpiry;
    /** The access rules of the secret (a base record only; managed secrets take none). */
    rules?: CliSecretRule[];
    /** False: the rules of the folders above are ignored for this secret. */
    inherit?: boolean;
    /** `base64(iv12 | ciphertext | tag16)` of the data key under the master key. */
    wrappedKey: string;
    /** `base64(iv12 | ciphertext | tag16)` of the value under the data key. */
    value: string;
    /** 2 once the record was written by the second round. */
    format?: number;
    type?: CliSecretType;
    fields?: string[];
    /** Who made the current version, and the comment they gave. */
    versionBy?: string;
    versionComment?: string;
    /** The replaced versions, newest first. */
    history?: CliSecretHistoryEntry[];
}

/** One entry of a secret's version list: never a value. */
export interface CliSecretVersionInfo {
    version: number;
    createdAt: string;
    createdBy?: string;
    comment?: string;
    current: boolean;
    fields: string[];
    /** The names of the fields whose value differs from the version before it. */
    changedFields: string[];
    readable: boolean;
}

export interface CliSecretFilter {
    page?: number;
    size?: number;
    /** Case-insensitive text in the name or description. */
    q?: string;
    /** `null`: shared secrets only; a plugin id: that plugin's. */
    owner?: string | null;
    managed?: boolean;
    /** The folder and everything below it (a path as `GET /secrets/folders` gives it; `''` is the root; `$settings` and `$connections` the managed ones). */
    folder?: string;
    /** With `folder`: only the secrets directly in it. */
    direct?: boolean;
    type?: CliSecretType;
    /** Only the secrets that cannot be read (`false`) or that can (`true`). */
    readable?: boolean;
    /** Only the secrets in this state (see `status` of a secret). */
    status?: CliSecretStatus;
    /** Only the secrets nothing used in the last 90 days. */
    neverUsed?: boolean;
    /** Lists the values of this environment (each with its own state) instead of the base values. */
    environment?: string;
    /** With `environment`: every secret the environment resolves (its own value, else the base value, marked `fallback`). */
    resolved?: boolean;
    sort?: 'name' | 'updatedAt' | 'lastUsedAt' | 'expiresAt';
    dir?: 'asc' | 'desc';
}

/** Where a secret stands against its expiry and rotation dates. */
export type CliSecretStatus = 'ok' | 'due_soon' | 'overdue' | 'expired';
export const CLI_SECRET_STATUSES: readonly CliSecretStatus[] = ['ok', 'due_soon', 'overdue', 'expired'];

export interface CliSecretSetOptions {
    description?: string;
    owner?: string | null;
    managed?: boolean;
    /** Who makes the change and why: kept with the version. */
    by?: string;
    comment?: string;
    /** When it expires; `null` removes the date. */
    expiresAt?: string | null;
    /** 1 to 3650; `null` removes it. */
    rotateEveryDays?: number | null;
    onExpiry?: CliSecretOnExpiry;
}

/** A write of a secret of any type: the value of a `text` secret, or the fields of the others (an update names the fields it changes, `null` removes one). */
export interface CliSecretPut extends CliSecretSetOptions {
    type?: CliSecretType;
    value?: string;
    fields?: Record<string, unknown>;
    /** The version the writer saw; another one is a {@link SecretVersionConflictError}. */
    expectedVersion?: number;
}

/** The vault. The sync members read the in-memory map the vault keeps current. */
export interface ICliSecrets {
    /** The value; `field` reads one field of a typed secret (without it: the text, a login's password, else the JSON text). */
    get(name: string, field?: string): Promise<string | undefined>;
    getSync(name: string, field?: string): string | undefined;
    /** `secret://name` gives the value, anything else gives itself. */
    resolve(valueOrReference: string): Promise<string | undefined>;
    resolveSync(valueOrReference: string): string | undefined;
    describe(name: string): Promise<CliSecretInfo | undefined>;
    list(filter?: CliSecretFilter): Promise<{ items: CliSecretInfo[]; total: number }>;
    set(name: string, value: string, options?: CliSecretSetOptions): Promise<CliSecretInfo>;
    /** Creates or changes a secret of any type; a metadata-only write (no value, no fields) makes no version. */
    put(name: string, input: CliSecretPut): Promise<CliSecretInfo>;
    delete(name: string): Promise<boolean>;
    /** The versions, newest first (the current one first), paged. */
    versions(name: string, paging?: { page?: number; size?: number }): Promise<{ items: CliSecretVersionInfo[]; total: number }>;
    /** The value (or one field) of a version. */
    revealVersion(name: string, version: number, field?: string): Promise<string>;
    /** Makes a new version with the value of an old one. */
    restore(name: string, version: number, options?: CliSecretSetOptions): Promise<CliSecretInfo>;
    /** Removes a version from the history (not the current one). */
    deleteVersion(name: string, version: number): Promise<void>;
    onChange(listener: (name: string, change: 'set' | 'deleted') => void): () => void;
}

/** Where the records are kept. */
export interface ICliSecretStore {
    /** True when several copies of a server see the same records. */
    readonly shared: boolean;
    /** Every record, the environment ones too (see {@link secretKey}). */
    list(): Promise<CliSecretRecord[]>;
    /** By key: the name for a base record, `<name>@<environment>` for an environment one. */
    get(key: string): Promise<CliSecretRecord | undefined>;
    /** `expectedVersion`: the version the stored record must have now (0: it must not exist); else {@link SecretConflictError}. */
    put(record: CliSecretRecord, expectedVersion?: number): Promise<void>;
    delete(key: string): Promise<boolean>;
    /** The folder records (rules and descriptions). A store without these three cannot keep folders: rules on folders are then refused. */
    listFolders?(): Promise<CliSecretFolderRecord[]>;
    putFolder?(folder: CliSecretFolderRecord): Promise<void>;
    deleteFolder?(path: string): Promise<boolean>;
}

/** Why a vault call failed (`code` is what the API answers with). */
export class CliSecretError extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = new.target.name;
    }
}

/** A record that cannot be opened: its key is not known (`unknown_key`, `kid` says which) or it failed authentication (`tampered`). */
export class SecretUnreadableError extends CliSecretError {
    constructor(
        readonly reason: 'unknown_key' | 'tampered',
        readonly kid: string,
    ) {
        super(
            reason,
            reason === 'unknown_key' ? `the secret needs the master key ${kid}, which is not known` : 'the secret failed authentication',
        );
    }
}

/** A plugin's view of the vault wrote or deleted a secret that is not its own. */
export class SecretScopeError extends CliSecretError {
    constructor(name: string) {
        super('scope', `the secret ${name} belongs to another plugin or is shared`);
    }
}

/** The vault has no master key it may use: nothing can be written (code `no_key`). */
export class SecretNoKeyError extends CliSecretError {
    constructor(message = 'the secrets vault has no master key: set QCLI_SECRETS_KEY') {
        super('no_key', message);
    }
}

/** The stored record changed since it was read. */
export class SecretConflictError extends CliSecretError {
    constructor(name: string) {
        super('conflict', `the secret ${name} was changed meanwhile`);
    }
}

/** A name or value the vault refuses (code `invalid`). */
export class SecretValueError extends CliSecretError {
    constructor(message: string, code = 'invalid') {
        super(code, message);
    }
}

/** Fields the vault refuses, by field name (`fields` never holds a value; the key `fields` is the set as a whole, `$` a json document). */
export class SecretFieldsError extends SecretValueError {
    constructor(readonly fields: Record<string, string>) {
        super(Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('; ') || 'the fields are not valid');
    }
}

/** The content is over the limit of its type (code `too_large`). */
export class SecretTooLargeError extends SecretValueError {
    constructor(message: string) {
        super(message, 'too_large');
    }
}

/** A secret's type cannot change (code `type_change`). */
export class SecretTypeChangeError extends CliSecretError {
    constructor(name: string, from: string, to: string) {
        super('type_change', `the secret ${name} is a ${from} secret and cannot become a ${to} secret`);
    }
}

/** The writer saw another version than the current one (code `version_conflict`). */
export class SecretVersionConflictError extends CliSecretError {
    constructor(name: string, expected: number, actual: number) {
        super('version_conflict', `the secret ${name} is at version ${actual}, not ${expected}`);
    }
}

/** The rules give the caller no right to do this (code `forbidden`; a secret the caller may not read answers `not_found`). */
export class SecretForbiddenError extends CliSecretError {
    constructor(message: string) {
        super('forbidden', message);
    }
}

/** A secret, a version or a field that does not exist (code `not_found`). */
export class SecretNotFoundError extends CliSecretError {
    constructor(message: string) {
        super('not_found', message);
    }
}

/** The event that tells the other copies of a server a secret changed (`{ name, change, origin }`, never a value). */
export const CLI_SECRETS_CHANGED_EVENT = 'secrets:changed';
/** What a registered value is replaced with in log output. */
export const CLI_SECRET_MASK = '••••';

const REDACTIONS_KEY = Symbol.for('qodalis.cli-server.secret-redactions');
type Redactions = { values: Set<string>; ordered?: string[] };
/** One registry per process, shared by every copy of this package (plugins carry their own). */
function redactions(): Redactions {
    const holder = globalThis as unknown as Record<symbol, Redactions | undefined>;
    return (holder[REDACTIONS_KEY] ??= { values: new Set<string>() });
}

/** Registers a value the server must never print (log lines, errors); values shorter than 8 characters are ignored. */
export function registerSecretRedaction(value: string): void {
    if (typeof value !== 'string' || value.length < 8) return;
    const r = redactions();
    if (r.values.has(value)) return;
    r.values.add(value);
    r.ordered = undefined;
}

/** Text with every registered value replaced by {@link CLI_SECRET_MASK} (longest first). */
export function redactSecretValues(text: string): string {
    const r = redactions();
    if (r.values.size === 0 || typeof text !== 'string' || text === '') return text;
    const ordered = (r.ordered ??= [...r.values].sort((a, b) => b.length - a.length));
    let out = text;
    for (const value of ordered) if (out.includes(value)) out = out.split(value).join(CLI_SECRET_MASK);
    return out;
}
