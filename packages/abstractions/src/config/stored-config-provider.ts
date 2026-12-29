import {
    QD_CONFIG_KEY,
    QdConfigConflictError,
    QdConfigValidationError,
    type QdConfigContext,
    type QdConfigEntry,
    type QdConfigEntryType,
    type QdConfigErrors,
    type QdConfigOrigin,
    type QdConfigProviderStorage,
    type QdConfigSecretRefValue,
    type QdConfigSecretResolver,
    type QdConfigSection,
    type QdConfigSource,
    type QdConfigUpdateResult,
    type QdConfigValidation,
    type QdConfigValue,
    type IQdConfigProvider,
    type IQdConfigWriter,
} from './config-types';
import { QD_CONFIG_STORE_STORAGE, InMemoryConfigStore, type QdConfigStoredSection, type IQdConfigStore } from './config-store';
import { isSecretReference, secretReferenceName } from '../secrets';
import { qdConfigConditionHolds, type QdConfigChoicesDeclaration, type QdConfigConnectionDeclaration, type QdConfigItems, type QdConfigVisibleWhen } from './config-choices';
import { cloneQdConfigValue, inferQdConfigEntryType, isQdConfigSecretRef } from './config-validation';
import { QdSectionQueue } from './section-queue';

/** A setting of a {@link QdStoredConfigProvider}. */
export interface QdConfigSettingDefinition {
    key: string;
    label?: string;
    description?: string;
    type: QdConfigEntryType;
    /** The value when nothing is stored (what the host configured); `null` when none. */
    default?: QdConfigValue;
    /**
     * Where `default` comes from (e.g. `environment` when the host read it from a variable, `code` for a plugin's code
     * options); default `default`. A stored value shows the store's source and origin `setting`.
     */
    source?: QdConfigSource;
    /** Can be changed (default true). A read-only setting shows `value()` (or `default`). */
    mutable?: boolean;
    requiresRestart?: boolean;
    /** Never returned; every `secret` is sensitive. */
    sensitive?: boolean;
    validation?: QdConfigValidation;
    /**
     * The plugin needs a value to run: without one (`null`, `''`, `[]`) it loads as `needs-configuration`
     * ({@link QdStoredConfigProvider.missingRequired}). Unlike `validation.required`, the value may still be reset.
     */
    required?: boolean;
    editor?: string;
    /** The value is picked from a choice provider's list (`string` and `string[]`): the server refuses a value outside it unless `allowCustom`. */
    choices?: QdConfigChoicesDeclaration;
    /** The setting takes a connection by name (`type: 'connection'`). */
    connection?: QdConfigConnectionDeclaration;
    /** An example shown in the empty input. */
    placeholder?: string;
    /** Shown after a number (`ms`, `days`). */
    unit?: string;
    /** A sub-heading inside the section. */
    group?: string;
    /** Shown under a collapsed "Advanced" at the end. */
    advanced?: boolean;
    /**
     * Names where the credentials of a connection or a secret mount are sent (an address, a host, a port, a region, an endpoint). When such a field of a saved
     * record changes, the credentials stored with it are not reused: the request must carry them again.
     */
    endpoint?: boolean;
    /** Shown only while a setting of the same section has a value; a hidden setting is not required and keeps its stored value. */
    visibleWhen?: QdConfigVisibleWhen;
    /** A `json` setting edited as rows. */
    items?: QdConfigItems;
    /** The live value of a read-only setting (read on every `getSections`). */
    value?: () => QdConfigValue;
    /** A further rule on a new value (after the type and `validation`); the message, or undefined. */
    validate?(value: QdConfigValue, context?: QdConfigContext): string | undefined;
    /**
     * Makes the effective value take effect (the stored value, or `default` after a reset):
     * called for every stored value when the store is attached, and after every change.
     */
    apply?(value: QdConfigValue): void;
}

/**
 * A provider that can read one of its sections again from its store when another copy of the server changed it (contract 35.2). `reloadSource` names
 * the plugin that subscribes to `config:changed` for this provider (default: the core does, for every provider that has `reloadSection`).
 */
