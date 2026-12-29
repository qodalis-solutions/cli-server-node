import type { CliConfigContext, CliConfigValue } from './config-types';
import type { CliConfigSettingDefinition } from './stored-config-provider';

/** One option a choice provider offers for a setting (the Console shows `label`, `description` and `badge`, stores `value`). */
export interface CliConfigChoice {
    value: string;
    label?: string;
    description?: string;
    group?: string;
    badge?: string;
    disabled?: boolean;
}

/** A setting whose value is picked from a provider's list: `string` (one) or `string[]` (several). */
export interface CliConfigChoicesDeclaration {
    /** The id the provider was registered with (`builder.addChoiceProvider(id, ...)`): `connections`, `permissions`, `docker.hosts`. */
    provider: string;
    /** Passed to the provider as `params` (as text). */
    params?: Record<string, string | number | boolean>;
    /** The list is a suggestion: a value that is not in it is accepted (patterns and names that do not exist yet). */
    allowCustom?: boolean;
    /**
     * For a flow step input, a job input or a parameter: takes a provider parameter from another input of the same form
     * (`{ project: 'project' }`: the provider's `project` is what the input `project` holds). The client resolves it; the server only carries it.
     */
    paramsFrom?: Record<string, string>;
}

/** How a provider is registered. */
export interface CliChoiceProviderOptions {
    /** The caller must hold any one of these permissions; without it the answer is an empty list (not an error), so a form degrades to free text. */
    permission?: string | string[];
    /**
     * Whether the provider offers exactly this value (for the caller of the request): how a setting's value is validated. Optional: without it the
     * registry scans the provider's whole answer, but a provider that filters by `q` and cuts its answer should have it.
     */
    has?: (value: string, request: CliConfigChoiceRequest) => boolean | Promise<boolean>;
    /** Replaces a provider of the same id (a plugin that starts again). */
    replace?: boolean;
}

/** A provider a plugin brings: registered when the plugin is mounted. */
export interface CliChoiceRegistration extends CliChoiceProviderOptions {
    id: string;
    provider: CliConfigChoiceProvider;
}

/** What a choice provider is asked. */
export interface CliConfigChoiceRequest {
    /** The text the person typed; the registry filters the answer by it on `value` and `label`. */
    q?: string;
    params: Record<string, string>;
    /** Who asks: a list never shows what the caller may not see or grant. */
    caller?: CliConfigContext;
}

/** A choice provider: the options, for the caller. */
export type CliConfigChoiceProvider = (request: CliConfigChoiceRequest) => Promise<CliConfigChoice[]> | CliConfigChoice[];

/** The id of a choice provider: lower-case letters, digits, `_`, `-` and `.` (`docker.hosts`). */
export const CLI_CONFIG_CHOICE_PROVIDER_ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

/** A setting that is shown only while another setting of the same section has a value (a hidden setting is not required and keeps its stored value). */
export interface CliConfigVisibleWhen {
    /** A setting of the same section. */
    key: string;
    equals?: CliConfigValue;
    in?: CliConfigValue[];
    notEmpty?: boolean;
    /** The text starts with one of these (`tcp://`, `https://`). A Console that does not know it shows the setting whenever the other conditions hold. */
    startsWith?: string[];
    /** Holds when any one of these holds (each on its own setting): for a setting several others switch on. A Console that does not know it shows the setting. */
    anyOf?: CliConfigVisibleWhen[];
}

/** Whether a `visibleWhen` condition holds, given the value of a setting of the section. */
export function cliConfigConditionHolds(when: CliConfigVisibleWhen, valueOf: (key: string) => CliConfigValue | undefined): boolean {
    const value = valueOf(when.key) ?? null;
    if (when.equals !== undefined && JSON.stringify(value) !== JSON.stringify(when.equals)) return false;
    if (when.in !== undefined && !when.in.some((v) => JSON.stringify(v) === JSON.stringify(value))) return false;
    if (when.notEmpty === true && (value === null || value === '' || (Array.isArray(value) && value.length === 0))) return false;
    if (when.startsWith !== undefined && !(typeof value === 'string' && when.startsWith.some((prefix) => value.startsWith(prefix)))) return false;
    if (when.anyOf !== undefined && !when.anyOf.some((c) => cliConfigConditionHolds(c, valueOf))) return false;
    return true;
}

