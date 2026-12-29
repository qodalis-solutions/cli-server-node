import {
    CLI_CONNECTION_NAME_PATTERN,
    CliConnectionError,
    connectionSecretName,
    isCliConfigSecretRef,
    matchesText,
    pageOf,
    secretReference,
    validateCliConfigValue,
    type CliConfigConnectionDeclaration,
    type CliConfigSettingDefinition,
    type CliConfigValue,
    type CliConnectionChange,
    type CliConnectionInput,
    type CliConnectionOrigin,
    type CliConnectionRecord,
    type CliConnectionTestResult,
    type CliConnectionTester,
    type CliConnectionTypeDescriptor,
    type CliConnectionUse,
    type CliPluginLogger,
    type CliResolvedConnection,
    type CliStoredConnection,
    type ICliConnectionStore,
    type ICliConnections,
} from '@qodalis/cli-server-abstractions';
import type { CliSecrets, CliSecretUse } from '../secrets/cli-secrets';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BUILTIN_CONNECTION_TYPES, composeConnectionString, withFieldDefaults } from './connection-types';
import { scrubMessage, testReachable } from './connection-test';
import type { SecretPerson } from '../secrets/secret-access';
import { ENDPOINT_CHANGED, SECRET_REFERENCE_REFUSAL, referenceProblem, secretsToEnterAgain } from '../secrets/secret-references';

export interface CliConnectionsOptions {
    store: ICliConnectionStore;
    /** The vault: secret fields are its managed secrets `connection:<name>:<key>` (the unscoped service). */
    secrets: CliSecrets;
    logger: CliPluginLogger;
    /** The data folder (a relative sqlite file resolves under `<dataDir>/connections/`). */
    dataDir?: string;
    /** Tells the other copies (the `connections:changed` event); called after every write of this service. */
    publish?: (name: string, change: CliConnectionChange) => void;
    /** How often a shared store is read again for the writes of other copies (default 30000). */
    refreshMs?: number;
    /** The time limit of a test (default 10000). */
    testTimeoutMs?: number;
}

type Listener = (name: string, change: CliConnectionChange) => void;
type SettingValue = CliConfigValue | { secretRef: string } | null;

/** A connection declared in code or by a plugin: in memory only. */
interface External {
    name: string;
    type: string;
    kind: string;
    origin: 'code' | 'plugin';
    opaque: boolean;
    description?: string;
    settings: Record<string, CliConfigValue>;
    /** Secret fields: a literal (kept in memory, never shown) or a reference to a shared secret. */
    secrets: Record<string, string | { secretRef: string }>;
    createdAt: string;
    lastTest?: { ok: boolean; at: string; message?: string };
}

type SecretOp = { key: string; op: 'set'; value: string } | { key: string; op: 'ref'; ref: string } | { key: string; op: 'clear' };

interface Plan {
    settings: Record<string, CliConfigValue>;
    secrets: Record<string, { secretRef?: string }>;
    ops: SecretOp[];
}

const RESERVED_NAMES = new Set(['none', 'default']);
/**
 * The format of the `upgraded` record. Its meaning changed once (2: an upgraded plugin holds an explicit value in every connection setting, never an
 * empty one): a record without this entry is read as empty, so an install that ran the first format upgrades again.
 */
const UPGRADE_FORMAT = 'format:2';
/** Recorded once the defaults were chosen after the upgrade of every plugin (a start that stopped before it chooses them again). */
const UPGRADE_SETTLED = 'settled';
/** `era:<ISO time>`: the connections era began (the one global marker, written once). From then on a plugin without an upgrade record is new. */
const UPGRADE_ERA = 'era:';
const text = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const isEmpty = (v: unknown): boolean => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** Why a connection name is refused, or undefined. */
export function connectionNameProblem(name: unknown): string | undefined {
    if (typeof name !== 'string' || !CLI_CONNECTION_NAME_PATTERN.test(name)) {
        return 'a name starts with a letter or digit and holds letters, digits, _ . and - (at most 64 characters)';
    }
    if (RESERVED_NAMES.has(name.toLowerCase())) return `${name} is reserved`;
    return undefined;
}

/**
 * The connections service: stored records plus the ones code and plugins declare, held in memory so consumers resolve them synchronously.
 * Secret fields live in the vault; a record holds only references. A shared store is read again every `refreshMs` for the writes of other copies.
 */
export class CliConnections implements ICliConnections {
    private stored = new Map<string, CliStoredConnection>();
    private defaults: Record<string, string> = {};
    private upgradedIds: string[] = [];
    private settledFlag = false;
    /** Something to record is not written yet (a server with no connections creates no file): the first connection or upgraded plugin writes it. */
    private recordPending = false;
    private eraSince: string | undefined;
    private eraPersisted = false;
    private eraDecided: boolean | undefined;
    private readonly externals = new Map<string, External>();
    private readonly codeDefaults = new Map<string, string>();
    private readonly typeMap = new Map<string, CliConnectionTypeDescriptor>();
    private readonly testers = new Map<string, CliConnectionTester>();
    private readonly usageProviders: Array<(name: string) => CliConnectionUse[]> = [];
    private readonly listeners = new Set<Listener>();
    private timer?: ReturnType<typeof setInterval>;
    private queue: Promise<unknown> = Promise.resolve();
    private lastStamp = 0;