export interface QdReloadableConfigProvider {
    readonly id: string;
    readonly reloadSource?: string;
    /** Reads the section again and applies what changed; whether anything did. Throws when it cannot, leaving the section as it was. */
    reloadSection(sectionId: string): Promise<boolean>;
    /** The store the sections are kept in and the version of each this copy holds, for the periodic comparison with the store (contract 36). */
    heldVersions?(): { store: IQdConfigStore; sections: Array<{ id: string; version: number }> } | undefined;
}

export function isReloadableConfigProvider(provider: unknown): provider is QdReloadableConfigProvider {
    return typeof (provider as Partial<QdReloadableConfigProvider> | undefined)?.reloadSection === 'function';
}

/** A section of a {@link QdStoredConfigProvider}. */
export interface QdConfigSectionDefinition {
    id: string;
    title?: string;
    description?: string;
    settings: QdConfigSettingDefinition[];
    /** Keys not in `settings` may be added and removed (`null`): a free key/value section. */
    allowCustomKeys?: boolean;
}

export interface QdStoredConfigProviderOptions {
    id: string;
    title: string;
    description?: string;
    order?: number;
    requiredPermission?: string;
    sections: QdConfigSectionDefinition[];
    /**
     * The store this provider's changes are kept in. The host's store for this id
     * (`config.stores`, `builder.setConfigStore(store, id)`) still wins; without either the
     * server's default store is used (in memory unless the host sets one).
     */
    store?: IQdConfigStore;
}

/**
 * A provider of settings described in code, whose changes are kept in an
 * {@link IQdConfigStore}: the server attaches a store when the provider is registered and the
 * stored values are applied then. Which store: the host's store for this provider's id
 * (`config.stores`, `builder.setConfigStore(store, id)`), else the provider's own (`store`
 * option, {@link setStore}), else the server's default store (`builder.setConfigStore(store)`),
 * else in memory. Built-in providers and plugins use it; a host can too:
 *
 * ```ts
 * builder.addConfigProvider(new QdStoredConfigProvider({
 *     id: 'billing', title: 'Billing',
 *     store: new JsonFileConfigStore('config/app.json', { section: 'qd' }),
 *     sections: [{ id: 'invoices', settings: [
 *         { key: 'dueDays', type: 'number', default: 30, validation: { min: 1, max: 90 }, apply: (v) => (billing.dueDays = v as number) },
 *         { key: 'apiKey', type: 'secret' },
 *     ] }],
 * }));
 * ```
 */
export class QdStoredConfigProvider implements IQdConfigProvider, IQdConfigWriter {
    readonly id: string;
    readonly title: string;
    readonly description?: string;
    readonly order?: number;
    readonly requiredPermission?: string;
    /** Changes are saved to the config store. */
    readonly storage: QdConfigProviderStorage = { ...QD_CONFIG_STORE_STORAGE };
    private readonly sections: QdConfigSectionDefinition[];
    private _ownStore?: IQdConfigStore;
    /** Reloads and saves of one section run one at a time. */
    private readonly queue = new QdSectionQueue();
    private _attached?: IQdConfigStore;
    private _fallback?: IQdConfigStore;
    private readonly cache = new Map<string, QdConfigStoredSection>();
    private loading?: Promise<void>;
    private secretResolver?: QdConfigSecretResolver;

    constructor(options: QdStoredConfigProviderOptions) {
        this.id = options.id;
        this.title = options.title;
        this.description = options.description;
        this.order = options.order;
        this.requiredPermission = options.requiredPermission;
        const ids = new Set<string>();
        for (const section of options.sections) {
            if (!QD_CONFIG_KEY.test(section.id) || ids.has(section.id)) throw new Error(`invalid or duplicate config section: ${section.id}`);
            ids.add(section.id);
            const keys = new Set<string>();
            for (const setting of section.settings) {
                if (!QD_CONFIG_KEY.test(setting.key) || keys.has(setting.key)) {
                    throw new Error(`invalid or duplicate config key: ${section.id}.${setting.key}`);
                }
                keys.add(setting.key);
            }
        }
        this.sections = [...options.sections];
        this._ownStore = options.store;
    }

