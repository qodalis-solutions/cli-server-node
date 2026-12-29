import {
    CLI_SECRET_SEGMENT_PATTERN,
    CliSecretError,
    CliSecretMountError,
    isCliConfigSecretRef,
    isValidSecretName,
    validateCliConfigValue,
    type CliConfigSettingDefinition,
    type CliConfigValue,
    type CliPluginLogger,
    type CliSecretBackendClient,
    type CliSecretBackendItem,
    type CliSecretBackendVersion,
    type CliSecretMountInfo,
    type CliSecretMountMeta,
    type CliSecretMountOrigin,
    type CliSecretMountRecord,
    type CliSecretMountState,
    type CliSecretType,
    type ICliSecretBackend,
    type ICliSecretMountStore,
} from '@qodalis/cli-server-abstractions';
import { scrubMessage } from '../connections/connection-test';
import type { CliSecretUse, CliSecrets, SecretMountedEntry } from './cli-secrets';
import { buildSecretContent, type SecretContent } from './secret-types';
import { ENDPOINT_CHANGED, secretsToEnterAgain } from './secret-references';

export const MOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const MOUNT_DEFAULT_REFRESH_SECONDS = 300;
export const MOUNT_MIN_REFRESH_SECONDS = 30;
export const MOUNT_MAX_REFRESH_SECONDS = 86_400;
export const MOUNT_DEFAULT_MAX_STALE_SECONDS = 86_400;
export const MOUNT_MIN_MAX_STALE_SECONDS = 60;
export const MOUNT_MAX_MAX_STALE_SECONDS = 2_592_000;
/** The name of the managed secret that holds a secret field of a mount. */
export const mountSecretName = (id: string, key: string): string => `mount:${id}:${key}`;

const SAFE = /[A-Za-z0-9._-]/;

/**
 * The vault name of a backend's secret (fixture `mountNames`): the backend's name is split on `/`, empty segments dropped, a character outside
 * `[A-Za-z0-9._-]` (a code point) becomes `_`, `-`, `.` and `..` become `_`, a segment is cut to 64; the result sits under the mount's path.
 * Undefined when nothing is left or the full name is not a valid secret name.
 */
export function mountedName(mountPath: string, from: string): string | undefined {
    const segments: string[] = [];
    for (const raw of String(from).split('/')) {
        if (raw === '') continue;
        let seg = '';
        for (const ch of raw) seg += SAFE.test(ch) ? ch : '_';
        if (seg === '-' || seg === '.' || seg === '..') seg = '_';
        segments.push(seg.slice(0, 64));
    }
    if (!segments.length) return undefined;
    const full = `${mountPath}/${segments.join('/')}`;
    return isValidSecretName(full) ? full : undefined;
}

/** The names a backend lists, mapped: the first of two that give the same vault name (backend names in code unit order) is kept. */
export function mapMountedNames(mountPath: string, names: readonly string[]): { kept: Array<{ name: string; from: string }>; skipped: string[] } {
    const kept: Array<{ name: string; from: string }> = [];
    const skipped: string[] = [];
    const taken = new Set<string>();
    for (const from of [...names].sort()) {
        const name = mountedName(mountPath, from);
        if (name === undefined || taken.has(name)) {
            skipped.push(from);
            continue;
        }
        taken.add(name);
        kept.push({ name, from });
    }
    return { kept, skipped };
}

/** Why a path cannot be a mount's, or undefined: 1 to 7 segments of a name (a secret needs at least one more), at most 150 characters. */
export function mountPathProblem(path: unknown): string | undefined {
    const message = 'a mount path is a folder of 1 to 7 segments of letters, digits and _ . - (at most 64 characters each)';
    if (typeof path !== 'string' || path === '' || path.length > 150) return message;
    const parts = path.split('/');
    if (parts.length > 7 || !parts.every((p) => CLI_SECRET_SEGMENT_PATTERN.test(p) && p !== '-' && p !== '.' && p !== '..')) return message;
    return undefined;
}

type SettingValue = CliConfigValue | { secretRef: string } | null;
type SecretOp = { key: string; op: 'set'; value: string } | { key: string; op: 'ref'; ref: string } | { key: string; op: 'clear' };

/** What `create` takes. */
export interface CliSecretMountInput {
    id?: string;
    path: string;
    backend: string;
    description?: string;
    settings?: Record<string, SettingValue>;
    refreshSeconds?: number;
    maxStaleSeconds?: number;
    readOnly?: boolean;
    /** Make the mount without reading its secrets yet (the first refresh is then the next one). */
    deferFirstRefresh?: boolean;
}

export interface CliSecretMountsOptions {
    secrets: CliSecrets;
    store: ICliSecretMountStore;
    /** The backends installed now (plugins add theirs as they start). */
    backends: () => ICliSecretBackend[];
    logger: CliPluginLogger;
    now?: () => number;
    /** A call to a backend that takes longer fails (default 10000). */
    timeoutMs?: number;
    /** Tells the other copies a mount's configuration changed (`secrets:changed`, kind `mount`). */
    publish?: (id: string, change: 'created' | 'updated' | 'deleted') => void;
    /** Called when a mount's state changed (the health list and the notification). */
    onState?: (info: CliSecretMountInfo, previous: CliSecretMountState | undefined) => void;
}

interface Cached {
    from: string;
    item: CliSecretBackendItem;
    content: SecretContent;
    firstSeen: number;
    changedAt: number;
}