    constructor(private readonly options: CliConnectionsOptions) {
        for (const type of BUILTIN_CONNECTION_TYPES) this.typeMap.set(type.id, type);
    }

    // Lifecycle

    /** Loads the store; a shared one is then read again every `refreshMs`. */
    async start(): Promise<void> {
        await this.load(false);
        this.stop();
        if (this.options.store.shared) {
            this.timer = setInterval(() => {
                this.refresh().catch((err) => this.options.logger.warn(`connections: refresh failed: ${(err as Error).message}`));
            }, this.options.refreshMs ?? 30000);
            this.timer.unref();
        }
    }

    /** Reads the store again (writes of other copies) and announces what differs. */
    async refresh(): Promise<void> {
        await this.load(true);
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    private async load(notify: boolean): Promise<void> {
        const doc = await this.options.store.load();
        const before = this.stored;
        const beforeDefaults = this.defaults;
        this.stored = new Map(doc.items.map((r) => [r.name, r]));
        this.defaults = doc.defaults;
        const formatted = doc.upgraded.includes(UPGRADE_FORMAT);
        this.upgradedIds = formatted ? doc.upgraded.filter((id) => id !== UPGRADE_FORMAT && id !== UPGRADE_SETTLED && !id.startsWith(UPGRADE_ERA)) : [];
        this.settledFlag = formatted && doc.upgraded.includes(UPGRADE_SETTLED);
        const era = formatted ? doc.upgraded.find((id) => id.startsWith(UPGRADE_ERA)) : undefined;
        if (era) {
            this.eraSince = era.slice(UPGRADE_ERA.length);
            this.eraPersisted = true;
        }
        if (!notify) return;
        for (const [name, record] of this.stored) {
            const old = before.get(name);
            if (!old) this.emit(name, 'created');
            else if (old.version !== record.version || old.updatedAt !== record.updatedAt) this.emit(name, 'updated');
        }
        for (const name of before.keys()) if (!this.stored.has(name)) this.emit(name, 'deleted');
        for (const [kind, name] of Object.entries(this.defaults)) if (beforeDefaults[kind] !== name && this.stored.has(name)) this.emit(name, 'default');
    }

    private emit(name: string, change: CliConnectionChange): void {
        for (const listener of [...this.listeners]) {
            try {
                listener(name, change);
            } catch (err) {
                this.options.logger.warn(`connections: a change listener failed: ${(err as Error).message}`);
            }
        }
    }

    private changed(name: string, change: CliConnectionChange): void {
        this.emit(name, change);
        this.options.publish?.(name, change);
    }

    onChange(listener: Listener): () => void {
        this.listeners.add(listener);
        return () => void this.listeners.delete(listener);
    }

    /** Writes of this service run one after the other. */
    private write<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.queue.then(fn, fn);
        this.queue = run.catch(() => undefined);
        return run;
    }

    /** A timestamp that grows with every call, so "oldest" is well defined within one copy. */
    private stamp(): string {
        this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
        return new Date(this.lastStamp).toISOString();
    }

    // Types and testers

    types(): CliConnectionTypeDescriptor[] {
        return [...this.typeMap.values()];
    }

    /** Adds a type (a plugin's: any kind). Throws when the id is taken. */
    addType(descriptor: CliConnectionTypeDescriptor): void {
        if (!descriptor || typeof descriptor.id !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(descriptor.id)) throw new Error(`invalid connection type id: ${descriptor?.id}`);
        if (typeof descriptor.kind !== 'string' || !descriptor.kind) throw new Error(`connection type ${descriptor.id} needs a kind`);
        if (this.typeMap.has(descriptor.id)) throw new Error(`connection type already registered: ${descriptor.id}`);
        this.typeMap.set(descriptor.id, descriptor);
    }

    /** Registers what tries a connection of the type (a driver plugin's). Throws when the type already has one. */
    addTester(type: string, tester: CliConnectionTester): void {
        if (this.testers.has(type)) throw new Error(`a connection tester is already registered for ${type}`);
        this.testers.set(type, tester);
    }

    /** True when a plugin registered a tester for the type (else a test only checks that the host answers). */
    testable(type: string): boolean {
        return this.testers.has(type);
    }

    private descriptor(type: string): CliConnectionTypeDescriptor | undefined {
        return this.typeMap.get(type);
    }

    // Reads

    private secretKeys(descriptor: CliConnectionTypeDescriptor | undefined, fallback: string[] = []): string[] {
        return descriptor ? descriptor.fields.filter((f) => f.type === 'secret').map((f) => f.key) : fallback;
    }

