/** The secrets vault: encrypted values that settings, connections and plugins refer to by name. */

/** The core service id of the vault. */
export const CLI_SECRETS_SERVICE = 'secrets';
/** A value that starts with this refers to the secret named after it (`secret://db:password`). */
export const CLI_SECRET_REFERENCE_PREFIX = 'secret://';
/** A secret's name (`:` separates namespaces; `config:` and `connection:` are reserved for managed secrets). */
export const CLI_SECRET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
/** The longest value, in UTF-8 bytes. */
export const CLI_SECRET_MAX_VALUE_BYTES = 65536;

/** True for a string that starts with `secret://`. */
export function isSecretReference(value: unknown): value is string {
    return typeof value === 'string' && value.startsWith(CLI_SECRET_REFERENCE_PREFIX);
}

/** The name in a reference: `secret://a:b` gives `a:b`. */
export function secretReferenceName(reference: string): string {
    return reference.slice(CLI_SECRET_REFERENCE_PREFIX.length);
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
}

/** A secret as stored: the envelope, never the plain value. */
export interface CliSecretRecord extends Omit<CliSecretInfo, 'readable'> {
    /** `base64(iv12 | ciphertext | tag16)` of the data key under the master key. */
    wrappedKey: string;
    /** `base64(iv12 | ciphertext | tag16)` of the value under the data key. */
    value: string;
}

export interface CliSecretFilter {
    page?: number;
    size?: number;
    /** Case-insensitive text in the name or description. */
    q?: string;
    /** `null`: shared secrets only; a plugin id: that plugin's. */
    owner?: string | null;
    managed?: boolean;
}

export interface CliSecretSetOptions {
    description?: string;
    owner?: string | null;
    managed?: boolean;
}

/** The vault. The sync members read the in-memory map the vault keeps current. */
export interface ICliSecrets {
    get(name: string): Promise<string | undefined>;
    getSync(name: string): string | undefined;
    /** `secret://name` gives the value, anything else gives itself. */
    resolve(valueOrReference: string): Promise<string | undefined>;
    resolveSync(valueOrReference: string): string | undefined;
    describe(name: string): Promise<CliSecretInfo | undefined>;
    list(filter?: CliSecretFilter): Promise<{ items: CliSecretInfo[]; total: number }>;
    set(name: string, value: string, options?: CliSecretSetOptions): Promise<CliSecretInfo>;
    delete(name: string): Promise<boolean>;
    onChange(listener: (name: string, change: 'set' | 'deleted') => void): () => void;
}

/** Where the records are kept. */
export interface ICliSecretStore {
    /** True when several copies of a server see the same records. */
    readonly shared: boolean;
    list(): Promise<CliSecretRecord[]>;
    get(name: string): Promise<CliSecretRecord | undefined>;
    /** `expectedVersion`: the version the stored record must have now (0: it must not exist); else {@link SecretConflictError}. */
    put(record: CliSecretRecord, expectedVersion?: number): Promise<void>;
    delete(name: string): Promise<boolean>;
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
    constructor(message: string) {
        super('invalid', message);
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