interface Runtime {
    record: CliSecretMountRecord;
    origin: CliSecretMountOrigin;
    /** Code and plugin mounts: the settings as given (a secret field as text or a `{ secretRef }`), kept in memory only. */
    external?: Record<string, SettingValue>;
    client?: CliSecretBackendClient;
    timer?: ReturnType<typeof setInterval>;
    refreshing?: Promise<void>;
    attemptAt?: number;
    attemptOk?: boolean;
    successAt?: number;
    error?: string;
    cache: Map<string, Cached>;
    skipped: number;
    reported?: CliSecretMountState;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const isEmpty = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

/**
 * The mounts of the vault (spec 1b.8): folders bound to external backends. A mount reads its backend's secrets into the memory of the vault at
 * start and every `refreshSeconds` (and on demand); what it holds is never written to a file. While the backend cannot be reached the last values
 * are served, marked stale, until `maxStaleSeconds` after the last good read. Its configuration lives in a store like the connections', its
 * credentials as managed secrets.
 */
export class SecretMounts {
    private readonly runtimes = new Map<string, Runtime>();
    private meta: Record<string, CliSecretMountMeta> = {};
    private queue: Promise<unknown> = Promise.resolve();
    private lastStamp = 0;
    private started = false;

    constructor(private readonly options: CliSecretMountsOptions) {
        options.secrets.attachMounts(this);
        options.secrets.addUsageProvider((name) => this.secretUsage(name));
        options.secrets.addRenameRewriter(async (renames) => ({ kind: 'mounts' as const, ...(await this.rewriteSecretRefs(renames)) }));
    }

    private now(): number {
        return this.options.now?.() ?? Date.now();
    }

    private stamp(): string {
        const t = Math.max(this.now(), this.lastStamp + 1);
        this.lastStamp = t;
        return new Date(t).toISOString();
    }

    private write<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.queue.then(fn, fn);
        this.queue = run.catch(() => undefined);
        return run;
    }

    private timeoutMs(): number {
        return this.options.timeoutMs ?? 10_000;
    }