/** A `json` setting edited as rows: one input per field; the stored value stays the same JSON (an array, or with `keyField` an object keyed by that field). */
export interface CliConfigItems {
    fields: CliConfigSettingDefinition[];
    keyField?: string;
}

/** How an old plugin version's settings become a connection (the per-plugin upgrade step; the old keys are no longer settings, their stored values are read raw). */
export interface CliConnectionLegacy {
    /** The old key that held the URL, connection string or file. */
    from?: string;
    /** A fixed connection type. */
    type?: string;
    /** The old key that held the dialect (the connection type). */
    typeFrom?: string;
    /** The type when the old key holds nothing (the old setting's default). */
    typeDefault?: string;
    /** The old key that held the connection's name; the plugin id when it is absent or not a valid name. */
    nameFrom?: string;
    /** The name when the old key holds nothing (the old setting's default). */
    nameDefault?: string;
    /** Old key to connection field (a MongoDB database, an Elasticsearch node). */
    extra?: Record<string, string>;
    /** Connection fields the old plugin filled in itself when its settings held nothing for them (SQLite's `data.db`): used when the plugin had other settings stored. */
    fieldDefaults?: Record<string, string>;
    /**
     * What an empty old value meant, written as the explicit value of the setting when the upgrade runs for a plugin that existed before:
     * `none` (the default: memory, the plugin's own file, or "needs configuration") or a fixed connection name (`main`), written even when no such
     * connection exists yet. The setting is never left empty for a plugin that existed.
     */
    emptyMeans?: 'none' | string;
}

/** A data explorer provider's old settings that become a stored source (needs the data explorer's source service). */
export interface CliLegacySourceDeclaration {
    nameFrom: string;
    /** The source's name when the old key holds nothing (the old setting's default: `postgres`). */
    nameDefault?: string;
    descriptionFrom?: string;
    /** Old key to source field. */
    options: Record<string, string>;
    /**
     * How the old settings become the connection the source reads, for a plugin that has no `connection` setting of its own (a provider plugin: its source
     * names the connection). The step writes the connection's name under the key `connection` of the plugin's first section.
     */
    connection?: CliConnectionLegacy & { types?: string[] };
}

/** A `connection` setting: which connection it takes (resolution, existence and kind checks come with the connections service). */
export interface CliConfigConnectionDeclaration {
    /** The kind of connection (`sql`, `redis`, ...). */
    kind?: string;
    /** The connection types it accepts. */
    types?: string[];
    /** The Console offers `None`: `none` is a valid value of every connection setting, this says the form shows it. */
    optional?: boolean;
    /** What `none` is called where the choice provider lists it ("None (in memory)"); without it the provider offers "None". */
    noneLabel?: string;
    /** The old settings this one replaces: the upgrade step converts them once. */
    legacy?: CliConnectionLegacy;
}

/** A connection name: letters, digits, `_`, `.` and `-` (never `none` or `default`). */
export const CLI_CONNECTION_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** What the connections service adds to the config API (set by the core once it exists; until then a `connection` setting is checked for syntax only). */
export interface CliConfigConnectionHook {
    /** The reason a name is not accepted by the declaration (it does not exist, wrong kind), or undefined. */
    check(declaration: CliConfigConnectionDeclaration, value: string): string | undefined | Promise<string | undefined>;
    /** What the stored value stands for (`''` is the default of the kind, `none` nothing). */
    resolve(declaration: CliConfigConnectionDeclaration, value: string): { name: string; type: string; isDefault: boolean } | null;
}

/** The hints a form takes besides the setting itself: how it is drawn and where its choices come from (never the key, type, default or meaning). */
export type CliConfigHints = Partial<
    Pick<CliConfigSettingDefinition, 'label' | 'description' | 'placeholder' | 'unit' | 'group' | 'advanced' | 'endpoint' | 'visibleWhen' | 'choices' | 'items' | 'editor' | 'validate'>
>;

/**
 * Adds form hints to the settings of a plugin, in place and by key (so the definitions stay as they were and the hints read as one table). Throws on a
 * key the settings do not have, so a typo or a renamed setting fails at load.
 */
export function addConfigHints(settings: CliConfigSettingDefinition[], hints: Record<string, CliConfigHints>): CliConfigSettingDefinition[] {
    for (const [key, hint] of Object.entries(hints)) {
        const setting = settings.find((s) => s.key === key);
        if (!setting) throw new Error(`no setting ${key} to add hints to`);
        Object.assign(setting, hint);
    }
    return settings;
}