    private recordOf(rec: CliStoredConnection): CliConnectionRecord {
        const d = this.descriptor(rec.type);
        const secrets: CliConnectionRecord['secrets'] = {};
        for (const key of this.secretKeys(d, Object.keys(rec.secrets))) {
            const own = rec.secrets[key];
            if (!own) secrets[key] = { isSet: false };
            else if (own.secretRef) secrets[key] = { isSet: this.options.secrets.describeSync(own.secretRef) !== undefined, secretRef: own.secretRef };
            else secrets[key] = { isSet: this.options.secrets.describeSync(connectionSecretName(rec.name, key)) !== undefined };
        }
        const plain = d ? withFieldDefaults({ ...d, fields: d.fields.filter((f) => f.type !== 'secret') }, rec.settings) : { ...rec.settings };
        return {
            name: rec.name,
            type: rec.type,
            kind: rec.kind,
            ...(rec.description ? { description: rec.description } : {}),
            settings: plain,
            secrets,
            isDefault: this.defaultName(rec.kind) === rec.name,
            origin: 'stored',
            version: rec.version,
            createdAt: rec.createdAt,
            updatedAt: rec.updatedAt,
            ...(rec.lastTest ? { lastTest: rec.lastTest } : {}),
        };
    }

    private externalRecord(e: External): CliConnectionRecord {
        const d = this.descriptor(e.type);
        const secrets: CliConnectionRecord['secrets'] = {};
        for (const key of this.secretKeys(d, Object.keys(e.secrets))) {
            const value = e.secrets[key];
            if (value === undefined) secrets[key] = { isSet: false };
            else if (typeof value === 'object') secrets[key] = { isSet: this.options.secrets.describeSync(value.secretRef) !== undefined, secretRef: value.secretRef };
            else secrets[key] = { isSet: true };
        }
        return {
            name: e.name,
            type: e.type,
            kind: e.kind,
            ...(e.description ? { description: e.description } : {}),
            settings: e.opaque || !d ? { ...e.settings } : withFieldDefaults({ ...d, fields: d.fields.filter((f) => f.type !== 'secret') }, e.settings),
            secrets: e.opaque ? {} : secrets,
            isDefault: this.defaultName(e.kind) === e.name,
            origin: e.origin,
            ...(e.opaque ? { opaque: true } : {}),
            version: 1,
            createdAt: e.createdAt,
            updatedAt: e.createdAt,
            ...(e.lastTest ? { lastTest: e.lastTest } : {}),
        };
    }

    /** The name of a kind's default: the one code fixed, else the stored one, if it still exists. */
    private defaultName(kind: string): string | undefined {
        const code = this.codeDefaults.get(kind);
        if (code && this.has(code)) return code;
        const name = this.defaults[kind];
        return name && this.has(name) ? name : undefined;
    }

    /** True when the default of the kind is fixed by code (`default: true` of a code or plugin connection that exists). */
    defaultInCode(kind: string): boolean {
        const code = this.codeDefaults.get(kind);
        return !!code && this.externals.has(code);
    }

    private has(name: string): boolean {
        return this.stored.has(name) || this.externals.has(name);
    }

    get(name: string): CliConnectionRecord | undefined {
        const rec = this.stored.get(name);
        if (rec) return this.recordOf(rec);
        const ext = this.externals.get(name);
        return ext ? this.externalRecord(ext) : undefined;
    }

