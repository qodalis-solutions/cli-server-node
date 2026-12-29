import * as path from 'node:path';
import {
    isSecretReference,
    redactSecretValues,
    secretReferenceName,
    type CliConfigSectionDefinition,
    type CliConfigSettingDefinition,
    type CliConfigValue,
    type CliConnectionLegacy,
    type CliConnectionTypeDescriptor,
    type CliLegacySourceDeclaration,
    type CliPluginLogger,
    type CliStoredConfigProvider,
    type ICliConnections,
} from '@qodalis/cli-server-abstractions';
import { connectionNameProblem } from './cli-connections';

/** A source record the data explorer's stored sources take (its service is injected, it comes with the data explorer). */
export interface CliLegacySourceRecord {
    name: string;
    /** The connection the source reads. */
    connection?: string;
    description?: string;
    /** The old settings under the source fields' names. */
    settings: Record<string, CliConfigValue>;
}

/** What the step needs of the data explorer's source service. */
export interface CliLegacySources {
    createStored(record: CliLegacySourceRecord): Promise<void>;
    /** Undoes `createStored` when a later write of the step fails. */
    deleteStored?(name: string): Promise<unknown>;
}

/** What the step needs of the vault (the unscoped service). */
export interface CliUpgradeSecrets {
    resolveSync(valueOrReference: string): string | undefined;
    describeSync(name: string): { managed: boolean } | undefined;
    delete(name: string): Promise<unknown>;
}

export interface CliUpgradeArgs {
    pluginId: string;
    provider: Pick<CliStoredConfigProvider, 'id' | 'store' | 'update' | 'setLegacyValues' | 'setRuntimeDefault'>;
    sections: CliConfigSectionDefinition[];
    legacySource?: CliLegacySourceDeclaration;
    codeOptions: Readonly<Record<string, unknown>>;
    connections: Omit<ICliConnections, 'create'> & {
        upgraded(): string[];
        markUpgraded(id: string): Promise<void>;
        /** Creates without making the connection the default of its kind: `settleUpgrade` decides for every plugin at once. */
        create(input: Parameters<ICliConnections['create']>[0], options?: { promote?: boolean }): ReturnType<ICliConnections['create']>;
    };
    sources?: CliLegacySources;
    secrets?: CliUpgradeSecrets;
    /** The plugin's data folder: a relative SQLite file of the old settings was kept under it. */
    dataDir: string;
    /**
     * Whether the plugin ran before this version (its data folder existed). A plugin that did keeps what it used: an empty connection setting becomes an
     * explicit value. A plugin installed later has nothing to keep: an empty setting means the default of its kind, as designed. Default true.
     */
    existed?: boolean;
    logger: CliPluginLogger;
}

