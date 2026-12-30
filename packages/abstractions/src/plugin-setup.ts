/**
 * The setup wizard of a server plugin installed from the Plugin store (spec `2026-12-30-plugin-setup-wizard-design.md`).
 * The plan is derived from the settings the package declares (`qodalis.config.entries`) plus an optional
 * `qodalis.setup` block; the same pure function runs on the three servers and is checked by shared vectors.
 */

import { hasQdPermission, type QdConfigValue } from './config/config-types';

/** The longest intro (characters). */
export const QD_PLUGIN_SETUP_MAX_INTRO = 500;
/** The most permissions a `qodalis.setup` block may ask for. */
export const QD_PLUGIN_SETUP_MAX_PERMISSIONS = 20;

/** A permission a plugin wants granted, with the groups the wizard preselects. */
export interface QdPluginSetupPermission {
    name: string;
    description?: string;
    /** Groups preselected in the wizard; one that does not exist on the server is dropped. */
    groups: string[];
}

/** The optional `qodalis.setup` block of a server plugin's package.json (unknown fields are ignored). */
export interface QdPluginSetupManifest {
    /** One or two sentences at the top of the first step (plain text, at most 500 characters). */
    intro?: string;
    /** The same per language (`{ ro: '…' }`). */
    intros?: Record<string, string>;
    /** An `https` link shown as "Setup guide". */
    docs?: string;
    /** At most 20; ignored (the step is left out) when the server has no users plugin. */
    permissions?: QdPluginSetupPermission[];
}

/** Where the setup of an installed plugin stands. */
export type QdPluginSetupState = 'pending' | 'skipped' | 'done';

/** The `setup` field of an installed plugin's record. */
export interface QdPluginSetupRecord {
    state: QdPluginSetupState;
    /** ISO 8601 UTC of the last change of the state. */
    at: string;
    /** Who installed, skipped or finished. */
    by: string;
}

/** The steps of a plan, in their fixed order. */
export type QdPluginSetupStepId = 'connections' | 'secrets' | 'settings' | 'permissions';

export interface QdPluginSetupStep {
    id: QdPluginSetupStepId;
    /** The setting keys of the step; for `permissions`, the permission names. */
    keys: string[];
}

export interface QdPluginSetupPlan {
    hasSetup: boolean;
    steps: QdPluginSetupStep[];
}

export interface QdPluginSetupPlanOptions {
    /** The server has a users plugin: without one the `permissions` step is left out. */
    usersPlugin?: boolean;
    /** The caller holds `groups:update`: without it the `permissions` step is left out. Default true. */
    canUpdateGroups?: boolean;
    /** The permissions the caller holds (as granted, wildcards allowed); omitted: every permission may be granted. */
    held?: readonly string[];
}

const PERMISSION_NAME = /^[A-Za-z0-9_.*-]+(:[A-Za-z0-9_.*-]+)+$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The `qodalis.setup` block, or `undefined` when there is none or it is malformed (a malformed block is ignored as a
 * whole; `onIgnored` hears why, so the caller can log it). Never throws.
 */
export function parsePluginSetupManifest(raw: unknown, onIgnored?: (reason: string) => void): QdPluginSetupManifest | undefined {
    if (raw === undefined || raw === null) return undefined;
    const ignore = (reason: string): undefined => {
        onIgnored?.(reason);
        return undefined;
    };
    if (!isObject(raw)) return ignore('qodalis.setup is not an object');
    const out: QdPluginSetupManifest = {};
    if (raw.intro !== undefined) {
        if (typeof raw.intro !== 'string' || raw.intro.length > QD_PLUGIN_SETUP_MAX_INTRO) return ignore('intro is not a text of at most 500 characters');
        if (raw.intro.trim()) out.intro = raw.intro;
    }
    if (raw.intros !== undefined) {
        if (!isObject(raw.intros)) return ignore('intros is not an object');
        const intros: Record<string, string> = {};
        for (const [lang, text] of Object.entries(raw.intros)) {
            if (typeof text !== 'string' || text.length > QD_PLUGIN_SETUP_MAX_INTRO) return ignore(`intros.${lang} is not a text of at most 500 characters`);
            if (text.trim()) intros[lang] = text;
        }
        if (Object.keys(intros).length > 0) out.intros = intros;
    }
    if (raw.docs !== undefined) {
        if (typeof raw.docs !== 'string' || !/^https:\/\/[^\s/]+\S*$/i.test(raw.docs)) return ignore('docs is not an https link');
        out.docs = raw.docs;
    }
    if (raw.permissions !== undefined) {
        if (!Array.isArray(raw.permissions)) return ignore('permissions is not a list');
        if (raw.permissions.length > QD_PLUGIN_SETUP_MAX_PERMISSIONS) return ignore(`permissions has more than ${QD_PLUGIN_SETUP_MAX_PERMISSIONS} entries`);
        const permissions: QdPluginSetupPermission[] = [];
        const seen = new Set<string>();
        for (const p of raw.permissions) {
            if (!isObject(p) || typeof p.name !== 'string' || !PERMISSION_NAME.test(p.name)) return ignore('a permission has no valid name');
            if (p.description !== undefined && (typeof p.description !== 'string' || p.description.length > 200)) return ignore(`the description of ${p.name} is not a text of at most 200 characters`);
            if (p.groups !== undefined && (!Array.isArray(p.groups) || !p.groups.every((g) => typeof g === 'string' && g.trim()))) return ignore(`the groups of ${p.name} are not a list of names`);
            if (seen.has(p.name)) continue;
            seen.add(p.name);
            permissions.push({ name: p.name, ...(typeof p.description === 'string' && p.description.trim() ? { description: p.description } : {}), groups: [...new Set((p.groups as string[] | undefined) ?? [])] });
        }
        if (permissions.length > 0) out.permissions = permissions;
    }
    return out;
}