    private all(): CliConnectionRecord[] {
        return [...[...this.stored.values()].map((r) => this.recordOf(r)), ...[...this.externals.values()].map((e) => this.externalRecord(e))].sort((a, b) =>
            a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
    }

    list(filter: { page?: number; size?: number; q?: string; kind?: string; type?: string } = {}): { items: CliConnectionRecord[]; total: number } {
        const all = this.all()
            .filter((r) => !filter.kind || r.kind === filter.kind)
            .filter((r) => !filter.type || r.type === filter.type)
            .filter((r) => matchesText(filter.q, r.name, r.description, r.type));
        if (filter.page === undefined && filter.size === undefined) return { items: all, total: all.length };
        const size = filter.size ?? 20;
        const page = filter.page ?? 1;
        return pageOf(all, { page, size, skip: (page - 1) * size });
    }

    defaultOf(kind: string): CliConnectionRecord | undefined {
        const name = this.defaultName(kind);
        return name ? this.get(name) : undefined;
    }

    /** The kind a lookup by `types` stands for (the first known type's). */
    kindOfTypes(types: string[] | undefined): string | undefined {
        for (const t of types ?? []) {
            const d = this.descriptor(t);
            if (d) return d.kind;
        }
        return undefined;
    }

    resolve(name?: string, options: { kind?: string; types?: string[] } = {}): CliResolvedConnection | undefined {
        if (name === 'none') return undefined;
        let target: string | undefined = name;
        if (!target) {
            const kind = options.kind ?? this.kindOfTypes(options.types);
            if (!kind) return undefined;
            target = this.defaultName(kind);
        }
        if (!target) return undefined;
        const rec = this.get(target);
        if (!rec) return undefined;
        if (options.kind && rec.kind !== options.kind) return undefined;
        if (options.types?.length && !options.types.includes(rec.type)) return undefined;
        return this.resolveRecord(target);
    }

    /** What a `connection` setting with this declaration and stored value stands for: `''` the default of its kind, `none` nothing. */
    resolveDeclared(declaration: CliConfigConnectionDeclaration, value: string): CliResolvedConnection | undefined {
        if (value === 'none') return undefined;
        const kind = declaration.kind ?? this.kindOfTypes(declaration.types);
        return this.resolve(value, { ...(kind ? { kind } : {}), ...(declaration.types?.length ? { types: declaration.types } : {}) });
    }

    /** The value of a secret field of a stored or external connection: the vault's (empty when it cannot be read), a literal, or undefined when unset. */
    private secretValue(name: string, key: string): string | undefined {
        const rec = this.stored.get(name);
        const vault = this.options.secrets;
        if (rec) {
            const own = rec.secrets[key];
            if (!own) return undefined;
            return vault.use(`connection:${name}`).getSync(own.secretRef ?? connectionSecretName(name, key)) ?? '';
        }
        const value = this.externals.get(name)?.secrets[key];
        if (value === undefined) return undefined;
        return typeof value === 'string' ? value : (vault.use(`connection:${name}`).getSync(value.secretRef) ?? '');
    }

    private resolveRecord(name: string): CliResolvedConnection | undefined {
        const ext = this.externals.get(name);
        if (ext?.opaque) return { name, type: ext.type, kind: ext.kind, settings: {}, opaque: true };
        const rec = ext ?? this.stored.get(name);
        if (!rec) return undefined;
        const d = this.descriptor(rec.type);
        const secretValues: Record<string, string> = {};
        for (const key of this.secretKeys(d, Object.keys(rec.secrets))) {
            const value = this.secretValue(name, key);
            if (value !== undefined) secretValues[key] = value;
        }
        return this.buildResolved(name, rec.type, rec.kind, rec.settings, secretValues);
    }

    private buildResolved(name: string, type: string, kind: string, plain: Record<string, CliConfigValue>, secretValues: Record<string, string>): CliResolvedConnection {
        const d = this.descriptor(type);
        const settings = { ...(d ? withFieldDefaults(d, plain) : plain), ...secretValues };
        const connectionString = d ? composeConnectionString(d, settings, { dataDir: this.options.dataDir }) : undefined;
        this.ensureFolder(type, settings, connectionString);
        return { name, type, kind, settings, ...(connectionString ? { connectionString } : {}) };
    }

    /** A relative sqlite file lives under `<dataDir>/connections/`: its folder (0700) exists before anything opens the file. */
    private ensureFolder(type: string, settings: Record<string, CliConfigValue>, connectionString: string | undefined): void {
        const file = typeof settings.file === 'string' ? settings.file : '';
        if (type !== 'sqlite' || !connectionString || !this.options.dataDir || !file || path.isAbsolute(file)) return;
        try {
            fs.mkdirSync(path.dirname(connectionString), { recursive: true, mode: 0o700 });
        } catch (err) {
            this.options.logger.warn(`connections: could not create ${path.dirname(connectionString)}: ${(err as Error).message}`);
        }
    }

    // Usage

    addUsageProvider(provider: (name: string) => CliConnectionUse[]): () => void {
        this.usageProviders.push(provider);
        return () => void this.usageProviders.splice(this.usageProviders.indexOf(provider) >>> 0, 1);
    }

    usedBy(name: string): CliConnectionUse[] {
        return this.usageProviders.flatMap((p) => p(name));
    }

    /** The connections that point at a shared secret or hold the managed secret `connection:<name>:<key>`: the vault's usage of that secret. */
    secretUsage(secretName: string): CliSecretUse[] {
        const uses: CliSecretUse[] = [];
        for (const rec of this.stored.values()) {
            const holds = Object.entries(rec.secrets).some(([key, own]) => (own.secretRef ?? connectionSecretName(rec.name, key)) === secretName);
            if (holds) uses.push({ kind: 'connection', connection: rec.name });
        }
        return uses;
    }

    // Upgrade bookkeeping (the per-plugin step of a later task)

    upgraded(): string[] {
        return [...this.upgradedIds];
    }

    async markUpgraded(id: string): Promise<void> {
        await this.write(async () => {
            if (this.upgradedIds.includes(id)) return;
            const next = [...this.upgradedIds, id];
            await this.writeRecord(next);
            this.upgradedIds = next;
        });
    }

    /** True once the upgrade of every plugin of a start has finished and the defaults were chosen (`settleUpgrade`); recorded with the upgraded plugins. */
    upgradeSettled(): boolean {
        return this.settledFlag;
    }

    /**
     * Whether the plugins loading in this start predate connections, decided once for the whole server. `serverExisted` is the snapshot of the data folder
     * taken before the start wrote anything. With the era marker recorded, a plugin without an upgrade record was installed after the feature (new).
     * Without it: a fresh server begins its era now (the marker goes out with the first write; every plugin is new), a server that existed before the feature
     * is in its first start with the feature: every plugin of it keeps what it used, and the marker is written after `settleUpgrade`.
     */
    decideEra(serverExisted: boolean): boolean {
        if (this.eraDecided !== undefined) return this.eraDecided;
        if (this.eraSince !== undefined) this.eraDecided = false;
        else if (!serverExisted) {
            this.eraSince = new Date().toISOString();
            this.eraDecided = false;
        } else this.eraDecided = true;
        return this.eraDecided;
    }

    /** The time the connections era began, once recorded or decided. */
    era(): { since: string } | undefined {
        return this.eraSince === undefined ? undefined : { since: this.eraSince };
    }

    /**
     * The end of the upgrade of every plugin of a start: every kind that has stored connections and no default gets the first created one as its default.
     * The upgrade made its connections without promoting them (see `create`), so no plugin that was still waiting for its upgrade could resolve to one;
     * every plugin that existed holds an explicit value by now, the default only serves plugins installed later. Recorded: it runs once. On a server that
     * existed before the feature this is also where the era marker is written.
     */
    async settleUpgrade(): Promise<void> {
        await this.write(async () => {
            if (this.settledFlag && this.eraPersisted && !this.recordPending) return;
            const first = !this.settledFlag;
            const promoted: string[] = [];
            if (first && this.stored.size > 0) {
                const next = { ...this.defaults };
                const firstOfKind = new Map<string, CliStoredConnection>();
                for (const rec of [...this.stored.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.name < b.name ? -1 : 1))) {
                    if (!firstOfKind.has(rec.kind)) firstOfKind.set(rec.kind, rec);
                }
                for (const [kind, rec] of firstOfKind) {
                    if (this.defaultName(kind) || this.codeDefaults.has(kind)) continue;
                    next[kind] = rec.name;
                    promoted.push(rec.name);
                }
                if (promoted.length > 0) {
                    await this.options.store.putDefaults(next);
                    this.defaults = next;
                }
            }
            this.settledFlag = true;
            if (this.eraDecided === true && this.eraSince === undefined) this.eraSince = new Date().toISOString();
            // A server with nothing to record writes no file (a data folder that does not exist stays missing), unless the server existed before
            const mustWrite = this.eraDecided === true || this.stored.size > 0 || (this.eraSince !== undefined && !this.eraPersisted && !!this.options.dataDir && fs.existsSync(this.options.dataDir));
            if (mustWrite) await this.writeRecord(this.upgradedIds);
            else this.recordPending = true;
            for (const name of promoted) this.changed(name, 'default');
        });
    }