    /** The provider's own store (the `store` option or {@link setStore}); the host's store for this id still wins. */
    get ownStore(): IQdConfigStore | undefined {
        return this._ownStore;
    }

    /** The store its changes are kept in: the one the server attached, else its own; undefined before either. */
    get store(): IQdConfigStore | undefined {
        return this._attached ?? this._ownStore;
    }

    /** Sets the provider's own store (as the `store` option); before the provider is registered. */
    setStore(store: IQdConfigStore | undefined): this {
        if (this._attached) throw new Error(`the config store of ${this.id} must be set before the provider is registered`);
        this._ownStore = store;
        return this;
    }

    /**
     * Uses `store` and applies the values stored there. Called by the server when the provider is
     * registered, with the store it resolved; without it the provider uses its own store, else memory.
     */
    attachStore(store: IQdConfigStore): Promise<void> {
        this._attached = store;
        this.cache.clear();
        this.loading = (async () => {
            for (const section of this.sections) {
                const stored = await store.read(this.id, section.id);
                this.cache.set(section.id, stored);
                for (const setting of section.settings) {
                    if (setting.mutable !== false && Object.prototype.hasOwnProperty.call(stored.values, setting.key)) {
                        setting.apply?.(setting.type === 'secret' ? this.readSecret(stored.values[setting.key], section.id, setting.key) : cloneQdConfigValue(stored.values[setting.key]));
                    }
                }
            }
        })();
        return this.loading;
    }

    /**
     * Keeps this provider's `secret` settings in the secrets vault: the store holds `secret://<name>` for each, a literal written is moved into
     * the vault and a reference is resolved on every read. The server sets it once the vault exists (providers registered earlier get it then);
     * the references already stored are applied again. Without one a secret setting is kept as the literal it was written with.
     */
    setSecretResolver(resolver: QdConfigSecretResolver | undefined): this {
        this.secretResolver = resolver;
        if (resolver && this.loading) {
            void this.loading.then(() => {
                for (const section of this.sections) {
                    const values = this.cache.get(section.id)?.values;
                    for (const setting of section.settings) {
                        if (setting.type !== 'secret' || setting.mutable === false || !values || !isSecretReference(values[setting.key])) continue;
                        try {
                            setting.apply?.(this.readSecret(values[setting.key], section.id, setting.key));
                        } catch {
                            // a setting that cannot take the resolved value keeps what it had
                        }
                    }
                }
            }, () => undefined);
        }
        return this;
    }

    /** What a stored value of a secret setting stands for: a reference gives the secret's value, or `null` when it is missing or unreadable (or no vault yet). */
    private readSecret(stored: QdConfigValue | undefined, section: string, key: string, probe = false): QdConfigValue {
        if (typeof stored !== 'string' || !isSecretReference(stored)) return cloneQdConfigValue(stored ?? null);
        return this.secretResolver?.resolve(stored, { provider: this.id, section, key, ...(probe ? { probe: true } : {}) }) ?? null;
    }

    /** The secret settings that hold a string in the store (a reference or a literal), for the vault's usage list and its plain-text scan. */
    storedSecrets(): Array<{ section: string; key: string; stored: string }> {
        const found: Array<{ section: string; key: string; stored: string }> = [];
        for (const section of this.sections) {
            const values = this.cache.get(section.id)?.values;
            if (!values) continue;
            for (const setting of section.settings) {
                const stored = values[setting.key];
                if (setting.type === 'secret' && setting.mutable !== false && typeof stored === 'string' && stored !== '') found.push({ section: section.id, key: setting.key, stored });
            }
        }
        return found;
    }

    /** The `connection` settings and the connection each names now (`''`: the default of its kind), for usage scans and `forSetting`. */
    connectionSettings(): Array<{ section: string; key: string; value: string; connection: QdConfigConnectionDeclaration; requiresRestart: boolean }> {
        const found: Array<{ section: string; key: string; value: string; connection: QdConfigConnectionDeclaration; requiresRestart: boolean }> = [];
        for (const section of this.sections) {
            for (const setting of section.settings) {
                if (setting.type !== 'connection') continue;
                const value = this.value(section.id, setting.key);
                found.push({ section: section.id, key: setting.key, value: typeof value === 'string' ? value : '', connection: setting.connection ?? {}, requiresRestart: setting.requiresRestart === true });
            }
        }
        return found;
    }