interface SetupEntry {
    key: string;
    type?: unknown;
    required?: unknown;
    sensitive?: unknown;
    advanced?: unknown;
    default?: unknown;
}

const emptyValue = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && v.length === 0);

/** The declared settings of a package's `qodalis` block (entries without a string key are ignored). */
function declaredEntries(qodalis: Record<string, unknown>): SetupEntry[] {
    const config = qodalis.config;
    const entries = isObject(config) && Array.isArray(config.entries) ? config.entries : [];
    return entries.filter((e): e is SetupEntry => isObject(e) && typeof e.key === 'string' && e.key !== '');
}

const isSecretEntry = (e: SetupEntry): boolean => e.type === 'secret' || e.sensitive === true;
const isRequiredEmpty = (e: SetupEntry): boolean => e.required === true && emptyValue(e.default);

/**
 * Turns a package's `qodalis` block into the setup plan. A plugin has setup when a setting is required with an empty
 * default, or is a `connection`, a `secret` or `sensitive`, or its `qodalis.setup` block has an intro or a permission;
 * then the steps (each left out when empty): `connections`, `secrets`, `settings` (required first, then the others,
 * `advanced` last), `permissions`. Pure: no I/O, the same on every server (the shared vectors).
 */
export function pluginSetupPlan(qodalis: unknown, options: QdPluginSetupPlanOptions = {}): QdPluginSetupPlan {
    if (!isObject(qodalis)) return { hasSetup: false, steps: [] };
    const entries = declaredEntries(qodalis);
    const setup = parsePluginSetupManifest(qodalis.setup);
    const hasSetup = entries.some((e) => isRequiredEmpty(e) || e.type === 'connection' || isSecretEntry(e)) || !!setup?.intro || !!setup?.intros || (setup?.permissions?.length ?? 0) > 0;
    if (!hasSetup) return { hasSetup: false, steps: [] };
    const steps: QdPluginSetupStep[] = [];
    const add = (id: QdPluginSetupStepId, keys: string[]) => {
        if (keys.length > 0) steps.push({ id, keys });
    };
    const seen = new Set<string>();
    const unique = entries.filter((e) => (seen.has(e.key) ? false : (seen.add(e.key), true)));
    add('connections', unique.filter((e) => e.type === 'connection').map((e) => e.key));
    add('secrets', unique.filter((e) => e.type !== 'connection' && isSecretEntry(e)).map((e) => e.key));
    const rest = unique.filter((e) => e.type !== 'connection' && !isSecretEntry(e));
    add('settings', [...rest.filter((e) => e.required === true), ...rest.filter((e) => e.required !== true && e.advanced !== true), ...rest.filter((e) => e.required !== true && e.advanced === true)].map((e) => e.key));
    if (options.usersPlugin && options.canUpdateGroups !== false) {
        const held = options.held;
        const grantable = (setup?.permissions ?? []).filter((p) => !held || hasQdPermission(held, p.name));
        add('permissions', grantable.map((p) => p.name));
    }
    return { hasSetup: true, steps };
}

/**
 * An answer the server keeps for a plugin that has not loaded yet: a value, the name of a `setup:<id>:<key>` secret in
 * the vault (a secret typed as a value: the file never holds it), or a reference to a saved secret.
 */
export type QdPluginSetupAnswer = { value: QdConfigValue } | { secret: string } | { secretRef: string };

/** The kept answers (`<dataDir>/server-plugins/setup-answers.json`, mode 0600), by plugin id, each under its manifest key. */
export interface IQdPluginSetupAnswers {
    get(plugin: string): Record<string, QdPluginSetupAnswer>;
    /** Adds the answers; a `null` removes that key. */
    put(plugin: string, answers: Record<string, QdPluginSetupAnswer | null>): Promise<void>;
    /** Removes the plugin's whole entry. */
    delete(plugin: string): Promise<void>;
}

/** The name of the vault secret that holds a typed secret answer until its plugin loads. */
export const qdPluginSetupSecretName = (plugin: string, key: string): string => `setup:${plugin}:${key}`;
/** The prefix of every such secret of a plugin. */
export const qdPluginSetupSecretPrefix = (plugin: string): string => `setup:${plugin}:`;