/** The `connection` settings of the sections that declare `legacy`. */
export function legacyConnectionSettings(sections: CliConfigSectionDefinition[]): Array<{ section: string; setting: CliConfigSettingDefinition; legacy: CliConnectionLegacy }> {
    const found: Array<{ section: string; setting: CliConfigSettingDefinition; legacy: CliConnectionLegacy }> = [];
    for (const section of sections) {
        for (const setting of section.settings) {
            if (setting.type === 'connection' && setting.connection?.legacy) found.push({ section: section.id, setting, legacy: setting.connection.legacy });
        }
    }
    return found;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const has = (o: Readonly<Record<string, unknown>>, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);

interface Item {
    section: string;
    key: string;
    legacy: CliConnectionLegacy;
    kind: CliConfigSettingDefinition['connection'];
    mode: 'stored' | 'code' | 'empty' | 'keep';
    oldKeys: string[];
    /** A provider plugin's source names its connection: there is no setting of its own to write an explicit value to. */
    synthetic: boolean;
    /** The setting holds a name already while old keys are still stored: a run that stopped before it removed them. */
    leftover?: string;
}

/** Where a value of an old key is: the store, else the code options (they were the old setting's default). */
class Olds {
    constructor(
        private readonly raw: Record<string, Record<string, CliConfigValue>>,
        private readonly code: Readonly<Record<string, unknown>>,
    ) {}
    stored(section: string, key: string | undefined): string {
        return key ? str(this.raw[section]?.[key]) : '';
    }
    any(section: string, key: string | undefined): string {
        return this.stored(section, key) || (key ? str(this.code[key]) : '');
    }
}

/**
 * The per-plugin upgrade: converts the settings an older version of the plugin kept (a connection string, a dialect, a name) into a
 * connection and a `connection` setting, once. A failure leaves the old settings as they were (the plugin keeps using them for this run, it is
 * not recorded and the next start tries again). Code options under the old keys become a code connection with a deprecation warning and are not
 * recorded. Moves no data: afterwards the plugin resolves the storage it used before.
 */
export async function upgradePluginSettings(args: CliUpgradeArgs): Promise<boolean> {
    const { pluginId, provider, sections, connections, logger } = args;
    const existed = args.existed !== false;
    const decls = legacyConnectionSettings(sections);
    let synthetic = false;
    // A provider plugin has no `connection` setting: its source names the connection, and the step writes the name under the key `connection`
    const own = args.legacySource?.connection;
    if (own && decls.length === 0 && sections[0]) {
        decls.push({ section: sections[0].id, setting: { key: 'connection', type: 'connection', connection: { ...(own.types ? { types: own.types } : {}), legacy: own } }, legacy: own });
        synthetic = true;
    }
    if (decls.length === 0 && !args.legacySource) return true;
    if (connections.upgraded().includes(pluginId)) {
        provider.setLegacyValues({});
        return true;
    }
    // A provider plugin converts its source into the data explorer's service: until that exists the step waits for a later start
    if (args.legacySource && !args.sources) return true;
    const store = provider.store;
    if (!store) return true;

    const undo: Array<() => Promise<unknown>> = [];
    try {
        const raw: Record<string, Record<string, CliConfigValue>> = {};
        for (const section of sections) raw[section.id] = (await store.read(provider.id, section.id)).values;
        const olds = new Olds(raw, args.codeOptions);
        // A data folder says the plugin ran before; so does a value stored under one of its old keys (a folder that was removed, a copy of the settings)
        const oldKeysOfAll = new Set<string>(
            decls.flatMap(({ legacy }) => [legacy.from, legacy.typeFrom, legacy.nameFrom, ...Object.keys(legacy.extra ?? {})]).filter((k): k is string => !!k),
        );
        if (args.legacySource) for (const key of [args.legacySource.nameFrom, args.legacySource.descriptionFrom, ...Object.keys(args.legacySource.options)]) if (key) oldKeysOfAll.add(key);
        const ran = existed || Object.values(raw).some((values) => Object.entries(values).some(([key, value]) => oldKeysOfAll.has(key) && value !== '' && value !== null && value !== undefined));

        const items: Item[] = decls.map(({ section, setting, legacy }) => {
            const oldKeys = [legacy.from, legacy.typeFrom, legacy.nameFrom, ...Object.keys(legacy.extra ?? {})].filter((k): k is string => !!k);
            const current = raw[section]?.[setting.key];
            const extras = Object.keys(legacy.extra ?? {});
            const anyOf = (get: (key: string | undefined) => string): boolean => !!get(legacy.from) || (!legacy.from && extras.some((k) => !!get(k)));
            let mode: Item['mode'];
            if (typeof current === 'string' && current !== '') mode = 'keep';
            else if (anyOf((k) => olds.stored(section, k))) mode = 'stored';
            else if (anyOf((k) => str(k ? args.codeOptions[k] : ''))) mode = 'code';
            // The setting's own code option (`database: 'app'`) is its value: it keeps winning over any default, nothing is written over it
            else if (!synthetic && str(args.codeOptions[setting.key]) !== '') mode = 'keep';
            // The old plugin filled the value in itself (a SQLite file in its data folder): an existing plugin used it, with or without other settings
            else if (legacy.fieldDefaults && ran) mode = 'stored';
            else mode = 'empty';
            const leftover = mode === 'keep' && typeof current === 'string' && current !== '' && oldKeys.some((k) => has(raw[section] ?? {}, k)) ? current : undefined;
            return { section, key: setting.key, legacy, kind: setting.connection, mode, oldKeys, synthetic, ...(leftover ? { leftover } : {}) };
        });
        // What is still stored under the old keys, for the plugin's own fallback when the step fails
        const legacyValues: Record<string, CliConfigValue> = {};
        for (const item of items) {
            for (const key of item.oldKeys) {
                const value = raw[item.section]?.[key];
                if (value !== undefined && value !== '') legacyValues[key] = typeof value === 'string' && isSecretReference(value) ? (args.secrets?.resolveSync(value) ?? null) : value;
            }
        }
        if (args.legacySource) {
            for (const key of [args.legacySource.nameFrom, args.legacySource.descriptionFrom, ...Object.keys(args.legacySource.options)]) {
                for (const section of sections) {
                    const value = key ? raw[section.id]?.[key] : undefined;
                    if (key && value !== undefined && value !== '') legacyValues[key] = value;
                }
            }
        }
        provider.setLegacyValues(legacyValues);

        const created = new Map<string, string>();
        const dropSecrets: string[] = [];
        let usedCode = false;

        for (const item of items) {
            if (item.mode === 'keep') continue;
            if (item.mode === 'empty') {
                // A plugin installed later has nothing to keep: empty means the default of its kind. A provider plugin has no setting of its own
                if (!ran || item.synthetic) continue;
                // What the empty value meant before there were connections, as an explicit value: a name (`main`), else none (memory, the plugin's own
                // file, or "needs configuration"); never left empty, so a default connection created later cannot take the plugin
                const means = item.legacy.emptyMeans;
                const value = means && means !== 'none' && means !== 'default' ? means : 'none';
                await provider.update(item.section, { [item.key]: value }, undefined);
                undo.push(() => provider.update(item.section, { [item.key]: null as unknown as CliConfigValue }, undefined));
                logger.info(`connections: ${pluginId}: ${item.key} was empty, now ${value}`);
                continue;
            }
            const fromCode = item.mode === 'code';
            const get = (key: string | undefined): string => (fromCode ? str(key ? args.codeOptions[key] : '') : olds.stored(item.section, key));
            const typeId = item.legacy.type || get(item.legacy.typeFrom) || str(item.legacy.typeFrom && args.codeOptions[item.legacy.typeFrom]) || item.legacy.typeDefault || '';
            const descriptor = connections.types().find((t) => t.id === typeId);
            if (!descriptor) throw new Error(`${item.key}: unknown connection type "${typeId}"`);

            const settings: Record<string, CliConfigValue | { secretRef: string }> = {};
            const field = valueField(descriptor);
            const primary = get(item.legacy.from);
            let literal: string | undefined;
            if (primary) {
                const resolved = resolveOld(primary, args.secrets, item.key);
                if (resolved.drop) dropSecrets.push(resolved.drop);
                literal = resolved.value;
                settings[field] = field === 'file' && literal !== undefined ? absoluteFile(literal, args.dataDir) : (resolved.ref ? { secretRef: resolved.ref } : (literal as string));
            }
            for (const [oldKey, target] of Object.entries(item.legacy.extra ?? {})) {
                const v = get(oldKey);
                if (v) settings[target] = target === 'file' ? absoluteFile(v, args.dataDir) : v;
            }
            if (!fromCode) {
                for (const [target, value] of Object.entries(item.legacy.fieldDefaults ?? {})) {
                    if (settings[target] === undefined && descriptor.fields.some((f) => f.key === target)) settings[target] = target === 'file' ? absoluteFile(value, args.dataDir) : value;
                }
            }

            const nameValue = get(item.legacy.nameFrom) || str(item.legacy.nameFrom && args.codeOptions[item.legacy.nameFrom]) || item.legacy.nameDefault || '';
            if (fromCode) {
                usedCode = true;
                const name = freeName(connections, nameValue, pluginId);
                connections.registerExternal({
                    name,
                    type: descriptor.id,
                    kind: descriptor.kind,
                    origin: 'code',
                    settings: settings as Record<string, CliConfigValue | { secretRef: string }>,
                    description: `From the ${pluginId} plugin's code options`,
                });
                provider.setRuntimeDefault(item.section, item.key, name);
                logger.warn(`the option ${item.legacy.from ?? Object.keys(item.legacy.extra ?? {})[0]} of ${pluginId} is deprecated: declare a connection instead (builder.addConnection), it is used as the connection ${name} for now`);
                continue;
            }

            const name = reuse(connections, descriptor, settings, literal) ?? (await createConnection(connections, descriptor, settings, nameValue, pluginId, undo));
            created.set(item.key, name);
            await provider.update(item.section, { [item.key]: name }, undefined);
            undo.push(() => provider.update(item.section, { [item.key]: null as unknown as CliConfigValue }, undefined));
            logger.info(`connections: ${pluginId}: ${item.key} now uses the ${descriptor.id} connection ${name}`);
        }

        // The stored source of a data explorer provider
        if (args.legacySource && args.sources) {
            const decl = args.legacySource;
            const sectionOf = sections.find((s) => raw[s.id] && (has(raw[s.id], decl.nameFrom) || Object.keys(decl.options).some((k) => has(raw[s.id], k)))) ?? sections[0];
            const val = (key: string | undefined): CliConfigValue | undefined => (key && sectionOf ? raw[sectionOf.id]?.[key] : undefined);
            const sourceValues: Record<string, CliConfigValue> = {};
            for (const [oldKey, field] of Object.entries(decl.options)) {
                const v = val(oldKey);
                if (v !== undefined && v !== '') sourceValues[field] = v;
            }
            const wanted = str(val(decl.nameFrom));
            if (created.size > 0 || Object.keys(sourceValues).length > 0 || wanted) {
                const connection = [...created.values()][0];
                // The source keeps the name it had (saved queries and permissions refer to it), whatever its connection is called
                const name = wanted || decl.nameDefault || pluginId;
                const description = str(val(decl.descriptionFrom));
                await args.sources.createStored({ name, ...(connection ? { connection } : {}), ...(description ? { description } : {}), settings: sourceValues });
                const sources = args.sources;
                undo.push(async () => sources.deleteStored?.(name));
                logger.info(`connections: ${pluginId}: source ${name} created`);
            }
        }

        // Last: the old keys go (restored when the next write fails)
        const removable = new Map<string, string[]>();
        for (const item of items) {
            if (item.mode === 'keep' && !item.leftover) continue;
            const defined = new Set(sections.find((s) => s.id === item.section)?.settings.map((s) => s.key));
            const list = removable.get(item.section) ?? [];
            for (const key of item.oldKeys) if (has(raw[item.section], key) && !defined.has(key) && !list.includes(key)) list.push(key);
            removable.set(item.section, list);
        }
        if (args.legacySource) {
            const decl = args.legacySource;
            for (const section of sections) {
                const list = removable.get(section.id) ?? [];
                const defined = new Set(section.settings.map((s) => s.key));
                for (const key of [decl.nameFrom, decl.descriptionFrom, ...Object.keys(decl.options)]) {
                    if (key && has(raw[section.id], key) && !defined.has(key) && !list.includes(key)) list.push(key);
                }
                removable.set(section.id, list);
            }
        }
        for (const [section, keys] of removable) {
            if (keys.length === 0) continue;
            const before: Record<string, CliConfigValue> = {};
            for (const key of keys) before[key] = raw[section][key];
            await provider.update(section, Object.fromEntries(keys.map((k) => [k, null as unknown as CliConfigValue])), undefined);
            undo.push(() => provider.update(section, before, undefined));
        }
        provider.setLegacyValues({});
        if (!usedCode) await connections.markUpgraded(pluginId);

        for (const name of dropSecrets) {
            try {
                await args.secrets?.delete(name);
            } catch (err) {
                logger.warn(`connections: ${pluginId}: the old secret ${name} was not removed: ${redactSecretValues((err as Error)?.message ?? String(err))}`);
            }
        }
        return true;
    } catch (err) {
        for (const step of undo.reverse()) {
            try {
                await step();
            } catch {
                // the old settings are what counts; a record left behind is found by the next start
            }
        }
        logger.warn(`connections: the settings of ${pluginId} were not upgraded, the old ones stay in use: ${redactSecretValues((err as Error)?.message ?? String(err))}`);
        return false;
    }
}

/** The field of a type that takes the old value (a connection string, a file, a node). */
function valueField(descriptor: CliConnectionTypeDescriptor): string {
    if (descriptor.id === 'sqlite') return 'file';
    for (const key of ['connectionString', 'file', 'node']) if (descriptor.fields.some((f) => f.key === key)) return key;
    throw new Error(`the type ${descriptor.id} has no field for the old value`);
}

const absoluteFile = (file: string, dataDir: string): string => (path.isAbsolute(file) || file === ':memory:' ? file : path.join(dataDir, file));

/** What an old stored value stands for: itself, or the value of the secret it referenced (a shared secret stays a reference). */
function resolveOld(value: string, secrets: CliUpgradeSecrets | undefined, key: string): { value?: string; ref?: string; drop?: string } {
    if (!isSecretReference(value)) return { value };
    const name = secretReferenceName(value);
    const info = secrets?.describeSync(name);
    if (!secrets || !info) throw new Error(`${key}: the secret ${name} does not exist`);
    const resolved = secrets.resolveSync(value);
    if (info.managed) {
        if (resolved === undefined) throw new Error(`${key}: the secret ${name} cannot be read with this server's keys`);
        return { value: resolved, drop: name };
    }
    return { ref: name, ...(resolved !== undefined ? { value: resolved } : {}) };
}

/** A stored connection of the type that already holds this value (and the same extra fields): shared instead of a second copy. */
function reuse(
    connections: ICliConnections,
    descriptor: CliConnectionTypeDescriptor,
    settings: Record<string, CliConfigValue | { secretRef: string }>,
    literal: string | undefined,
): string | undefined {
    const field = valueField(descriptor);
    // A URL that holds credentials is stored without them: compare what would be stored
    settings = descriptor.normalize ? descriptor.normalize(settings) : settings;
    const wanted = settings[field];
    if (wanted === undefined) return undefined;
    const wantedValue = typeof wanted === 'object' && wanted !== null && 'secretRef' in wanted ? literal : wanted;
    if (wantedValue === undefined) return undefined;
    for (const rec of connections.list({ type: descriptor.id }).items) {
        if (rec.origin !== 'stored') continue;
        const resolved = connections.resolve(rec.name);
        if (!resolved || resolved.settings[field] !== wantedValue) continue;
        const others = Object.entries(settings).filter(([k]) => k !== field);
        if (others.every(([k, v]) => typeof v !== 'object' || v === null ? resolved.settings[k] === v : true)) return rec.name;
    }
    return undefined;
}

/** The name for a new connection: the old name when it is one, else the plugin id; `-2`, `-3` when it is taken. */
function freeName(connections: ICliConnections, wanted: string, pluginId: string): string {
    let base = wanted && !connectionNameProblem(wanted) ? wanted : pluginId;
    if (connectionNameProblem(base)) base = base.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 60) || 'connection';
    let name = base;
    for (let n = 2; connections.get(name); n++) name = `${base}-${n}`;
    return name;
}

async function createConnection(
    connections: CliUpgradeArgs['connections'],
    descriptor: CliConnectionTypeDescriptor,
    settings: Record<string, CliConfigValue | { secretRef: string }>,
    nameValue: string,
    pluginId: string,
    undo: Array<() => Promise<unknown>>,
): Promise<string> {
    const name = freeName(connections, nameValue, pluginId);
    await connections.create({ name, type: descriptor.id, settings }, { promote: false });
    undo.push(() => connections.delete(name, { force: true }));
    return name;
}