    private legacy = new Map<string, QdConfigValue>();

    /**
     * What a setting this version no longer has held under its old key and the upgrade step could not convert yet (a failed step leaves it
     * stored): a plugin falls back to it for the run. Undefined once converted or when there was none.
     */
    legacyValue(key: string): QdConfigValue | undefined {
        return this.legacy.has(key) ? cloneQdConfigValue(this.legacy.get(key) as QdConfigValue) : undefined;
    }

    /** Set by the server's upgrade step: the old values still stored (`{}` once converted). */
    setLegacyValues(values: Record<string, QdConfigValue>): this {
        this.legacy = new Map(Object.entries(values));
        return this;
    }

    /** The default of a setting for this run only (nothing is stored): the old code options a plugin turned into a code connection. */
    setRuntimeDefault(sectionId: string, key: string, value: QdConfigValue): this {
        const si = this.sections.findIndex((s) => s.id === sectionId);
        const section = this.sections[si];
        if (!section || !section.settings.some((s) => s.key === key)) return this;
        // A copy: the definitions may be the plugin's module-level array, shared by every provider built from it
        this.sections[si] = { ...section, settings: section.settings.map((s) => (s.key === key ? { ...s, default: value, source: 'code' as const } : s)) };
        return this;
    }

    /** Resolves once the stored values are loaded and applied. */
    ready(): Promise<void> {
        return this.loading ?? Promise.resolve();
    }

    private ensureStore(): IQdConfigStore {
        return this._attached ?? this._ownStore ?? (this._fallback ??= new InMemoryConfigStore());
    }

    private async stored(sectionId: string): Promise<QdConfigStoredSection> {
        await this.loading;
        const cached = this.cache.get(sectionId);
        if (cached) return cached;
        const stored = await this.ensureStore().read(this.id, sectionId);
        this.cache.set(sectionId, stored);
        return stored;
    }

    private section(sectionId: string): QdConfigSectionDefinition | undefined {
        return this.sections.find((s) => s.id === sectionId);
    }

    /**
     * A setting's effective value: the stored one, else its default (or the live value of a
     * read-only setting). Secrets included: for the host's own code, never for clients.
     */
    value(sectionId: string, key: string): QdConfigValue | undefined {
        const section = this.section(sectionId);
        const setting = section?.settings.find((s) => s.key === key);
        const stored = this.cache.get(sectionId)?.values;
        if (setting) {
            if (setting.mutable === false) return setting.value ? setting.value() : (setting.default ?? null);
            if (stored && Object.prototype.hasOwnProperty.call(stored, key)) return setting.type === 'secret' ? this.readSecret(stored[key], sectionId, key) : cloneQdConfigValue(stored[key]);
            return cloneQdConfigValue(setting.default ?? null);
        }
        if (section?.allowCustomKeys && stored && Object.prototype.hasOwnProperty.call(stored, key)) return cloneQdConfigValue(stored[key]);
        return undefined;
    }

    /**
     * Who decided a setting's effective value: `setting` (stored), `code` (its default comes from the host's code or
     * environment), else `default`; undefined for an unknown key.
     */
    origin(sectionId: string, key: string): QdConfigOrigin | undefined {
        const section = this.section(sectionId);
        const setting = section?.settings.find((s) => s.key === key);
        const stored = this.cache.get(sectionId)?.values;
        const isStored = !!stored && Object.prototype.hasOwnProperty.call(stored, key);
        if (!setting) return section?.allowCustomKeys && isStored ? 'setting' : undefined;
        if (setting.mutable !== false && isStored) return 'setting';
        return setting.source === 'code' || setting.source === 'environment' ? 'code' : 'default';
    }