    /** What the store keeps of the upgrade: the format, the era marker, whether the defaults were chosen, the upgraded plugins. */
    private upgradedRecord(ids: string[]): string[] {
        return [UPGRADE_FORMAT, ...(this.eraSince !== undefined ? [UPGRADE_ERA + this.eraSince] : []), ...(this.settledFlag ? [UPGRADE_SETTLED] : []), ...ids];
    }

    private async writeRecord(ids: string[]): Promise<void> {
        await this.options.store.putUpgraded(this.upgradedRecord(ids));
        this.eraPersisted = this.eraSince !== undefined;
        this.recordPending = false;
    }

    // Writes

    private invalid(fields: Record<string, string>): CliConnectionError {
        const message = Object.entries(fields).map(([key, problem]) => `${key} ${problem}`).join('; ');
        return new CliConnectionError('invalid', message || 'invalid connection', { fields });
    }

    /** Applies a patch to the fields of a connection (nothing stored yet) and checks the result: the new settings, the new secret references and what to do in the vault. */
    private plan(d: CliConnectionTypeDescriptor, existing: { settings: Record<string, CliConfigValue>; secrets: Record<string, { secretRef?: string }> } | undefined, patch: Record<string, SettingValue>, caller?: SecretPerson): Plan {
        const errors: Record<string, string> = {};
        const settings: Record<string, CliConfigValue> = { ...existing?.settings };
        const secrets: Record<string, { secretRef?: string }> = { ...existing?.secrets };
        const ops: SecretOp[] = [];
        for (const [key, raw] of Object.entries((d.normalize ? d.normalize(patch ?? {}) : patch) ?? {})) {
            const f = d.fields.find((x) => x.key === key);
            if (!f) {
                errors[key] = 'unknown field';
                continue;
            }
            if (f.type === 'secret') {
                if (raw === null || raw === '') {
                    delete secrets[key];
                    ops.push({ key, op: 'clear' });
                } else if (typeof raw === 'string') {
                    const problem = validateCliConfigValue(f, raw);
                    if (problem) errors[key] = problem;
                    else {
                        secrets[key] = {};
                        ops.push({ key, op: 'set', value: raw });
                    }
                } else if (isCliConfigSecretRef(raw)) {
                    const problem = validateCliConfigValue(f, raw) ?? this.refProblem(raw.secretRef, caller);
                    if (problem) errors[key] = problem;
                    else {
                        secrets[key] = { secretRef: raw.secretRef };
                        ops.push({ key, op: 'ref', ref: raw.secretRef });
                    }
                } else errors[key] = 'must be text or { "secretRef": "<name>" }';
                continue;
            }
            if (raw === null || raw === '') {
                delete settings[key];
                continue;
            }
            if (isCliConfigSecretRef(raw)) {
                errors[key] = 'is not a secret field';
                continue;
            }
            const problem = validateCliConfigValue(f, raw);
            if (problem) errors[key] = problem;
            else settings[key] = raw as CliConfigValue;
        }
        // Credentials go where the address says: a changed address does not take the stored credentials along
        if (existing) for (const key of secretsToEnterAgain(d.fields, existing, settings, (d.normalize ? d.normalize(patch ?? {}) : patch) ?? {})) errors[key] = ENDPOINT_CHANGED;
        const isSet = (f: CliConfigSettingDefinition): boolean => (f.type === 'secret' ? !!secrets[f.key] : !isEmpty(settings[f.key]) || !isEmpty(f.default));
        const connectionString = d.fields.find((f) => f.key === 'connectionString');
        const overridden = !!connectionString && connectionString.validation?.required !== true && isSet(connectionString);
        for (const f of d.fields) {
            if (errors[f.key] || f.validation?.required !== true) continue;
            if (overridden && f.key !== 'connectionString') continue;
            if (!isSet(f)) errors[f.key] = 'is required';
        }
        if (Object.keys(errors).length) throw this.invalid(errors);
        return { settings, secrets, ops };
    }

