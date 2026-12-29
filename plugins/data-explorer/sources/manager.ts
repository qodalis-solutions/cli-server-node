/**
 * The manager of the data explorer's stored sources (design 3.2 and 3.3): it keeps the records in a store, opens each one on the connection it names
 * through the source type of its provider plugin, and keeps the live registry in step: a source created, changed or deleted, or a connection that
 * changed, applies at once. A source that cannot be opened stays in the list with `state: 'error'` and a message that holds no credential.
 */
import {
    DataExplorerSourceError,
    scrubSecrets,
    type CliConnectionUse,
    type CliPluginLogger,
    type CliResolvedConnection,
    type CliConnectionTestResult,
    type DataExplorerMaskingMode,
    type DataExplorerProviderOptions,
    type DataExplorerSourceRecord,
    type DataExplorerSourceState,
    type DataExplorerSourceStore,
    type DataExplorerSourceType,
    type ICliConnections,
    type IDataExplorerProvider,
} from '@qodalis/cli-server-abstractions';
import { MASKING_MODES } from '../data-explorer-policy';
import type { DataExplorerRegistry } from '../data-explorer-registry';

/** The rules the data-explorer plugin sets for every source (the `data-explorer.policy` service). */
export interface DataExplorerSourcePolicy {
    forceReadOnly?: boolean;
    maxRows?: number;
    rateLimit?: { maxQueries: number; windowSeconds: number };
}

/** What a person sends to create or change a source (the Console's form). */
export interface DataExplorerSourceInput {
    name?: string;
    description?: string | null;
    type?: string;
    connection?: string;
    readOnly?: boolean;
    timeoutMs?: number;
    maxRows?: number;
    masking?: DataExplorerMaskingMode | null;
    maskColumns?: string[] | null;
    dropColumns?: string[] | null;
    allowedObjects?: string[] | null;
    requiredPermissions?: string[] | null;
    exportPermissions?: string[] | null;
    audit?: boolean | null;
}

export interface DataExplorerSourceManagerOptions {
    registry: () => DataExplorerRegistry;
    store: DataExplorerSourceStore;
    connections: ICliConnections;
    types: () => DataExplorerSourceType[];
    policy: () => DataExplorerSourcePolicy | undefined;
    /** Stops the running requests of a source (it is changed or removed). */
    cancelRunning: (source: string) => void;
    /** May a caller who is not signed in use the permission (the rule of the routes, for the commands)? Unset: yes. */
    allowAnonymous?: (permission: string) => boolean;
    logger: CliPluginLogger;
}

/** The name pattern of a source (the one saved queries and permissions refer to). */
export const DATA_EXPLORER_SOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const SOURCE_DEFAULTS = { readOnly: true, timeoutMs: 30000, maxRows: 1000 } as const;
const MAX_LIST_ITEMS = 200;
const MAX_LIST_ITEM_LENGTH = 200;

interface Slot {
    record: DataExplorerSourceRecord;
    state: 'ready' | 'error';
    message?: string;
    provider?: IDataExplorerProvider;
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export class DataExplorerSourceManager {
    private readonly slots = new Map<string, Slot>();
    private loading?: Promise<void>;
    private started = false;
    private readonly since = new Date().toISOString();
    private stopListening?: () => void;
    private timer?: ReturnType<typeof setInterval>;
    /** Writes of this manager run one after the other. */
    private queue: Promise<unknown> = Promise.resolve();

    constructor(private readonly options: DataExplorerSourceManagerOptions) {
        options.connections.addUsageProvider((name) => this.usageOf(name));
    }

    /** Whether a caller who is not signed in may use the permission: the administrator ones need the host's opt-in on a server without sign-in. */
    allowsAnonymous(permission: string): boolean {
        return !this.options.allowAnonymous || this.options.allowAnonymous(permission);
    }

    // Start

    private load(): Promise<void> {
        this.loading ??= this.options.store.list().then((records) => {
            for (const record of records) if (!this.slots.has(record.name)) this.slots.set(record.name, { record, state: 'error', message: 'not opened yet' });
        });
        return this.loading;
    }

    /**
     * Opens every stored source (once the source types are registered); called again after plugins were loaded later, it retries the sources that
     * were in error. Never throws: a source that cannot be opened is listed with its reason.
     */
    async start(): Promise<void> {
        await this.load();
        if (!this.started) {
            this.started = true;
            this.stopListening = this.options.connections.onChange((name) => this.connectionChanged(name));
            // Copies of a server sharing the store see each other's sources within 30 seconds
            if (this.options.store.shared) {
                this.timer = setInterval(() => void this.refresh().catch((err) => this.options.logger.warn(`data sources: the store could not be read: ${(err as Error).message}`)), 30_000);
                this.timer.unref?.();
            }
        }
        for (const slot of this.slots.values()) if (slot.state === 'error' || !slot.provider) this.open(slot);
    }

    /** Stops listening to the connections. */
    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        this.stopListening?.();
        this.stopListening = undefined;
        this.started = false;
        // The providers close what they hold (a worker thread, a client); the records stay
        for (const slot of this.slots.values()) {
            const provider = slot.provider;
            slot.provider = undefined;
            if (provider) this.dispose(slot.record.name, provider);
        }
    }