    private timed<T>(promise: Promise<T>, what: string): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = this.timeoutMs();
        return Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${what} timed out after ${limit} ms`)), limit);
            }),
        ]).finally(() => timer && clearTimeout(timer));
    }

    // Life cycle

    /** Loads the stored mounts and reads each of them once (a backend that cannot be reached leaves its mount in error; the server still starts). */
    async start(): Promise<void> {
        this.started = true;
        const doc = await this.options.store.load();
        this.meta = doc.meta;
        for (const record of doc.items) this.add(record, 'stored');
        await Promise.allSettled([...this.runtimes.values()].filter((r) => r.origin === 'stored').map((r) => this.refreshRuntime(r)));
    }

    /** Stops the timers; what the mounts hold stays served until its age runs out. */
    stop(): void {
        for (const rt of this.runtimes.values()) this.unschedule(rt);
    }

    /** Reads the store again (a change by another copy) and what it holds that this copy lacks. */
    async reload(): Promise<void> {
        const doc = await this.options.store.load();
        this.meta = doc.meta;
        const seen = new Set<string>();
        for (const record of doc.items) {
            seen.add(record.id);
            const rt = this.runtimes.get(record.id);
            if (rt && rt.origin === 'stored' && rt.record.version === record.version) continue;
            if (rt) this.drop(rt, false);
            this.add(record, 'stored');
            void this.refreshRuntime(this.runtimes.get(record.id)!);
        }
        for (const rt of [...this.runtimes.values()]) if (rt.origin === 'stored' && !seen.has(rt.record.id)) this.drop(rt, true);
    }

    /** A backend was added (a plugin started): the mounts that waited for it read now. */
    async backendsChanged(): Promise<void> {
        await Promise.allSettled([...this.runtimes.values()].filter((r) => r.attemptOk === false || r.attemptAt === undefined).map((r) => this.refreshRuntime(r)));
    }

    private add(record: CliSecretMountRecord, origin: CliSecretMountOrigin, external?: Record<string, SettingValue>): Runtime {
        const rt: Runtime = { record, origin, ...(external ? { external } : {}), cache: new Map(), skipped: 0 };
        this.runtimes.set(record.id, rt);
        this.schedule(rt);
        return rt;
    }

    private schedule(rt: Runtime): void {
        this.unschedule(rt);
        if (!this.started) return;
        const timer = setInterval(() => void this.refreshRuntime(rt).catch(() => undefined), rt.record.refreshSeconds * 1000);
        timer.unref?.();
        rt.timer = timer;
    }

    private unschedule(rt: Runtime): void {
        if (rt.timer) clearInterval(rt.timer);
        rt.timer = undefined;
    }

    private drop(rt: Runtime, forget: boolean): void {
        this.unschedule(rt);
        void Promise.resolve(rt.client?.dispose?.()).catch(() => undefined);
        this.runtimes.delete(rt.record.id);
        if (forget) this.options.secrets.clearMounted(rt.record.id);
    }

    // Reading the backend

    private backend(id: string): ICliSecretBackend | undefined {
        return this.options.backends().find((b) => b.id === id);
    }

    /** The settings of a mount as the backend takes them: defaults filled, the secret fields resolved from their managed secrets or references. */
    private settingsOf(rt: Runtime, backend: ICliSecretBackend): { settings: Record<string, CliConfigValue>; secretValues: string[] } {
        const settings: Record<string, CliConfigValue> = {};
        const secretValues: string[] = [];
        for (const f of backend.settings) {
            if (f.type === 'secret') {
                let value: string | undefined;
                if (rt.external) {
                    const raw = rt.external[f.key];
                    value = isCliConfigSecretRef(raw) ? this.options.secrets.getSync(raw.secretRef) : typeof raw === 'string' ? raw : undefined;
                } else {
                    const own = rt.record.secrets[f.key];
                    if (own) value = this.options.secrets.getSync(own.secretRef ?? mountSecretName(rt.record.id, f.key));
                }
                if (value !== undefined) {
                    settings[f.key] = value;
                    secretValues.push(value);
                }
                continue;
            }
            const given = rt.external ? (rt.external[f.key] as CliConfigValue | undefined) : rt.record.settings[f.key];
            const value = given !== undefined && given !== null && !isCliConfigSecretRef(given) ? given : f.default;
            if (value !== undefined && value !== null) settings[f.key] = value as CliConfigValue;
        }
        return { settings, secretValues };
    }

    private clientOf(rt: Runtime, backend: ICliSecretBackend): { client: CliSecretBackendClient; secretValues: string[] } {
        const { settings, secretValues } = this.settingsOf(rt, backend);
        if (!rt.client) {
            rt.client = backend.connect(settings, { mount: rt.record.id, readOnly: rt.record.readOnly, timeoutMs: this.timeoutMs(), logger: this.options.logger });
        }
        return { client: rt.client, secretValues };
    }

    private secretValuesOf(rt: Runtime): string[] {
        const backend = this.backend(rt.record.backend);
        return backend ? this.settingsOf(rt, backend).secretValues : [];
    }

    private scrub(rt: Runtime, err: unknown): string {
        const raw = err instanceof Error ? err.message : String(err);
        return scrubMessage(raw || 'the backend did not answer', this.secretValuesOf(rt)).slice(0, 500);
    }

    /** Checks and builds what the vault holds of an item; undefined when it cannot be one. */
    private contentOf(item: CliSecretBackendItem): SecretContent | undefined {
        const type: CliSecretType = item.type ?? (item.fields ? 'keyvalue' : 'text');
        try {
            return buildSecretContent(type, type === 'text' ? { value: item.value ?? '' } : (item.fields ?? {}));
        } catch {
            return undefined;
        }
    }

    refreshRuntime(rt: Runtime): Promise<void> {
        if (rt.refreshing) return rt.refreshing;
        const run = this.attempt(rt).finally(() => {
            rt.refreshing = undefined;
        });
        rt.refreshing = run;
        return run;
    }

    private async attempt(rt: Runtime): Promise<void> {
        try {
            const backend = this.backend(rt.record.backend);
            if (!backend) throw new Error(`the backend ${rt.record.backend} is not installed`);
            const { client } = this.clientOf(rt, backend);
            const listed = await this.timed(client.list(''), 'listing the secrets');
            const { kept, skipped } = mapMountedNames(
                rt.record.path,
                listed.map((i) => i.name),
            );
            const byFrom = new Map(listed.map((i) => [i.name, i]));
            const next = new Map<string, Cached>();
            let bad = 0;
            const now = this.now();
            for (let i = 0; i < kept.length; i += 8) {
                await Promise.all(
                    kept.slice(i, i + 8).map(async ({ name, from }) => {
                        let item = byFrom.get(from)!;
                        if (item.value === undefined && item.fields === undefined) item = (await this.timed(client.get(from), `reading ${from}`)) ?? item;
                        const content = this.contentOf(item);
                        if (!content) return void bad++;
                        const prev = rt.cache.get(name);
                        next.set(name, { from, item, content, firstSeen: prev?.firstSeen ?? now, changedAt: prev && prev.content.sealed === content.sealed ? prev.changedAt : now });
                    }),
                );
            }
            rt.cache = next;
            rt.skipped = skipped.length + bad;
            rt.successAt = this.now();
            rt.attemptOk = true;
            rt.error = undefined;
        } catch (err) {
            rt.attemptOk = false;
            rt.error = this.scrub(rt, err);
            // A client that failed may hold a dead session: the next try connects again
            void Promise.resolve(rt.client?.dispose?.()).catch(() => undefined);
            rt.client = undefined;
            this.options.logger.warn(`secrets: the mount ${rt.record.id} could not be read: ${rt.error}`);
        }
        rt.attemptAt = this.now();
        this.sync(rt);
        this.report(rt);
    }

    /** Hands what the mount holds to the vault. */
    private sync(rt: Runtime): void {
        const path = rt.record.path;
        const entries: SecretMountedEntry[] = [];
        for (const [name, c] of rt.cache) {
            const meta = this.meta[name] ?? {};
            entries.push({
                name,
                type: c.content.type,
                sealed: c.content.sealed,
                fieldNames: c.content.fieldNames,
                ...(c.content.certificate ? { certificate: c.content.certificate } : {}),
                ...(c.content.file ? { file: c.content.file } : {}),
                version: c.item.version ?? 1,
                createdAt: c.item.createdAt ?? new Date(c.firstSeen).toISOString(),
                updatedAt: c.item.updatedAt ?? new Date(c.changedAt).toISOString(),
                rotatedAt: c.item.updatedAt ?? new Date(c.changedAt).toISOString(),
                ...(c.item.expiresAt ? { backendExpiresAt: c.item.expiresAt } : {}),
                ...(c.item.description ? { backendDescription: c.item.description } : {}),
                meta,
            });
        }
        // Local metadata of a secret the backend no longer has: kept, listed as missing
        if (rt.successAt !== undefined) {
            for (const [name, meta] of Object.entries(this.meta)) {
                if (name.startsWith(`${path}/`) && !rt.cache.has(name)) {
                    const at = new Date(rt.successAt).toISOString();
                    entries.push({ name, type: 'text', fieldNames: [], version: 1, createdAt: at, updatedAt: at, rotatedAt: at, meta, missing: true });
                }
            }
        }
        this.options.secrets.setMounted(rt.record.id, entries);
    }

    private report(rt: Runtime): void {
        const info = this.infoOf(rt);
        const previous = rt.reported;
        if (previous === info.state) return;
        rt.reported = info.state;
        try {
            this.options.onState?.(info, previous);
        } catch (err) {
            this.options.logger.warn(`secrets: a mount state listener failed: ${(err as Error).message}`);
        }
    }

    // State

    private stateOf(rt: Runtime): { state: CliSecretMountState; serving: boolean; stale: boolean } {
        if (rt.successAt === undefined) return { state: rt.attemptAt === undefined ? 'pending' : 'error', serving: false, stale: false };
        const tooOld = this.now() - rt.successAt > rt.record.maxStaleSeconds * 1000;
        if (tooOld) return { state: 'error', serving: false, stale: true };
        if (rt.attemptOk === false) return { state: 'stale', serving: true, stale: true };
        return { state: 'ok', serving: true, stale: false };
    }

    private writableOf(rt: Runtime): boolean {
        return !rt.record.readOnly && this.backend(rt.record.backend)?.capabilities.write === true;
    }

    // The vault's side (CliSecretMountHost)

    /** The mount a name sits in (or is the path of). */
    mountAt(name: string): string | undefined {
        for (const rt of this.runtimes.values()) if (name === rt.record.path || name.startsWith(`${rt.record.path}/`)) return rt.record.id;
        return undefined;
    }

    /** The mounts whose path is `path`, inside it or above it. */
    overlapping(path: string): string[] {
        return [...this.runtimes.values()].filter((r) => r.record.path === path || r.record.path.startsWith(`${path}/`) || path.startsWith(`${r.record.path}/`)).map((r) => r.record.id);
    }

    paths(): Array<{ id: string; path: string }> {
        return [...this.runtimes.values()].map((r) => ({ id: r.record.id, path: r.record.path }));
    }

    /** What the vault needs to know of a mount on every read. */
    status(id: string): { serving: boolean; stale: boolean; writable: boolean; readOnly: boolean; versions: boolean } | undefined {
        const rt = this.runtimes.get(id);
        if (!rt) return undefined;
        const s = this.stateOf(rt);
        const caps = this.backend(rt.record.backend)?.capabilities;
        return { serving: s.serving, stale: s.stale, writable: this.writableOf(rt), readOnly: !this.writableOf(rt), versions: caps?.versions === true };
    }

    private runtimeOf(id: string): Runtime {
        const rt = this.runtimes.get(id);
        if (!rt) throw new CliSecretMountError('not_found', `there is no mount ${id}`);
        return rt;
    }

    private clientForWrite(rt: Runtime): CliSecretBackendClient {
        const backend = this.backend(rt.record.backend);
        if (!backend) throw new CliSecretError('backend', `the backend ${rt.record.backend} is not installed`);
        return this.clientOf(rt, backend).client;
    }

    private refusal(rt: Runtime, what: string): CliSecretError {
        const backend = this.backend(rt.record.backend);
        const why = rt.record.readOnly ? `the mount ${rt.record.id} is read-only` : !backend ? `the backend ${rt.record.backend} is not installed` : `${backend.title} cannot ${what} here`;
        return new CliSecretError('mounted', `${why}: change it in the backend`);
    }

    private backendError(rt: Runtime, err: unknown): CliSecretError {
        return new CliSecretError('backend', this.scrub(rt, err));
    }

    /** Writes a secret to the backend (a new one or a new value) and takes the answer into the cache. */
    async putSecret(id: string, name: string, content: { type: CliSecretType; value?: string; fields?: Record<string, unknown> }): Promise<void> {
        const rt = this.runtimeOf(id);
        if (!this.writableOf(rt)) throw this.refusal(rt, 'write');
        const from = rt.cache.get(name)?.from ?? name.slice(rt.record.path.length + 1);
        if (!from || name === rt.record.path) throw new CliSecretError('invalid', `${name} is the mount itself: a secret has a name below it`);
        try {
            const client = this.clientForWrite(rt);
            if (!client.put) throw this.refusal(rt, 'write');
            await this.timed(client.put(from, content), `writing ${from}`);
            const written = await this.timed(client.get(from), `reading ${from}`).catch(() => undefined);
            const item: CliSecretBackendItem = written ?? { name: from, type: content.type, ...(content.value !== undefined ? { value: content.value } : {}), ...(content.fields ? { fields: content.fields } : {}), version: (rt.cache.get(name)?.item.version ?? 0) + 1 };
            const built = this.contentOf(item);
            if (!built) throw new Error('the backend answered with a secret the vault cannot hold');
            const prev = rt.cache.get(name);
            const now = this.now();
            rt.cache.set(name, { from, item, content: built, firstSeen: prev?.firstSeen ?? now, changedAt: now });
        } catch (err) {
            if (err instanceof CliSecretError) throw err;
            throw this.backendError(rt, err);
        }
        this.sync(rt);
    }

    /** Deletes a secret in the backend; a secret the backend no longer has (listed as missing) only loses its local metadata. */
    async removeSecret(id: string, name: string): Promise<boolean> {
        const rt = this.runtimeOf(id);
        const cached = rt.cache.get(name);
        if (cached) {
            if (!this.writableOf(rt)) throw this.refusal(rt, 'delete');
            try {
                const client = this.clientForWrite(rt);
                if (!client.delete) throw this.refusal(rt, 'delete');
                await this.timed(client.delete(cached.from), `deleting ${cached.from}`);
            } catch (err) {
                if (err instanceof CliSecretError) throw err;
                throw this.backendError(rt, err);
            }
            rt.cache.delete(name);
        } else if (!this.meta[name]) return false;
        await this.setMeta(name, null);
        this.sync(rt);
        return true;
    }

    /** Keeps the dates and the description of a mounted secret here (never in the backend). `null` removes them all. */
    async setMeta(name: string, meta: CliSecretMountMeta | null): Promise<void> {
        const clean = meta ? Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined)) : null;
        await this.options.store.putMeta(name, clean && Object.keys(clean).length ? (clean as CliSecretMountMeta) : null);
        if (clean && Object.keys(clean).length) this.meta[name] = clean as CliSecretMountMeta;
        else delete this.meta[name];
        const id = this.mountAt(name);
        const rt = id ? this.runtimes.get(id) : undefined;
        if (rt) this.sync(rt);
    }

    metaOf(name: string): CliSecretMountMeta | undefined {
        return this.meta[name];
    }

    /** The versions the backend keeps (empty items when it keeps none is a 409 for the caller: see {@link status}). */
    async versionsOf(id: string, name: string): Promise<CliSecretBackendVersion[]> {
        const rt = this.runtimeOf(id);
        const cached = rt.cache.get(name);
        const client = this.clientForWrite(rt);
        if (!client.versions || !cached) throw this.refusal(rt, 'list versions');
        try {
            return await this.timed(client.versions(cached.from), 'listing versions');
        } catch (err) {
            throw this.backendError(rt, err);
        }
    }

    async versionContent(id: string, name: string, version: number): Promise<CliSecretBackendItem | undefined> {
        const rt = this.runtimeOf(id);
        const cached = rt.cache.get(name);
        const client = this.clientForWrite(rt);
        if (!client.getVersion || !cached) throw this.refusal(rt, 'read a version');
        try {
            return await this.timed(client.getVersion(cached.from, version), `reading version ${version}`);
        } catch (err) {
            throw this.backendError(rt, err);
        }
    }

    // Configuration

    backends(): Array<{ id: string; title: string; description?: string; capabilities: ICliSecretBackend['capabilities']; settings: CliConfigSettingDefinition[] }> {
        return this.options.backends().map((b) => ({ id: b.id, title: b.title, ...(b.description ? { description: b.description } : {}), capabilities: { ...b.capabilities }, settings: b.settings }));
    }

    private infoOf(rt: Runtime): CliSecretMountInfo {
        const backend = this.backend(rt.record.backend);
        const s = this.stateOf(rt);
        const r = rt.record;
        const secrets: CliSecretMountInfo['secrets'] = {};
        for (const f of backend?.settings ?? []) if (f.type === 'secret') secrets[f.key] = rt.external ? { isSet: !isEmpty(rt.external[f.key]), ...(isCliConfigSecretRef(rt.external[f.key]) ? { secretRef: (rt.external[f.key] as { secretRef: string }).secretRef } : {}) } : { isSet: !!r.secrets[f.key], ...(r.secrets[f.key]?.secretRef ? { secretRef: r.secrets[f.key].secretRef } : {}) };
        const settings: Record<string, CliConfigValue> = {};
        for (const f of backend?.settings ?? []) if (f.type !== 'secret') settings[f.key] = (rt.external ? (rt.external[f.key] as CliConfigValue) : r.settings[f.key]) ?? (f.default as CliConfigValue) ?? null;
        return {
            id: r.id,
            path: r.path,
            backend: r.backend,
            ...(backend ? { backendTitle: backend.title } : {}),
            ...(r.description ? { description: r.description } : {}),
            origin: rt.origin,
            settings,
            secrets,
            refreshSeconds: r.refreshSeconds,
            maxStaleSeconds: r.maxStaleSeconds,
            writable: this.writableOf(rt),
            readOnly: r.readOnly,
            state: s.state,
            ...(rt.successAt !== undefined ? { lastRefreshAt: new Date(rt.successAt).toISOString() } : {}),
            ...(rt.attemptAt !== undefined ? { lastAttemptAt: new Date(rt.attemptAt).toISOString() } : {}),
            ...(rt.error && rt.attemptOk === false ? { lastError: rt.error } : {}),
            count: rt.cache.size,
            skipped: rt.skipped,
            capabilities: backend?.capabilities ?? { write: false, versions: false, list: false },
            version: r.version,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
            ...(r.lastTest ? { lastTest: r.lastTest } : {}),
        };
    }

    get(id: string): CliSecretMountInfo | undefined {
        const rt = this.runtimes.get(id);
        return rt ? this.infoOf(rt) : undefined;
    }

    list(filter: { page?: number; size?: number; q?: string } = {}): { items: CliSecretMountInfo[]; total: number } {
        const q = filter.q?.toLowerCase();
        const all = [...this.runtimes.values()]
            .map((rt) => this.infoOf(rt))
            .filter((m) => !q || m.id.toLowerCase().includes(q) || m.path.toLowerCase().includes(q) || (m.description ?? '').toLowerCase().includes(q))
            .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        if (filter.page === undefined && filter.size === undefined) return { items: all, total: all.length };
        const size = filter.size ?? 20;
        const page = filter.page ?? 1;
        return { items: all.slice((page - 1) * size, page * size), total: all.length };
    }

    /** The page header's view: id, path, backend, state and count. */
    summaries(): Array<{ id: string; path: string; backend: string; state: CliSecretMountState; count: number; stale?: true; lastRefreshAt?: string }> {
        return [...this.runtimes.values()].map((rt) => {
            const i = this.infoOf(rt);
            return { id: i.id, path: i.path, backend: i.backend, state: i.state, count: i.count, ...(this.stateOf(rt).stale ? { stale: true as const } : {}), ...(i.lastRefreshAt ? { lastRefreshAt: i.lastRefreshAt } : {}) };
        });
    }

    /** The mounts that point at a shared secret (the vault's usage of it). */
    secretUsage(secretName: string): CliSecretUse[] {
        const uses: CliSecretUse[] = [];
        for (const rt of this.runtimes.values()) {
            const holds = Object.values(rt.record.secrets).some((own) => own.secretRef === secretName) || Object.values(rt.external ?? {}).some((v) => isCliConfigSecretRef(v) && v.secretRef === secretName);
            if (holds) uses.push({ kind: 'mount', mount: rt.record.id });
        }
        return uses;
    }

    private invalid(fields: Record<string, string>): CliSecretMountError {
        const message = Object.entries(fields).map(([k, p]) => `${k} ${p}`).join('; ');
        return new CliSecretMountError('invalid', message || 'invalid mount', fields);
    }

    private refProblem(name: string): string | undefined {
        if (name.includes('@')) return `there is no secret ${name}`;
        const info = this.options.secrets.describeSync(name);
        if (!info) return `there is no secret ${name}`;
        if (info.managed) return `${name} is managed by the server and cannot be used by a mount`;
        if (info.mount) return `${name} is itself in a mount`;
        if (info.owner !== null) return `${name} belongs to the plugin ${info.owner}`;
        if (!info.readable) return `${name} cannot be read with this server's keys`;
        return undefined;
    }

    /** Applies a patch to the settings of a mount and checks the result. */
    private plan(backend: ICliSecretBackend, existing: { settings: Record<string, CliConfigValue>; secrets: Record<string, { secretRef?: string }> } | undefined, patch: Record<string, SettingValue>): { settings: Record<string, CliConfigValue>; secrets: Record<string, { secretRef?: string }>; ops: SecretOp[] } {
        const errors: Record<string, string> = {};
        const settings: Record<string, CliConfigValue> = { ...existing?.settings };
        const secrets: Record<string, { secretRef?: string }> = { ...existing?.secrets };
        const ops: SecretOp[] = [];
        for (const [key, raw] of Object.entries(patch ?? {})) {
            const f = backend.settings.find((x) => x.key === key);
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
                    const problem = this.refProblem(raw.secretRef);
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
        if (existing) for (const key of secretsToEnterAgain(backend.settings, existing, settings, patch ?? {})) errors[key] = ENDPOINT_CHANGED;
        for (const f of backend.settings) {
            if (errors[f.key] || f.validation?.required !== true) continue;
            const set = f.type === 'secret' ? !!secrets[f.key] : !isEmpty(settings[f.key]) || !isEmpty(f.default);
            if (!set) errors[f.key] = 'is required';
        }
        if (Object.keys(errors).length) throw this.invalid(errors);
        return { settings, secrets, ops };
    }

    private async applyOps(id: string, ops: SecretOp[]): Promise<() => Promise<void>> {
        const vault = this.options.secrets;
        const written: string[] = [];
        const undo = async (): Promise<void> => {
            for (const name of written) await vault.delete(name).catch(() => undefined);
        };
        try {
            for (const op of ops) {
                const name = mountSecretName(id, op.key);
                if (op.op === 'set') {
                    await vault.set(name, op.value, { owner: null, managed: true, description: `Mount ${id}: ${op.key}` });
                    written.push(name);
                } else if (vault.describeSync(name)) await vault.delete(name);
            }
        } catch (err) {
            await undo();
            throw err;
        }
        return undo;
    }

    private limits(input: { refreshSeconds?: unknown; maxStaleSeconds?: unknown }, existing?: CliSecretMountRecord): { refreshSeconds: number; maxStaleSeconds: number } {
        const errors: Record<string, string> = {};
        const whole = (v: unknown, min: number, max: number, key: string, fallback: number): number => {
            if (v === undefined) return fallback;
            if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
                errors[key] = `is a whole number of seconds from ${min} to ${max}`;
                return fallback;
            }
            return v;
        };
        const refreshSeconds = whole(input.refreshSeconds, MOUNT_MIN_REFRESH_SECONDS, MOUNT_MAX_REFRESH_SECONDS, 'refreshSeconds', existing?.refreshSeconds ?? MOUNT_DEFAULT_REFRESH_SECONDS);
        const maxStaleSeconds = whole(input.maxStaleSeconds, MOUNT_MIN_MAX_STALE_SECONDS, MOUNT_MAX_MAX_STALE_SECONDS, 'maxStaleSeconds', existing?.maxStaleSeconds ?? MOUNT_DEFAULT_MAX_STALE_SECONDS);
        if (!errors.maxStaleSeconds && maxStaleSeconds < refreshSeconds) errors.maxStaleSeconds = 'cannot be shorter than refreshSeconds';
        if (Object.keys(errors).length) throw this.invalid(errors);
        return { refreshSeconds, maxStaleSeconds };
    }

    private checkPath(path: string, ownId?: string): void {
        const problem = mountPathProblem(path);
        if (problem) throw this.invalid({ path: problem });
        for (const rt of this.runtimes.values()) {
            if (rt.record.id === ownId) continue;
            const other = rt.record.path;
            if (other === path || other.startsWith(`${path}/`) || path.startsWith(`${other}/`)) throw new CliSecretMountError('overlaps', `the path ${path} overlaps the mount ${rt.record.id} (${other}): mounts do not nest`);
        }
        const builtin = this.options.secrets.keysSync().some((k) => !k.includes('@') && !this.options.secrets.describeSync(k)?.mount && (k === path || k.startsWith(`${path}/`)));
        if (builtin) throw new CliSecretMountError('not_empty', `the folder ${path} already holds secrets of the vault: move them away first`);
    }

    private idOf(input: CliSecretMountInput): string {
        const id = input.id ?? String(input.path ?? '').replace(/\//g, '-');
        if (id === 'test' || !MOUNT_ID_PATTERN.test(id)) throw this.invalid({ id: id === 'test' ? 'is reserved (a route)' : 'is letters, digits and _ . - (1 to 64 characters, starting with a letter or digit)' });
        return id;
    }

    async create(input: CliSecretMountInput): Promise<CliSecretMountInfo> {
        const created = await this.write(async () => {
            if (!input || typeof input !== 'object') throw this.invalid({ body: 'must be an object' });
            const pathProblem = mountPathProblem(input.path);
            if (pathProblem) throw this.invalid({ path: pathProblem });
            const id = this.idOf(input);
            if (this.runtimes.has(id)) throw new CliSecretMountError('exists', `there is already a mount ${id}`);
            const backend = this.backend(input.backend);
            if (!backend) throw this.invalid({ backend: `unknown backend ${text(input.backend)}` });
            this.checkPath(input.path);
            const limits = this.limits(input);
            if (input.readOnly !== undefined && typeof input.readOnly !== 'boolean') throw this.invalid({ readOnly: 'must be true or false' });
            if (input.description !== undefined && typeof input.description !== 'string') throw this.invalid({ description: 'must be text' });
            const plan = this.plan(backend, undefined, input.settings ?? {});
            const now = this.stamp();
            const record: CliSecretMountRecord = {
                id,
                path: input.path,
                backend: backend.id,
                ...(input.description ? { description: input.description } : {}),
                settings: plan.settings,
                secrets: plan.secrets,
                ...limits,
                readOnly: input.readOnly === true,
                version: 1,
                createdAt: now,
                updatedAt: now,
            };
            const undo = await this.applyOps(id, plan.ops);
            try {
                await this.options.store.putItem(record, 0);
            } catch (err) {
                await undo();
                if (err instanceof CliSecretMountError && err.code === 'version_conflict') throw new CliSecretMountError('exists', `there is already a mount ${id}`);
                throw err;
            }
            const rt = this.add(record, 'stored');
            this.options.publish?.(id, 'created');
            return rt;
        });
        if (input.deferFirstRefresh !== true) await this.refreshRuntime(created).catch(() => undefined);
        return this.infoOf(created);
    }

    /** A mount declared in code or by a plugin: in memory only, never stored, read-only for the API. Its secrets are read at the next refresh (or now, when started). */
    registerExternal(input: { id: string; path: string; backend: string; origin: 'code' | 'plugin'; settings?: Record<string, SettingValue>; description?: string; refreshSeconds?: number; maxStaleSeconds?: number; readOnly?: boolean }): void {
        const pathProblem = mountPathProblem(input.path);
        if (pathProblem) throw new Error(`mount ${input.id}: ${pathProblem}`);
        if (!MOUNT_ID_PATTERN.test(input.id)) throw new Error(`mount ${input.id}: not a valid id`);
        if (this.runtimes.has(input.id)) throw new Error(`there is already a mount ${input.id}`);
        this.checkPath(input.path);
        const limits = this.limits(input);
        const now = this.stamp();
        const record: CliSecretMountRecord = { id: input.id, path: input.path, backend: input.backend, ...(input.description ? { description: input.description } : {}), settings: {}, secrets: {}, ...limits, readOnly: input.readOnly === true, version: 1, createdAt: now, updatedAt: now };
        const rt = this.add(record, input.origin, input.settings ?? {});
        if (this.started) void this.refreshRuntime(rt).catch(() => undefined);
    }

    async update(id: string, patch: { description?: string; settings?: Record<string, SettingValue>; refreshSeconds?: number; maxStaleSeconds?: number; readOnly?: boolean }, expectedVersion: number): Promise<CliSecretMountInfo> {
        const rt = await this.write(async () => {
            const rt = this.runtimeOf(id);
            if (rt.origin !== 'stored') throw new CliSecretMountError('read_only_origin', `the mount ${id} is declared in ${rt.origin === 'code' ? 'code' : 'a plugin'} and cannot be changed here`);
            if (rt.record.version !== expectedVersion) throw new CliSecretMountError('version_conflict', `the mount ${id} was changed meanwhile`);
            const backend = this.backend(rt.record.backend);
            if (!backend) throw new CliSecretMountError('unavailable', `the backend ${rt.record.backend} is not installed`);
            const limits = this.limits(patch, rt.record);
            if (patch.readOnly !== undefined && typeof patch.readOnly !== 'boolean') throw this.invalid({ readOnly: 'must be true or false' });
            if (patch.description !== undefined && typeof patch.description !== 'string') throw this.invalid({ description: 'must be text' });
            const plan = this.plan(backend, rt.record, patch.settings ?? {});
            const undo = await this.applyOps(id, plan.ops);
            const next: CliSecretMountRecord = {
                ...rt.record,
                ...(patch.description !== undefined ? (patch.description ? { description: patch.description } : {}) : {}),
                settings: plan.settings,
                secrets: plan.secrets,
                ...limits,
                readOnly: patch.readOnly ?? rt.record.readOnly,
                version: rt.record.version + 1,
                updatedAt: this.stamp(),
            };
            if (patch.description === '') delete next.description;
            try {
                await this.options.store.putItem(next, rt.record.version);
            } catch (err) {
                await undo();
                throw err;
            }
            rt.record = next;
            void Promise.resolve(rt.client?.dispose?.()).catch(() => undefined);
            rt.client = undefined;
            this.schedule(rt);
            this.options.publish?.(id, 'updated');
            return rt;
        });
        await this.refreshRuntime(rt).catch(() => undefined);
        return this.infoOf(rt);
    }

    async delete(id: string): Promise<boolean> {
        return this.write(async () => {
            const rt = this.runtimes.get(id);
            if (!rt) return false;
            if (rt.origin !== 'stored') throw new CliSecretMountError('read_only_origin', `the mount ${id} is declared in ${rt.origin === 'code' ? 'code' : 'a plugin'} and cannot be removed here`);
            await this.options.store.deleteItem(id);
            for (const key of Object.keys(rt.record.secrets)) {
                const name = mountSecretName(id, key);
                if (!rt.record.secrets[key].secretRef && this.options.secrets.describeSync(name)) await this.options.secrets.delete(name).catch(() => undefined);
            }
            for (const name of Object.keys(this.meta)) {
                if (name.startsWith(`${rt.record.path}/`)) {
                    await this.options.store.putMeta(name, null);
                    delete this.meta[name];
                }
            }
            this.drop(rt, true);
            this.options.publish?.(id, 'deleted');
            return true;
        });
    }

    /** Reads the mount's backend now (the "Refresh now" of the Console). */
    async refresh(id: string): Promise<CliSecretMountInfo> {
        const rt = this.runtimeOf(id);
        await this.refreshRuntime(rt);
        return this.infoOf(rt);
    }

    /**
     * Tries a backend with settings (not saved yet) or a saved mount: connects, asks its health and counts what it lists. A message holds no credential.
     * `{ backend, settings, id? }`: with an `id` the saved settings of that mount fill what is left out (a secret field not sent keeps its stored value).
     */
    async test(target: string | { backend: string; settings: Record<string, SettingValue>; id?: string }): Promise<{ ok: boolean; message?: string; serverVersion?: string; secrets?: number; latencyMs: number }> {
        let rt: Runtime;
        let named: Runtime | undefined;
        if (typeof target === 'string') {
            named = this.runtimeOf(target);
            rt = named;
        } else {
            const backend = this.backend(target?.backend);
            if (!backend) throw this.invalid({ backend: `unknown backend ${text(target?.backend)}` });
            const existing = target.id ? this.runtimes.get(target.id) : undefined;
            const base = existing && existing.record.backend === backend.id && existing.origin === 'stored' ? existing.record : undefined;
            const plan = this.plan(backend, base, target.settings ?? {});
            const external: Record<string, SettingValue> = { ...plan.settings };
            for (const f of backend.settings) {
                if (f.type !== 'secret') continue;
                const op = [...plan.ops].reverse().find((o) => o.key === f.key);
                if (op?.op === 'set') external[f.key] = op.value;
                else if (op?.op === 'ref') external[f.key] = { secretRef: op.ref };
                else if (op?.op !== 'clear' && base?.secrets[f.key]) {
                    const own = base.secrets[f.key];
                    const v = this.options.secrets.getSync(own.secretRef ?? mountSecretName(base.id, f.key));
                    if (v !== undefined) external[f.key] = v;
                }
            }
            const now = this.stamp();
            rt = { record: { id: target.id ?? '(test)', path: '(test)', backend: backend.id, settings: {}, secrets: {}, refreshSeconds: 300, maxStaleSeconds: 3600, readOnly: true, version: 0, createdAt: now, updatedAt: now }, origin: 'code', external, cache: new Map(), skipped: 0 };
        }
        const started = Date.now();
        let outcome: { ok: boolean; message?: string; serverVersion?: string; secrets?: number };
        const backend = this.backend(rt.record.backend);
        try {
            if (!backend) throw new Error(`the backend ${rt.record.backend} is not installed`);
            const { settings } = this.settingsOf(rt, backend);
            const client = named ? this.clientOf(rt, backend).client : backend.connect(settings, { mount: rt.record.id, readOnly: true, timeoutMs: this.timeoutMs(), logger: this.options.logger });
            try {
                const health = await this.timed(client.health(), 'the health check');
                if (!health.ok) outcome = { ok: false, message: this.scrub(rt, health.message ?? 'the backend says it is not healthy') };
                else {
                    const listed = await this.timed(client.list(''), 'listing the secrets');
                    outcome = { ok: true, ...(health.serverVersion ? { serverVersion: this.scrub(rt, health.serverVersion) } : {}), secrets: listed.length };
                }
            } finally {
                if (!named) await Promise.resolve(client.dispose?.()).catch(() => undefined);
            }
        } catch (err) {
            outcome = { ok: false, message: this.scrub(rt, err) };
        }
        const result = { ...outcome, latencyMs: Date.now() - started };
        if (named && named.origin === 'stored') {
            const lastTest = { ok: result.ok, at: new Date().toISOString(), ...(result.message ? { message: result.message } : {}) };
            named.record = { ...named.record, lastTest };
            await this.write(() => this.options.store.putItem(named!.record)).catch(() => undefined);
        }
        return result;
    }

    /** Rewrites the references to shared secrets that a folder rename moved. */
    async rewriteSecretRefs(renames: ReadonlyMap<string, string>): Promise<{ updated: number; undo: () => Promise<void> }> {
        const changed: Array<{ before: CliSecretMountRecord; after: CliSecretMountRecord }> = [];
        const rollback = async (): Promise<void> => {
            for (const { before, after } of changed.reverse()) {
                const back = { ...before, version: after.version + 1 };
                await this.options.store.putItem(back, after.version).catch(() => undefined);
                const rt = this.runtimes.get(back.id);
                if (rt) rt.record = back;
            }
        };
        try {
            for (const rt of [...this.runtimes.values()]) {
                if (rt.origin !== 'stored') continue;
                const secrets: Record<string, { secretRef?: string }> = {};
                let touched = false;
                for (const [key, own] of Object.entries(rt.record.secrets)) {
                    const to = own.secretRef ? renames.get(own.secretRef) : undefined;
                    secrets[key] = to ? { secretRef: to } : own;
                    if (to) touched = true;
                }
                if (!touched) continue;
                const after = { ...rt.record, secrets, version: rt.record.version + 1, updatedAt: this.stamp() };
                await this.options.store.putItem(after, rt.record.version);
                changed.push({ before: rt.record, after });
                rt.record = after;
            }
        } catch (err) {
            await rollback();
            throw err;
        }
        return { updated: changed.length, undo: rollback };
    }
}