    /**
     * Why a shared secret cannot be pointed at, or undefined. For a person (not an administrator) the answer is one message whether the secret is missing, hidden,
     * not theirs to use or not shareable: they must be allowed to `use` it in their own view. An administrator and the server's own code get the reason.
     */
    private refProblem(name: string, caller?: SecretPerson): string | undefined {
        return referenceProblem(this.options.secrets, name, caller, (n) => {
            const info = this.options.secrets.describeSync(n);
            if (!info) return `there is no secret ${n}`;
            if (info.managed) return `${n} is managed by the server and cannot be used by a connection`;
            if (info.owner !== null) return `${n} belongs to the plugin ${info.owner}`;
            if (!info.readable) return `${n} cannot be read with this server's keys (it needs ${info.kid})`;
            return undefined;
        });
    }

    /** Runs the vault side of a plan; returns an undo for the writes it made. */
    private async applyOps(name: string, ops: SecretOp[]): Promise<() => Promise<void>> {
        const vault = this.options.secrets;
        const written: string[] = [];
        try {
            for (const op of ops) {
                const secret = connectionSecretName(name, op.key);
                if (op.op === 'set') {
                    await vault.set(secret, op.value, { owner: null, managed: true, description: `Connection ${name}: ${op.key}` });
                    written.push(secret);
                } else if (vault.describeSync(secret)) await vault.delete(secret);
            }
        } catch (err) {
            await this.undo(written);
            throw err;
        }
        return () => this.undo(written);
    }

    private async undo(written: string[]): Promise<void> {
        for (const secret of written) await this.options.secrets.delete(secret).catch(() => undefined);
    }

    /** `promote: false` (the upgrade, until `settleUpgrade` ran): the connection does not become the default of its kind, `settleUpgrade` decides that for every plugin at once. */
    async create(input: CliConnectionInput, options: { promote?: boolean; caller?: SecretPerson } = {}): Promise<CliConnectionRecord> {
        return this.write(async () => {
            const nameProblem = connectionNameProblem(input?.name);
            if (nameProblem) throw this.invalid({ name: nameProblem });
            const d = this.descriptor(input.type);
            if (!d) throw this.invalid({ type: `unknown connection type ${text(input.type)}` });
            if (this.has(input.name)) throw new CliConnectionError('exists', `there is already a connection ${input.name}`);
            if (input.default === true && this.defaultInCode(d.kind)) throw new CliConnectionError('default_in_code', `the default ${d.kind} connection is set in code`);
            const plan = this.plan(d, undefined, input.settings ?? {}, options.caller);
            const now = this.stamp();
            const record: CliStoredConnection = {
                name: input.name,
                type: d.id,
                kind: d.kind,
                ...(input.description ? { description: input.description } : {}),
                settings: plan.settings,
                secrets: plan.secrets,
                version: 1,
                createdAt: now,
                updatedAt: now,
            };
            const undo = await this.applyOps(input.name, plan.ops);
            try {
                await this.options.store.putItem(record, 0);
            } catch (err) {
                await undo();
                if (err instanceof CliConnectionError && err.code === 'version_conflict') throw new CliConnectionError('exists', `there is already a connection ${input.name}`);
                throw err;
            }
            this.stored.set(record.name, record);
            if (this.recordPending) await this.writeRecord(this.upgradedIds);
            // resolving makes the folder of a relative sqlite file
            this.resolveRecord(record.name);
            const defaultChange = options.promote === false && !this.settledFlag ? false : await this.defaultAfterCreate(record, input.default === true);
            this.changed(record.name, 'created');
            if (defaultChange) this.changed(record.name, 'default');
            return this.recordOf(record);
        });
    }

    /** The first stored connection of a kind becomes its default (unless code fixed it); `default: true` moves it. True when the default changed. */
    private async defaultAfterCreate(record: CliStoredConnection, asked: boolean): Promise<boolean> {
        const current = this.defaultName(record.kind);
        if (current === record.name) return false;
        if (!asked && current) return false;
        if (!asked && this.codeDefaults.has(record.kind)) return false;
        const next = { ...this.defaults, [record.kind]: record.name };
        await this.options.store.putDefaults(next);
        this.defaults = next;
        return true;
    }