    /** True when there is a stored source (the data explorer's routes are mounted for it). */
    get hasStored(): boolean {
        return this.slots.size > 0;
    }

    /** Re-reads the store (another copy changed a record). */
    async refresh(): Promise<void> {
        const records = await this.options.store.list();
        const names = new Set(records.map((r) => r.name));
        for (const record of records) {
            const slot = this.slots.get(record.name);
            if (!slot) {
                const added: Slot = { record, state: 'error', message: 'not opened yet' };
                this.slots.set(record.name, added);
                if (this.started) this.open(added);
            } else if (slot.record.version !== record.version) {
                slot.record = record;
                if (this.started) this.open(slot);
            }
        }
        for (const [name, slot] of [...this.slots]) {
            if (!names.has(name)) {
                this.close(slot);
                this.slots.delete(name);
            }
        }
    }

    // Opening

    private typesFor(connectionType: string): DataExplorerSourceType[] {
        return this.options.types().filter((t) => t.connectionTypes.includes(connectionType));
    }

    /** Makes `message` safe to show: no secret of the connection, no URL with a credential. */
    private scrub(message: string, resolved?: CliResolvedConnection): string {
        let out = String(message ?? '');
        const secrets = new Set<string>();
        if (resolved) {
            if (resolved.connectionString) secrets.add(resolved.connectionString);
            const fields = this.options.connections.types().find((t) => t.id === resolved.type)?.fields ?? [];
            for (const f of fields) {
                const v = resolved.settings[f.key];
                if (f.type === 'secret' && typeof v === 'string' && v) secrets.add(v);
            }
        }
        for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
            for (const form of new Set([secret, encodeURIComponent(secret)])) out = out.split(form).join('***');
        }
        return scrubSecrets(out).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, '[address]');
    }

    private providerOptions(record: DataExplorerSourceRecord, type: DataExplorerSourceType): DataExplorerProviderOptions {
        const policy = this.options.policy();
        const options: DataExplorerProviderOptions = {
            name: record.name,
            description: record.description ?? type.title,
            language: type.language,
            ...(type.dialect ? { dialect: type.dialect } : {}),
            defaultOutputFormat: type.defaultOutputFormat,
            ...(type.kind ? { kind: type.kind } : {}),
            ...(type.terms ? { terms: type.terms } : {}),
            ...(type.templates ? { templates: type.templates } : {}),
            timeout: record.timeoutMs,
            maxRows: record.maxRows,
            readOnly: record.readOnly,
            ...(record.masking ? { masking: record.masking } : {}),
            ...(record.maskColumns?.length ? { maskColumns: record.maskColumns } : {}),
            ...(record.dropColumns?.length ? { dropColumns: record.dropColumns } : {}),
            ...(record.allowedObjects?.length ? { allowedObjects: record.allowedObjects } : {}),
            ...(record.requiredPermissions?.length ? { requiredPermissions: record.requiredPermissions } : {}),
            ...(record.exportPermissions?.length ? { exportPermissions: record.exportPermissions } : {}),
            ...(record.audit !== undefined ? { audit: record.audit } : {}),
        };
        if (policy?.forceReadOnly) options.readOnly = true;
        if (policy?.maxRows && policy.maxRows > 0) options.maxRows = Math.min(options.maxRows ?? policy.maxRows, policy.maxRows);
        if (policy?.rateLimit && policy.rateLimit.maxQueries > 0) options.rateLimit = { ...policy.rateLimit };
        return options;
    }

    /** What stops a source from opening, or undefined. */
    private problem(record: DataExplorerSourceRecord): { message: string; resolved?: CliResolvedConnection; type?: DataExplorerSourceType } {
        const connections = this.options.connections;
        const known = connections.get(record.connection);
        if (!known) return { message: `the connection ${record.connection} does not exist` };
        const type = this.options.types().find((t) => t.type === record.type);
        if (!type) return { message: `the source type ${record.type} is not installed (install its provider plugin)` };
        if (!type.connectionTypes.includes(known.type)) return { message: `the source type ${record.type} cannot open ${known.type} connections` };
        const resolved = connections.resolve(record.connection);
        if (!resolved) return { message: `the connection ${record.connection} cannot be opened` };
        for (const [key, info] of Object.entries(known.secrets)) {
            if (info.isSet && !resolved.settings[key]) return { message: `a secret of the connection ${record.connection} cannot be read with this server's keys`, resolved };
        }
        return { message: '', resolved, type };
    }

    /** (Re)opens a slot: builds its provider and puts it in the registry, or records why not. Synchronous up to the provider's own `create`. */
    private open(slot: Slot): void {
        const { record } = slot;
        const old = slot.provider;
        const registry = this.options.registry();
        let found: ReturnType<DataExplorerSourceManager['problem']> | undefined;
        try {
            found = this.problem(record);
            if (found.message || !found.type || !found.resolved) throw new Error(found.message);
            const provider = found.type.create(found.resolved, record);
            registry.replace(provider, this.providerOptions(record, found.type), { origin: 'stored', type: record.type, connection: record.connection });
            slot.provider = provider;
            slot.state = 'ready';
            delete slot.message;
        } catch (err) {
            // A source that cannot be opened is not offered for queries
            if (registry.get(record.name)?.provider === old && old) registry.remove(record.name);
            slot.provider = undefined;
            slot.state = 'error';
            slot.message = this.scrub((err as Error)?.message || 'the source could not be opened', found?.resolved);
            this.options.logger.warn(`data source ${record.name} is not ready: ${slot.message}`);
        }
        if (old && old !== slot.provider) this.dispose(record.name, old);
    }

    private dispose(name: string, provider: IDataExplorerProvider): void {
        this.options.cancelRunning(name);
        try {
            void Promise.resolve(provider.disposeAsync?.()).catch(() => undefined);
        } catch {
            // closing is best effort
        }
    }

    private close(slot: Slot): void {
        const registry = this.options.registry();
        if (slot.provider) {
            registry.remove(slot.record.name);
            this.dispose(slot.record.name, slot.provider);
        }
        slot.provider = undefined;
    }

    private connectionChanged(name: string): void {
        for (const slot of this.slots.values()) {
            if (slot.record.connection !== name) continue;
            this.options.cancelRunning(slot.record.name);
            this.open(slot);
        }
    }

    private usageOf(connection: string): CliConnectionUse[] {
        return [...this.slots.values()].filter((s) => s.record.connection === connection).map((s) => ({ kind: 'source' as const, source: s.record.name }));
    }

    // Reads

    private stateOf(slot: Slot): DataExplorerSourceState {
        return { ...structuredClone(slot.record), state: slot.state, ...(slot.message ? { message: slot.message } : {}) };
    }

    /** The sources of the registry that are not stored (declared in code or by a plugin), as the list shows them. */
    private foreign(): DataExplorerSourceState[] {
        if (!this.options.registry) return [];
        return this.options
            .registry()
            .entries()
            .filter((e) => e.origin !== 'stored')
            .map((e) => ({
                name: e.options.name,
                ...(e.options.description ? { description: e.options.description } : {}),
                type: e.type ?? e.options.dialect ?? String(e.options.language),
                connection: '',
                readOnly: e.options.readOnly !== false,
                timeoutMs: e.options.timeout ?? SOURCE_DEFAULTS.timeoutMs,
                maxRows: e.options.maxRows ?? SOURCE_DEFAULTS.maxRows,
                ...(e.options.masking ? { masking: e.options.masking } : {}),
                ...(e.options.maskColumns?.length ? { maskColumns: e.options.maskColumns } : {}),
                ...(e.options.dropColumns?.length ? { dropColumns: e.options.dropColumns } : {}),
                ...(e.options.allowedObjects?.length ? { allowedObjects: e.options.allowedObjects } : {}),
                ...(e.options.requiredPermissions?.length ? { requiredPermissions: e.options.requiredPermissions } : {}),
                ...(e.options.exportPermissions?.length ? { exportPermissions: e.options.exportPermissions } : {}),
                ...(e.options.audit !== undefined ? { audit: e.options.audit } : {}),
                origin: e.origin ?? 'code',
                version: 1,
                createdAt: this.since,
                updatedAt: this.since,
                state: 'ready' as const,
            }));
    }

    private all(): DataExplorerSourceState[] {
        return [...[...this.slots.values()].map((s) => this.stateOf(s)), ...this.foreign()].sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
    }

    list(filter: { page?: number; size?: number; q?: string } = {}): { items: DataExplorerSourceState[]; total: number } {
        const q = text(filter.q).toLowerCase();
        const matching = this.all().filter((s) => !q || [s.name, s.description, s.type, s.connection].some((v) => typeof v === 'string' && v.toLowerCase().includes(q)));
        const size = filter.size && filter.size > 0 ? filter.size : matching.length || 1;
        const skip = ((filter.page && filter.page > 0 ? filter.page : 1) - 1) * size;
        return { items: matching.slice(skip, skip + size), total: matching.length };
    }

    /** The installed source types as `GET /source-types` shows them. */
    typeInfos(): Array<Pick<DataExplorerSourceType, 'type' | 'title' | 'connectionTypes' | 'language' | 'dialect' | 'kind'>> {
        return this.options.types().map((t) => ({ type: t.type, title: t.title, connectionTypes: t.connectionTypes, language: t.language, ...(t.dialect ? { dialect: t.dialect } : {}), ...(t.kind ? { kind: t.kind } : {}) }));
    }

    get(name: string): DataExplorerSourceState | undefined {
        const slot = this.slots.get(name);
        if (slot) return this.stateOf(slot);
        return this.foreign().find((s) => s.name === name);
    }

    // Writes

    private serial<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.queue.then(fn, fn);
        this.queue = run.catch(() => undefined);
        return run;
    }

    /** The record the input describes (validated), over `existing` for a change; throws `invalid` with a message per field. */
    private build(input: DataExplorerSourceInput, name: string, existing?: DataExplorerSourceRecord): DataExplorerSourceRecord {
        const fields: Record<string, string> = {};
        const connection = input.connection !== undefined ? text(input.connection) : (existing?.connection ?? '');
        let connectionType: string | undefined;
        if (!connection) fields.connection = 'a source names the connection it reads';
        else if (connection === 'default' || connection === 'none') fields.connection = `a source names its connection: ${connection} is not a connection`;
        else {
            const known = this.options.connections.get(connection);
            if (!known) fields.connection = `the connection ${connection} does not exist`;
            else connectionType = known.type;
        }
        let type = input.type !== undefined ? text(input.type) : (existing?.type ?? '');
        if (connectionType) {
            const fitting = this.typesFor(connectionType);
            if (type) {
                const named = this.options.types().find((t) => t.type === type);
                if (!named) fields.type = `the source type ${type} is not installed`;
                else if (!named.connectionTypes.includes(connectionType)) fields.type = `the source type ${type} cannot open ${connectionType} connections`;
            } else if (fitting.length === 1) type = fitting[0].type;
            else if (fitting.length === 0) fields.type = `no installed source type opens ${connectionType} connections`;
            else fields.type = `several source types open ${connectionType} connections (${fitting.map((t) => t.type).join(', ')}): choose one`;
        }
        const number = (key: 'timeoutMs' | 'maxRows', min: number, max: number): number => {
            const value = input[key] !== undefined ? input[key] : (existing?.[key] ?? SOURCE_DEFAULTS[key]);
            if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
                fields[key] = `${key} is a whole number from ${min} to ${max}`;
                return SOURCE_DEFAULTS[key];
            }
            return value;
        };
        const timeoutMs = number('timeoutMs', 1, 3_600_000);
        const maxRows = number('maxRows', 1, 1_000_000);
        const readOnly = input.readOnly !== undefined ? input.readOnly : (existing?.readOnly ?? SOURCE_DEFAULTS.readOnly);
        if (typeof readOnly !== 'boolean') fields.readOnly = 'readOnly is true or false';
        // A key that is absent keeps what the source has, `null` clears it
        const masking = input.masking !== undefined ? input.masking : existing?.masking;
        if (masking !== undefined && masking !== null && !(MASKING_MODES as readonly unknown[]).includes(masking)) fields.masking = `masking is one of ${MASKING_MODES.join(', ')}`;
        const list = (key: 'maskColumns' | 'dropColumns' | 'allowedObjects' | 'requiredPermissions' | 'exportPermissions'): string[] | undefined => {
            const value = input[key] !== undefined ? input[key] : existing?.[key];
            if (value === undefined || value === null) return undefined;
            if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS || value.some((v) => typeof v !== 'string' || !v.trim() || v.length > MAX_LIST_ITEM_LENGTH)) {
                fields[key] = `${key} is a list of at most ${MAX_LIST_ITEMS} texts`;
                return undefined;
            }
            return value.map((v) => v.trim());
        };
        const maskColumns = list('maskColumns');
        const dropColumns = list('dropColumns');
        const allowedObjects = list('allowedObjects');
        const requiredPermissions = list('requiredPermissions');
        const exportPermissions = list('exportPermissions');
        const audit = input.audit !== undefined ? input.audit : existing?.audit;
        if (audit !== undefined && audit !== null && typeof audit !== 'boolean') fields.audit = 'audit is true or false';
        const description = input.description === null ? '' : input.description !== undefined ? text(input.description) : (existing?.description ?? '');
        if (description.length > 500) fields.description = 'the description is at most 500 characters';
        if (Object.keys(fields).length) throw new DataExplorerSourceError('invalid', 'the source is not valid', fields);
        const now = new Date().toISOString();
        return {
            name,
            ...(description ? { description } : {}),
            type,
            connection,
            readOnly: readOnly as boolean,
            timeoutMs,
            maxRows,
            ...(masking ? { masking } : {}),
            ...(maskColumns?.length ? { maskColumns } : {}),
            ...(dropColumns?.length ? { dropColumns } : {}),
            ...(allowedObjects?.length ? { allowedObjects } : {}),
            ...(requiredPermissions?.length ? { requiredPermissions } : {}),
            ...(exportPermissions?.length ? { exportPermissions } : {}),
            ...(audit !== undefined && audit !== null ? { audit } : {}),
            origin: 'stored',
            version: (existing?.version ?? 0) + 1,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
        };
    }

    private taken(name: string): boolean {
        return this.slots.has(name) || !!this.options.registry().get(name);
    }

    async create(input: DataExplorerSourceInput): Promise<DataExplorerSourceState> {
        return this.serial(async () => {
            await this.load();
            const name = text(input.name);
            if (!DATA_EXPLORER_SOURCE_NAME.test(name)) {
                // checked with the other fields, so the person sees every problem at once
                try {
                    this.build(input, name || 'x');
                } catch (err) {
                    if (err instanceof DataExplorerSourceError) throw new DataExplorerSourceError('invalid', err.message, { name: 'a name is letters, digits, _, . and -, at most 64, starting with a letter or digit', ...err.fields });
                }
                throw new DataExplorerSourceError('invalid', 'the source is not valid', { name: 'a name is letters, digits, _, . and -, at most 64, starting with a letter or digit' });
            }
            const record = this.build(input, name);
            if (this.taken(name)) throw new DataExplorerSourceError('exists', `a data source named ${name} exists already`);
            await this.options.store.put(record, 0);
            const slot: Slot = { record, state: 'error', message: 'not opened yet' };
            this.slots.set(name, slot);
            this.open(slot);
            return this.stateOf(slot);
        });
    }

    async update(name: string, input: DataExplorerSourceInput, expectedVersion: number): Promise<DataExplorerSourceState> {
        return this.serial(async () => {
            await this.load();
            const slot = this.slots.get(name);
            if (!slot) {
                if (this.options.registry().get(name)) throw new DataExplorerSourceError('read_only_origin', `${name} is declared in code or by a plugin and cannot be changed here`);
                throw new DataExplorerSourceError('not_found', `no data source named ${name}`);
            }
            if (slot.record.version !== expectedVersion) throw new DataExplorerSourceError('version_conflict', `the source ${name} was changed meanwhile`);
            const record = this.build(input, name, slot.record);
            await this.options.store.put(record, expectedVersion);
            slot.record = record;
            this.options.cancelRunning(name);
            this.open(slot);
            return this.stateOf(slot);
        });
    }

    async delete(name: string): Promise<boolean> {
        return this.serial(async () => {
            await this.load();
            const slot = this.slots.get(name);
            if (!slot) {
                if (this.options.registry().get(name)) throw new DataExplorerSourceError('read_only_origin', `${name} is declared in code or by a plugin and cannot be deleted here`);
                return false;
            }
            await this.options.store.delete(name);
            this.slots.delete(name);
            this.close(slot);
            return true;
        });
    }

    /**
     * Stores a source the upgrade step made from a provider plugin's old settings (the source keeps its name, so saved queries and permissions that
     * name it keep working). The type is the one installed for the connection, else the connection's own type. A name that exists already is left as is.
     */
    async createStored(record: { name: string; connection?: string; description?: string; settings: Record<string, unknown> }): Promise<void> {
        await this.serial(async () => {
            await this.load();
            if (this.slots.has(record.name)) return;
            const known = record.connection ? this.options.connections.get(record.connection) : undefined;
            const type = (known ? this.typesFor(known.type)[0]?.type : undefined) ?? known?.type ?? '';
            const s = record.settings;
            const input: DataExplorerSourceInput = {
                name: record.name,
                ...(record.description ? { description: record.description } : {}),
                ...(record.connection ? { connection: record.connection } : {}),
                ...(type ? { type } : {}),
                ...(typeof s.readOnly === 'boolean' ? { readOnly: s.readOnly } : {}),
                ...(typeof s.timeoutMs === 'number' ? { timeoutMs: s.timeoutMs } : {}),
                ...(typeof s.maxRows === 'number' ? { maxRows: s.maxRows } : {}),
            };
            const built = this.build(input, record.name);
            await this.options.store.put(built, 0);
            const slot: Slot = { record: built, state: 'error', message: 'not opened yet' };
            this.slots.set(record.name, slot);
            if (this.started) this.open(slot);
        });
    }

    /** Undoes `createStored` when a later write of the upgrade fails. */
    async deleteStored(name: string): Promise<boolean> {
        const slot = this.slots.get(name);
        if (!slot) return false;
        return this.delete(name);
    }

    /** Opens a provider on the connection and runs the type's cheapest check, before anything is saved. Never throws. */
    async test(input: { connection: string; type?: string }): Promise<CliConnectionTestResult> {
        const began = Date.now();
        const done = (result: Omit<CliConnectionTestResult, 'latencyMs'>): CliConnectionTestResult => ({ ...result, latencyMs: Date.now() - began });
        let resolved: CliResolvedConnection | undefined;
        let provider: IDataExplorerProvider | undefined;
        try {
            const name = text(input.connection);
            const known = name ? this.options.connections.get(name) : undefined;
            if (!known) return done({ ok: false, message: `the connection ${name || '(none)'} does not exist` });
            const fitting = this.typesFor(known.type);
            const type = input.type ? this.options.types().find((t) => t.type === input.type) : fitting.length === 1 ? fitting[0] : undefined;
            if (!type) return done({ ok: false, message: input.type ? `the source type ${input.type} is not installed` : fitting.length ? `several source types open ${known.type} connections: send the type` : `no installed source type opens ${known.type} connections` });
            if (!type.connectionTypes.includes(known.type)) return done({ ok: false, message: `the source type ${type.type} cannot open ${known.type} connections` });
            resolved = this.options.connections.resolve(name);
            if (!resolved) return done({ ok: false, message: `the connection ${name} cannot be opened` });
            const now = new Date().toISOString();
            const probe: DataExplorerSourceRecord = { name: 'test', type: type.type, connection: name, ...SOURCE_DEFAULTS, origin: 'stored', version: 1, createdAt: now, updatedAt: now };
            provider = type.create(resolved, probe);
            const checked = type.check ? await type.check(provider) : await provider.getSchemaAsync?.(this.providerOptions(probe, type));
            const serverVersion = type.check && checked && typeof checked === 'object' ? (checked as { serverVersion?: string }).serverVersion : undefined;
            return done({ ok: true, ...(serverVersion ? { serverVersion: this.scrub(serverVersion, resolved) } : {}) });
        } catch (err) {
            return done({ ok: false, message: this.scrub((err as Error)?.message || 'the source could not be opened', resolved) });
        } finally {
            try {
                await provider?.disposeAsync?.();
            } catch {
                // the result is what counts
            }
        }
    }
}