    /** The store of the sections and the version of each this copy holds (a section not loaded yet holds 0). */
    heldVersions(): { store: IQdConfigStore; sections: Array<{ id: string; version: number }> } {
        return { store: this.ensureStore(), sections: this.sections.map((s) => ({ id: s.id, version: this.cache.get(s.id)?.version ?? 0 })) };
    }

    /**
     * Reads a section again from the store and runs the `apply` of every setting whose effective value changed (another copy of the server saved it,
     * contract 35.2). Answers whether anything changed. A store that cannot be read, or an `apply` that throws, leaves the section as it was (the
     * values already applied are applied back) and throws.
     */
    reloadSection(sectionId: string): Promise<boolean> {
        const section = this.section(sectionId);
        if (!section) return Promise.resolve(false);
        return this.queue.run(sectionId, () => this.reloadNow(sectionId, section));
    }

    private async reloadNow(sectionId: string, section: QdConfigSectionDefinition): Promise<boolean> {
        await this.loading;
        const fresh = await this.ensureStore().read(this.id, sectionId);
        const old = this.cache.get(sectionId);
        // A snapshot with another version than the one this copy holds is applied, not only a greater one: a store that lost a section counts again from 1 (contract 38)
        if (old && fresh.version === old.version) return false;
        const effective = (values: Record<string, QdConfigValue> | undefined, setting: QdConfigSettingDefinition): QdConfigValue =>
            values && Object.prototype.hasOwnProperty.call(values, setting.key)
                ? setting.type === 'secret'
                    ? this.readSecret(values[setting.key], section.id, setting.key)
                    : cloneQdConfigValue(values[setting.key])
                : cloneQdConfigValue(setting.default ?? null);
        const changed = section.settings.filter((s) => s.mutable !== false && JSON.stringify(effective(old?.values, s)) !== JSON.stringify(effective(fresh.values, s)));
        const custom = section.allowCustomKeys === true && JSON.stringify(old?.values ?? {}) !== JSON.stringify(fresh.values);
        const done: QdConfigSettingDefinition[] = [];
        try {
            for (const setting of changed) {
                setting.apply?.(effective(fresh.values, setting));
                done.push(setting);
            }
        } catch (err) {
            for (const setting of done) {
                try {
                    setting.apply?.(effective(old?.values, setting));
                } catch {
                    // the old value could not be applied back either: nothing more to do
                }
            }
            throw err;
        }
        this.cache.set(sectionId, fresh);
        return changed.length > 0 || custom;
    }