    /**
     * Points the connections that refer to a renamed shared secret at its new name (a folder of secrets was renamed). Does not wait for the
     * write queue: the vault holds its own while it calls this. `undo` puts the records back.
     */
    async rewriteSecretRefs(renames: ReadonlyMap<string, string>): Promise<{ updated: number; undo: () => Promise<void> }> {
        const changed: Array<{ before: CliStoredConnection; after: CliStoredConnection }> = [];
        const rollback = async (): Promise<void> => {
            for (const { before, after } of changed.reverse()) {
                const back: CliStoredConnection = { ...before, version: after.version + 1 };
                await this.options.store.putItem(back, after.version).catch(() => undefined);
                this.stored.set(back.name, back);
                this.resolveRecord(back.name);
                this.changed(back.name, 'updated');
            }
        };
        try {
            for (const rec of [...this.stored.values()]) {
                const secrets: Record<string, { secretRef?: string }> = {};
                let touched = false;
                for (const [key, own] of Object.entries(rec.secrets)) {
                    const to = own.secretRef ? renames.get(own.secretRef) : undefined;
                    secrets[key] = to ? { secretRef: to } : own;
                    if (to) touched = true;
                }
                if (!touched) continue;
                const after: CliStoredConnection = { ...rec, secrets, version: rec.version + 1, updatedAt: this.stamp() };
                await this.options.store.putItem(after, rec.version);
                this.stored.set(rec.name, after);
                this.resolveRecord(rec.name);
                this.changed(rec.name, 'updated');
                changed.push({ before: rec, after });
            }
        } catch (err) {
            await rollback();
            throw err;
        }
        return { updated: changed.length, undo: rollback };
    }

    async update(name: string, input: Pick<CliConnectionInput, 'description' | 'settings'>, expectedVersion: number, caller?: SecretPerson): Promise<{ record: CliConnectionRecord; restartNeeded: CliConnectionUse[] }> {
        return this.write(async () => {
            if (this.externals.has(name)) throw new CliConnectionError('read_only_origin', `${name} is declared in code or by a plugin and cannot be changed here`);
            const existing = this.stored.get(name);
            if (!existing) throw new CliConnectionError('not_found', `there is no connection ${name}`);
            if (existing.version !== expectedVersion) throw new CliConnectionError('version_conflict', `the connection ${name} was changed meanwhile`);
            const d = this.descriptor(existing.type);
            if (!d) throw this.invalid({ type: `the connection type ${existing.type} is not installed` });
            const patch = input?.settings ?? {};
            const plan = this.plan(d, existing, patch, caller);
            const description = input?.description;
            const next: CliStoredConnection = {
                ...existing,
                settings: plan.settings,
                secrets: plan.secrets,
                version: existing.version + 1,
                updatedAt: this.stamp(),
            };
            if (description !== undefined) {
                if (description) next.description = description;
                else delete next.description;
            }
            await this.applyOps(name, plan.ops);
            await this.options.store.putItem(next, existing.version);
            this.stored.set(name, next);
            this.resolveRecord(name);
            this.changed(name, 'updated');
            const restartNeeded = Object.keys(patch).length ? this.usedBy(name).filter((u) => u.requiresRestart) : [];
            return { record: this.recordOf(next), restartNeeded };
        });
    }

    async delete(name: string, options: { force?: boolean } = {}): Promise<boolean> {
        return this.write(async () => {
            if (this.externals.has(name)) throw new CliConnectionError('read_only_origin', `${name} is declared in code or by a plugin and cannot be deleted here`);
            const existing = this.stored.get(name);
            if (!existing) return false;
            // A setting that is empty and only falls back to the default does not name the connection: deleting it leaves that setting as it was before the connection existed
            const uses = this.usedBy(name).filter((u) => !u.implicit);
            if (uses.length && !options.force) throw new CliConnectionError('in_use', `${name} is used by ${uses.length} setting(s) or source(s)`, { usedBy: uses });
            const vault = this.options.secrets;
            for (const key of Object.keys(existing.secrets)) {
                const secret = connectionSecretName(name, key);
                if (!existing.secrets[key].secretRef && vault.describeSync(secret)) await vault.delete(secret);
            }
            await this.options.store.deleteItem(name);
            this.stored.delete(name);
            let promoted: string | undefined;
            if (this.defaults[existing.kind] === name) {
                const next = { ...this.defaults };
                const oldest = [...this.stored.values()]
                    .filter((r) => r.kind === existing.kind)
                    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.name < b.name ? -1 : 1))[0];
                if (oldest) {
                    next[existing.kind] = oldest.name;
                    promoted = oldest.name;
                } else delete next[existing.kind];
                await this.options.store.putDefaults(next);
                this.defaults = next;
            }
            this.changed(name, 'deleted');
            if (promoted) this.changed(promoted, 'default');
            return true;
        });
    }

    async setDefault(name: string): Promise<void> {
        await this.write(async () => {
            const rec = this.get(name);
            if (!rec) throw new CliConnectionError('not_found', `there is no connection ${name}`);
            if (this.defaultInCode(rec.kind)) throw new CliConnectionError('default_in_code', `the default ${rec.kind} connection is set in code`);
            if (this.defaultName(rec.kind) === name) return;
            const next = { ...this.defaults, [rec.kind]: name };
            await this.options.store.putDefaults(next);
            this.defaults = next;
            this.changed(name, 'default');
        });
    }

    registerExternal(record: Parameters<ICliConnections['registerExternal']>[0]): void {
        const nameProblem = connectionNameProblem(record?.name);
        if (nameProblem) throw this.invalid({ name: nameProblem });
        if (this.stored.has(record.name)) throw new CliConnectionError('exists', `there is already a connection ${record.name}`);
        const d = this.descriptor(record.type);
        const secretKeys = new Set(this.secretKeys(d));
        const settings: Record<string, CliConfigValue> = {};
        const secrets: Record<string, string | { secretRef: string }> = {};
        if (!record.opaque) {
            for (const [key, value] of Object.entries((d?.normalize ? d.normalize(record.settings ?? {}) : record.settings) ?? {})) {
                if (value === null || value === undefined || value === '') continue;
                if (secretKeys.has(key) || isCliConfigSecretRef(value)) secrets[key] = isCliConfigSecretRef(value) ? { secretRef: value.secretRef } : text(value);
                else settings[key] = value as CliConfigValue;
            }
        }
        const previous = this.externals.get(record.name);
        this.externals.set(record.name, {
            name: record.name,
            type: record.type,
            kind: record.kind,
            origin: record.origin,
            opaque: record.opaque === true,
            ...(record.description ? { description: record.description } : {}),
            settings,
            secrets,
            createdAt: previous?.createdAt ?? this.stamp(),
        });
        if (record.default === true) this.codeDefaults.set(record.kind, record.name);
        this.emit(record.name, previous ? 'updated' : 'created');
    }

    // Testing

    async test(target: string | { type: string; settings: CliConnectionInput['settings']; name?: string }, caller?: SecretPerson): Promise<CliConnectionTestResult> {
        let resolved: CliResolvedConnection | undefined;
        let secretValues: string[] = [];
        const named = typeof target === 'string' ? target : undefined;
        if (typeof target === 'string') {
            if (!this.has(target)) throw new CliConnectionError('not_found', `there is no connection ${target}`);
            resolved = this.resolveRecord(target);
        } else {
            const d = this.descriptor(target?.type);
            if (!d) throw this.invalid({ type: `unknown connection type ${text(target?.type)}` });
            const existing = target.name ? this.stored.get(target.name) : undefined;
            const plan = this.plan(d, existing && existing.type === d.id ? existing : undefined, target.settings ?? {}, caller);
            const values: Record<string, string> = {};
            for (const key of this.secretKeys(d)) {
                const op = [...plan.ops].reverse().find((o) => o.key === key);
                if (op?.op === 'set') values[key] = op.value;
                else if (op?.op === 'ref') {
                    // Read as the connection would read it, not as the vault: the rules of the vault judge the reference
                    const value = this.options.secrets.use(`connection:${target.name || '(test)'}`, { record: false }).getSync(op.ref);
                    if (value === undefined) throw this.invalid({ [key]: SECRET_REFERENCE_REFUSAL });
                    values[key] = value;
                }
                else if (op?.op !== 'clear' && existing && existing.type === d.id && existing.secrets[key]) values[key] = this.secretValue(existing.name, key) ?? '';
            }
            resolved = this.buildResolved(target.name ?? '', d.id, d.kind, plan.settings, values);
        }
        if (!resolved) throw new CliConnectionError('not_found', 'there is no such connection');
        secretValues = this.secretsOf(resolved);
        const started = Date.now();
        const limit = this.options.testTimeoutMs ?? 10000;
        const tester = this.testers.get(resolved.type);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let outcome: Omit<CliConnectionTestResult, 'latencyMs'> & { latencyMs?: number };
        try {
            const run: Promise<Omit<CliConnectionTestResult, 'latencyMs'> & { latencyMs?: number }> = tester
                ? tester(resolved)
                : resolved.opaque
                  ? Promise.resolve({ ok: false, message: 'This connection was registered as a live object and cannot be tested: no installed plugin has a tester for its type' })
                  : testReachable(resolved, this.descriptor(resolved.type), limit);
            const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`timed out after ${limit} ms`)), limit);
            });
            outcome = await Promise.race([run, timeout]);
        } catch (err) {
            outcome = { ok: false, message: (err as Error)?.message ?? 'the test failed' };
        } finally {
            if (timer) clearTimeout(timer);
        }
        const result: CliConnectionTestResult = {
            ok: outcome.ok === true,
            ...(outcome.level ? { level: outcome.level } : {}),
            ...(outcome.message ? { message: scrubMessage(outcome.message, secretValues) } : {}),
            ...(outcome.serverVersion ? { serverVersion: scrubMessage(outcome.serverVersion, secretValues) } : {}),
            latencyMs: outcome.latencyMs ?? Date.now() - started,
        };
        if (named) await this.keepLastTest(named, result);
        return result;
    }

    /** Every secret value the connection holds, for scrubbing messages. */
    private secretsOf(resolved: CliResolvedConnection): string[] {
        const d = this.descriptor(resolved.type);
        const values = this.secretKeys(d).map((k) => text(resolved.settings[k]));
        if (resolved.connectionString) values.push(resolved.connectionString);
        return values.filter(Boolean);
    }

    private async keepLastTest(name: string, result: CliConnectionTestResult): Promise<void> {
        const lastTest = { ok: result.ok, at: new Date().toISOString(), ...(result.message ? { message: result.message } : {}) };
        const ext = this.externals.get(name);
        if (ext) {
            ext.lastTest = lastTest;
            return;
        }
        await this.write(async () => {
            const rec = this.stored.get(name);
            if (!rec) return;
            const next = { ...rec, lastTest };
            try {
                await this.options.store.putItem(next, rec.version);
                this.stored.set(name, next);
            } catch (err) {
                // The record changed meanwhile: the next test keeps its result
                if (!(err instanceof CliConnectionError)) throw err;
            }
        });
    }
}

export type { CliConnectionOrigin };
export { secretReference };