    /**
     * The settings marked `required` (or `validation.required`) whose effective value is empty (`null`, `''` or `[]`), as
     * `<section>.<key>`: what a plugin needs before it can run (its state `needs-configuration`).
     */
    missingRequired(): string[] {
        const missing: string[] = [];
        for (const section of this.sections) {
            for (const setting of section.settings) {
                if (setting.required !== true && setting.validation?.required !== true) continue;
                if (!this.isVisible(section, setting)) continue;
                const value = this.value(section.id, setting.key);
                const empty = value === null || value === undefined || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0);
                if (empty) missing.push(`${section.id}.${setting.key}`);
            }
        }
        return missing;
    }

    /** False while the setting's `visibleWhen` condition on another setting of its section does not hold. */
    private isVisible(section: QdConfigSectionDefinition, setting: QdConfigSettingDefinition): boolean {
        const when = setting.visibleWhen;
        if (!when) return true;
        return qdConfigConditionHolds(when, (key) => this.value(section.id, key));
    }

    async getSections(_context?: QdConfigContext): Promise<QdConfigSection[]> {
        const result: QdConfigSection[] = [];
        for (const section of this.sections) {
            const stored = await this.stored(section.id);
            const source = this.ensureStore().source;
            const entries: QdConfigEntry[] = section.settings.map((setting) => {
                const mutable = setting.mutable !== false;
                const overridden = mutable && Object.prototype.hasOwnProperty.call(stored.values, setting.key);
                const value = !mutable && setting.value ? setting.value() : overridden ? stored.values[setting.key] : (setting.default ?? null);
                const sensitive = setting.sensitive === true || setting.type === 'secret';
                // A secret setting kept in the vault: set when its reference resolves; a shared secret's name is shown, a managed one's is not
                const reference = setting.type === 'secret' && typeof value === 'string' && isSecretReference(value) ? secretReferenceName(value) : undefined;
                const isSet = reference !== undefined ? this.readSecret(value as string, section.id, setting.key, true) !== null : value !== null && value !== undefined && value !== '';
                return {
                    key: setting.key,
                    ...(setting.label !== undefined ? { label: setting.label } : {}),
                    ...(setting.description !== undefined ? { description: setting.description } : {}),
                    type: setting.type,
                    ...(sensitive
                        ? { value: null, default: null, isSet }
                        : { value: cloneQdConfigValue(value), default: cloneQdConfigValue(setting.default ?? null) }),
                    source: overridden ? source : (setting.source ?? 'default'),
                    origin: overridden ? ('setting' as const) : setting.source === 'code' || setting.source === 'environment' ? ('code' as const) : ('default' as const),
                    mutable,
                    requiresRestart: setting.requiresRestart === true,
                    sensitive,
                    ...(setting.validation ? { validation: { ...setting.validation } } : {}),
                    ...(setting.required ? { required: true } : {}),
                    ...(setting.editor ? { editor: setting.editor } : {}),
                    ...(reference !== undefined && !reference.startsWith('config:') ? { secretRef: reference } : {}),
                    ...(setting.choices ? { choices: { ...setting.choices, ...(setting.choices.params ? { params: { ...setting.choices.params } } : {}) } } : {}),
                    ...(setting.connection ? { connection: { ...setting.connection, ...(setting.connection.types ? { types: [...setting.connection.types] } : {}) } } : {}),
                    ...(setting.placeholder !== undefined ? { placeholder: setting.placeholder } : {}),
                    ...(setting.unit !== undefined ? { unit: setting.unit } : {}),
                    ...(setting.group !== undefined ? { group: setting.group } : {}),
                    ...(setting.advanced ? { advanced: true } : {}),
                    ...(setting.visibleWhen ? { visibleWhen: cloneQdConfigValue(setting.visibleWhen as never) } : {}),
                    ...(setting.items ? { items: itemsOf(setting.items) } : {}),
                };
            });
            if (section.allowCustomKeys) {
                const known = new Set(section.settings.map((s) => s.key));
                for (const [key, value] of Object.entries(stored.values)) {
                    if (known.has(key)) continue;
                    entries.push({
                        key,
                        type: inferQdConfigEntryType(value),
                        value: cloneQdConfigValue(value),
                        default: null,
                        source,
                        origin: 'setting',
                        mutable: true,
                    });
                }
            }
            const writable = section.allowCustomKeys === true || section.settings.some((s) => s.mutable !== false);
            result.push({
                id: section.id,
                ...(section.title !== undefined ? { title: section.title } : {}),
                ...(section.description !== undefined ? { description: section.description } : {}),
                entries,
                ...(writable ? { version: String(stored.version) } : {}),
                ...(section.allowCustomKeys ? { allowCustomKeys: true } : {}),
            });
        }
        return result;
    }

    validate(sectionId: string, changes: Record<string, QdConfigValue>, context?: QdConfigContext): QdConfigErrors {
        const errors: QdConfigErrors = {};
        const section = this.section(sectionId);
        if (!section) return errors;
        for (const [key, value] of Object.entries(changes)) {
            const setting = section.settings.find((s) => s.key === key);
            if (!setting) {
                if (!section.allowCustomKeys) errors[key] = 'unknown setting';
                else if (!QD_CONFIG_KEY.test(key)) errors[key] = 'invalid key: use letters, digits, _, - and .';
                continue;
            }
            if (setting.mutable === false) {
                errors[key] = 'read-only';
                continue;
            }
            if (isQdConfigSecretRef(value)) {
                if (setting.type !== 'secret') errors[key] = 'must not be a secret reference';
                else if (!this.secretResolver) errors[key] = 'the secrets vault is not available';
                else {
                    const problem = this.secretResolver.check(value.secretRef, context);
                    if (problem) errors[key] = problem;
                }
                continue;
            }
            if (value !== null && setting.validate) {
                const error = setting.validate(value, context);
                if (error) errors[key] = error;
            }
        }
        return errors;
    }

    update(sectionId: string, changes: Record<string, QdConfigValue>, expectedVersion: string | undefined): Promise<QdConfigUpdateResult> {
        const section = this.section(sectionId);
        if (!section) return Promise.reject(new Error(`unknown config section: ${this.id}.${sectionId}`));
        return this.queue.run(sectionId, () => this.updateNow(sectionId, section, changes, expectedVersion));
    }

    private async updateNow(
        sectionId: string,
        section: QdConfigSectionDefinition,
        changes: Record<string, QdConfigValue>,
        expectedVersion: string | undefined,
    ): Promise<QdConfigUpdateResult> {
        await this.loading;
        let expected: number | undefined;
        if (expectedVersion !== undefined) {
            expected = /^\d+$/.test(expectedVersion) ? Number(expectedVersion) : -1;
            if (expected < 0) throw new QdConfigConflictError(String((await this.stored(sectionId)).version));
        }
        // A secret goes to the vault first and the store keeps its reference; a stale version is found before the vault is touched
        const secretKeys = this.secretResolver ? Object.keys(changes).filter((k) => section.settings.find((s) => s.key === k)?.type === 'secret') : [];
        let toStore = changes;
        if (secretKeys.length > 0) {
            if (expected !== undefined) {
                const fresh = await this.ensureStore().read(this.id, sectionId);
                if (fresh.version !== expected) throw new QdConfigConflictError(String(fresh.version));
            }
            toStore = { ...changes };
            for (const key of secretKeys) {
                const value = changes[key];
                if (value !== null && typeof value !== 'string' && !isQdConfigSecretRef(value)) continue;
                try {
                    toStore[key] = await this.secretResolver!.store(this.id, sectionId, key, value as string | QdConfigSecretRefValue | null);
                } catch (err) {
                    if ((err as { code?: string })?.code === 'invalid') throw new QdConfigValidationError({ [key]: (err as Error).message });
                    throw err;
                }
            }
        }
        const stored = await this.ensureStore().write(this.id, sectionId, toStore, expected);
        this.cache.set(sectionId, stored);
        const applied = Object.keys(changes);
        let requiresRestart = false;
        for (const key of applied) {
            const setting = section.settings.find((s) => s.key === key);
            if (!setting) continue;
            if (setting.requiresRestart) requiresRestart = true;
            setting.apply?.(this.value(sectionId, key) ?? null);
        }
        return { applied, requiresRestart, version: String(stored.version) };
    }
}

/** The data of a setting definition (its functions left out), as the API and the manifest carry it. */
export function qdConfigSettingData(setting: QdConfigSettingDefinition): Omit<QdConfigSettingDefinition, 'value' | 'validate' | 'apply'> {
    const { value: _value, validate: _validate, apply: _apply, ...data } = setting;
    return JSON.parse(JSON.stringify(data));
}

function itemsOf(items: QdConfigItems): QdConfigItems {
    return { fields: items.fields.map((f) => qdConfigSettingData(f) as QdConfigSettingDefinition), ...(items.keyField ? { keyField: items.keyField } : {}) };
}

/**
 * The `custom` provider: one free key/value section (`custom`) for the host's own settings
 * (today's admin `custom` section), in its own `store` or the server's default one. Values are
 * strings, numbers, booleans, string lists or JSON.
 */
export function createCustomConfigProvider(
    options: { id?: string; title?: string; description?: string; order?: number; store?: IQdConfigStore } = {},
): QdStoredConfigProvider {
    return new QdStoredConfigProvider({
        id: options.id ?? 'custom',
        title: options.title ?? 'Custom',
        description: options.description ?? 'Free settings of the host application, kept in the config store',
        order: options.order ?? 1000,
        ...(options.store ? { store: options.store } : {}),
        sections: [{ id: 'custom', title: 'Custom settings', settings: [], allowCustomKeys: true }],
    });
}
