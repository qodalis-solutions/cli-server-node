import {
    cliConfigOriginOf,
    CLI_CONFIG_AUDIT_EVENT,
    CLI_CONFIG_CHANGED_EVENT,
    CLI_CONFIG_KEY,
    CLI_CONFIG_SECRET_MASK,
    CliConfigConflictError,
    CliConfigError,
    isCliConfigError,
    CliConfigPermissions,
    CliConfigValidationError,
    cloneCliConfigValue,
    describeCliConfigStore,
    isCliConfigWriter,
    validateCliConfigValue,
    type AuditEntry,
    type CliConfigChoice,
    type CliConfigConnectionHook,
    type CliConfigContext,
    type CliConfigEntry,
    type CliConfigEntryView,
    type CliConfigErrors,
    type CliConfigProviderStorage,
    type CliConfigProviderView,
    type CliConfigSection,
    type CliConfigSectionView,
    type CliConfigStoreDescription,
    type CliConfigUpdateRequest,
    type CliConfigUpdateResponse,
    type CliConfigValue,
    type ICliConfigProvider,
    type ICliConfigService,
    type ICliEventBus,
    type ICliServerRestart,
} from '@qodalis/cli-server-abstractions';
import { CliConfigRegistry, DEFAULT_CONFIG_PROVIDER_ORDER } from './cli-config-registry';
import type { CliConfigChoices } from './cli-config-choices';
import { createLogger } from '../utils/logger';

const logger = createLogger('Config');

/** Where config changes are audited (`config.update`). */
export type CliConfigAuditSink = (entry: AuditEntry) => Promise<void>;

export interface CliConfigServiceOptions {
    /** The audit sink, read on every change (the auth provider may be installed later). */
    audit?: () => CliConfigAuditSink | undefined;
    /** The event bus `config:changed` is published on, read on every change. */
    eventBus?: () => ICliEventBus | undefined;
    /** This copy's id, sent as `origin` in `config:changed` so the other copies read the section again and this one does not (contract 35.2). */
    instanceId?: () => string | undefined;
    /** The restart service: a change to a `requiresRestart` entry is marked pending (`config:<provider>.<section>.<key>`). */
    restart?: () => ICliServerRestart | undefined;
    /** The choice providers (`builder.choices`): a setting with `choices` is checked against its provider on write, `choices()` serves the lists. */
    choices?: () => CliConfigChoices | undefined;
    /** The connections service's part of the `connection` setting type (existence, kind, `resolved`); undefined until it exists: then the type is checked for syntax only. */
    connections?: () => CliConfigConnectionHook | undefined;
    /** Called with the message when a request failed because a store could not be reached (503 `store_unavailable`): the host marks the `config` health entry failing and pings the stores until they answer (contract 40). */
    onStoreUnavailable?: (message: string) => void;
}

/** One change of an audit entry: secrets as `***` (or null when unset). */
export interface CliConfigAuditChange {
    key: string;
    old: CliConfigValue;
    new: CliConfigValue;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** An entry as the API returns it: defaults filled, the value of a sensitive entry never included. */
export function toCliConfigEntryView(entry: CliConfigEntry, writable: boolean): CliConfigEntryView {
    const sensitive = entry.sensitive === true || entry.type === 'secret';
    const value = entry.value ?? null;
    return {
        key: entry.key,
        label: entry.label ?? entry.key,
        description: entry.description ?? '',
        type: entry.type,
        value: sensitive ? null : cloneCliConfigValue(value),
        default: sensitive ? null : cloneCliConfigValue(entry.default ?? null),
        source: entry.source ?? 'default',
        origin: entry.origin ?? cliConfigOriginOf(entry.source),
        mutable: writable && entry.mutable === true,
        requiresRestart: entry.requiresRestart === true,
        sensitive,
        ...(sensitive ? { isSet: entry.isSet ?? (value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)) } : {}),
        ...(entry.validation ? { validation: { ...entry.validation, ...(entry.validation.options ? { options: [...entry.validation.options] } : {}) } } : {}),
        ...(entry.required ? { required: true } : {}),
        ...(entry.editor ? { editor: entry.editor } : {}),
        ...(sensitive && entry.secretRef ? { secretRef: entry.secretRef } : {}),
        ...(entry.choices ? { choices: entry.choices } : {}),
        ...(entry.connection ? { connection: entry.connection } : {}),
        ...(entry.placeholder !== undefined ? { placeholder: entry.placeholder } : {}),
        ...(entry.unit !== undefined ? { unit: entry.unit } : {}),
        ...(entry.group !== undefined ? { group: entry.group } : {}),
        ...(entry.advanced ? { advanced: true } : {}),
        ...(entry.visibleWhen ? { visibleWhen: entry.visibleWhen } : {}),
        ...(entry.items ? { items: entry.items } : {}),
    };
}

/** A section as the API returns it; `writable`: the provider implements the writer. */
export function toCliConfigSectionView(section: CliConfigSection, writable: boolean): CliConfigSectionView {
    const entries = (section.entries ?? []).map((e) => toCliConfigEntryView(e, writable));
    const allowCustomKeys = writable && section.allowCustomKeys === true;
    const mutable = allowCustomKeys || entries.some((e) => e.mutable);
    return {
        id: section.id,
        title: section.title ?? section.id,
        description: section.description ?? '',
        mutable,
        version: mutable ? (section.version ?? null) : null,
        allowCustomKeys,
        entries,
    };
}

/** A provider's `storage` as the API returns it: its own, else `custom` (saved / read by the provider). */
export function cliConfigProviderStorageOf(provider: ICliConfigProvider): Required<CliConfigProviderStorage> {
    const own = provider.storage;
    if (own && typeof own.kind === 'string') {
        return {
            kind: own.kind,
            description: own.description ?? '',
            sources: Array.isArray(own.sources) ? own.sources.filter((s) => typeof s === 'string') : [],
        };
    }
    return { kind: 'custom', description: isCliConfigWriter(provider) ? 'Saved by the provider' : 'Read by the provider', sources: [] };
}

/** How a value appears in the audit log: a secret as `***`, or null when cleared/unset. */
function auditValue(view: CliConfigEntryView | undefined, raw: CliConfigValue | undefined, side: 'old' | 'new'): CliConfigValue {
    if (view?.sensitive) {
        if (side === 'old') return view.isSet ? CLI_CONFIG_SECRET_MASK : null;
        return raw === null || raw === undefined || raw === '' ? null : CLI_CONFIG_SECRET_MASK;
    }
    return cloneCliConfigValue((side === 'old' ? view?.value : (view?.value ?? raw)) ?? null);
}

/**
 * The server's config providers, read and changed with permissions, validation, conflicts,
 * secrets masked, audit (`config.update`) and events (`config:changed`), each stored provider
 * with the store it saves to: the HTTP API (admin plugin), the `config` command and the MCP
 * tools all go through it.
 */
export class CliConfigService implements ICliConfigService {
    /** The value of each `requiresRestart` entry changed so far, as it was at start (by pending id). */
    private readonly startValues = new Map<string, string>();

    constructor(
        readonly registry: CliConfigRegistry,
        private readonly options: CliConfigServiceOptions = {},
    ) {}

    /** Resolves once every provider has applied its stored settings (`createCliServer` starts loading them). */
    ready(): Promise<void> {
        return this.registry.ready();
    }

    private requirePermission(context: CliConfigContext, permission: string): void {
        if (!context.hasPermission(permission)) {
            throw new CliConfigError(403, `forbidden: missing permission ${permission}`);
        }
    }

    private canSee(provider: ICliConfigProvider, context: CliConfigContext): boolean {
        return !provider.requiredPermission || context.hasPermission(provider.requiredPermission);
    }

    private provider(providerId: string, context: CliConfigContext): ICliConfigProvider {
        const provider = typeof providerId === 'string' ? this.registry.find(providerId) : undefined;
        if (!provider) throw new CliConfigError(404, `unknown config provider: ${providerId}`);
        if (!this.canSee(provider, context)) {
            throw new CliConfigError(403, `forbidden: missing permission ${provider.requiredPermission}`);
        }
        return provider;
    }

    private async view(provider: ICliConfigProvider, context: CliConfigContext): Promise<CliConfigProviderView> {
        const writer = isCliConfigWriter(provider);
        const sections = await provider.getSections(context);
        const store = this.describeProviderStore(provider);
        return {
            id: provider.id,
            title: provider.title,
            description: provider.description ?? '',
            order: provider.order ?? DEFAULT_CONFIG_PROVIDER_ORDER,
            writable: writer && context.hasPermission(CliConfigPermissions.Write),
            storage: cliConfigProviderStorageOf(provider),
            ...(store ? { store } : {}),
            sections: (sections ?? []).map((s) => this.withResolved(toCliConfigSectionView(s, writer))),
        };
    }

    /** A `connection` entry gains `resolved` once the connections service exists (until then the entry is returned as stored). */
    private withResolved(section: CliConfigSectionView): CliConfigSectionView {
        const hook = this.options.connections?.();
        if (!hook) return section;
        for (const entry of section.entries) {
            if (entry.type === 'connection') entry.resolved = hook.resolve(entry.connection ?? {}, typeof entry.value === 'string' ? entry.value : '');
        }
        return section;
    }

    async choices(
        providerId: string,
        request: { q?: string; params: Record<string, string> },
        context: CliConfigContext,
    ): Promise<{ items: CliConfigChoice[]; total: number }> {
        this.requirePermission(context, CliConfigPermissions.Read);
        const choices = this.options.choices?.();
        if (!choices?.has(providerId)) throw new CliConfigError(404, `unknown choice provider: ${providerId}`, undefined, undefined, 'unknown_choice_provider');
        return choices.list(providerId, { ...(request.q ? { q: request.q } : {}), params: request.params ?? {}, caller: context });
    }

    /** The value(s) of a setting with `choices` that its provider does not offer (unless `allowCustom`): the message, or undefined. An unknown provider is not checked. */
    private async checkChoices(entry: CliConfigEntryView, value: CliConfigValue, context: CliConfigContext): Promise<string | undefined> {
        const declaration = entry.choices;
        const choices = this.options.choices?.();
        if (!declaration || declaration.allowCustom || !choices?.has(declaration.provider)) return undefined;
        if (entry.type !== 'string' && entry.type !== 'string[]') return undefined;
        const params = Object.fromEntries(Object.entries(declaration.params ?? {}).map(([k, v]) => [k, String(v)]));
        for (const item of typeof value === 'string' ? [value] : Array.isArray(value) ? value : []) {
            if (typeof item !== 'string' || item === '') continue;
            const offered = await choices.list(declaration.provider, { q: item, params, caller: context });
            if (!offered.items.some((c) => c.value === item && c.disabled !== true)) return `'${item}' is not one of the options of ${declaration.provider}`;
        }
        return undefined;
    }

    /** The store providers use unless they have their own: its own description (`custom` when it has none). */
    describeDefaultStore(): CliConfigStoreDescription {
        return describeCliConfigStore(this.registry.defaultStore);
    }

    /** The store a provider's changes are saved to; undefined for a provider without one (read-only, or saving itself). */
    describeProviderStore(provider: ICliConfigProvider | string): CliConfigStoreDescription | undefined {
        const store = this.registry.storeOf(provider);
        return store ? describeCliConfigStore(store) : undefined;
    }

    async list(context: CliConfigContext): Promise<CliConfigProviderView[]> {
        this.requirePermission(context, CliConfigPermissions.Read);
        await this.ready();
        const views: CliConfigProviderView[] = [];
        for (const provider of this.registry.providers) {
            if (!this.canSee(provider, context)) continue;
            try {
                views.push(await this.view(provider, context));
            } catch (err) {
                // One failing provider does not hide the others
                this.unavailable(err);
                logger.error("Config provider '%s' failed: %s", provider.id, (err as Error)?.message ?? err);
            }
        }
        return views;
    }

    async get(providerId: string, context: CliConfigContext): Promise<CliConfigProviderView> {
        this.requirePermission(context, CliConfigPermissions.Read);
        await this.ready();
        try {
            return await this.view(this.provider(providerId, context), context);
        } catch (err) {
            throw this.unavailable(err);
        }
    }

    /** A store that cannot be reached is told to the host (health), and the error goes on to the caller (a 503). */
    private unavailable(err: unknown): unknown {
        if (isCliConfigError(err) && err.code === 'store_unavailable') this.options.onStoreUnavailable?.(err.message);
        return err;
    }

    async update(
        providerId: string,
        sectionId: string,
        request: CliConfigUpdateRequest,
        context: CliConfigContext,
    ): Promise<CliConfigUpdateResponse> {
        this.requirePermission(context, CliConfigPermissions.Write);
        await this.ready();
        const provider = this.provider(providerId, context);
        if (!isCliConfigWriter(provider)) throw new CliConfigError(400, `config provider ${provider.id} is read-only`);
        const changes = request?.changes;
        if (!isPlainObject(changes) || Object.keys(changes).length === 0) {
            throw new CliConfigError(400, 'changes must be a non-empty object');
        }
        const expected = request.version;
        if (expected !== undefined && expected !== null && typeof expected !== 'string') {
            throw new CliConfigError(400, 'version must be a string');
        }
        const section = (await provider.getSections(context)).find((s) => s.id === sectionId);
        if (!section) throw new CliConfigError(404, `unknown config section: ${provider.id}.${sectionId}`);
        const before = toCliConfigSectionView(section, true);
        if (!before.mutable) throw new CliConfigError(400, `config section ${provider.id}.${sectionId} is read-only`);

        // The server's checks: the key exists and is mutable, the value has the type and passes the rules
        const errors: CliConfigErrors = {};
        for (const [key, value] of Object.entries(changes)) {
            const entry = section.entries.find((e) => e.key === key);
            if (!entry) {
                if (!before.allowCustomKeys) errors[key] = 'unknown setting';
                else if (!CLI_CONFIG_KEY.test(key)) errors[key] = 'invalid key: use letters, digits, _, - and .';
                else if (value !== null) {
                    const error = validateCliConfigValue({ type: 'json' }, value);
                    if (error) errors[key] = error;
                }
                continue;
            }
            if (entry.mutable !== true) {
                errors[key] = 'read-only';
                continue;
            }
            const error = validateCliConfigValue(entry, value);
            if (error) errors[key] = error;
            else if (value !== null) {
                const view = before.entries.find((e) => e.key === key)!;
                const choiceError = await this.checkChoices(view, value, context);
                if (choiceError) errors[key] = choiceError;
                else if (entry.type === 'connection' && typeof value === 'string') {
                    const connectionError = await this.options.connections?.()?.check(entry.connection ?? {}, value);
                    if (connectionError) errors[key] = connectionError;
                }
            }
        }
        if (Object.keys(errors).length === 0) {
            Object.assign(errors, await provider.validate(sectionId, changes as Record<string, CliConfigValue>, context));
        }
        if (Object.keys(errors).length > 0) throw new CliConfigError(400, 'validation failed', errors);
        if (typeof expected === 'string' && before.version !== null && expected !== before.version) {
            throw new CliConfigError(409, 'version conflict', undefined, before.version);
        }

        let result;
        try {
            result = await provider.update(sectionId, changes as Record<string, CliConfigValue>, expected ?? undefined, context);
        } catch (err) {
            if (err instanceof CliConfigConflictError || (err as Error)?.name === 'CliConfigConflictError') {
                throw new CliConfigError(409, 'version conflict', undefined, (err as CliConfigConflictError).currentVersion);
            }
            if (err instanceof CliConfigValidationError || (err as Error)?.name === 'CliConfigValidationError') {
                throw new CliConfigError(400, 'validation failed', (err as CliConfigValidationError).errors);
            }
            throw this.unavailable(err);
        }

        const updated = (await provider.getSections(context)).find((s) => s.id === sectionId);
        const after = toCliConfigSectionView(updated ?? section, true);
        const auditChanges: CliConfigAuditChange[] = result.applied.map((key) => {
            const old = before.entries.find((e) => e.key === key);
            const now = after.entries.find((e) => e.key === key);
            const raw = (changes as Record<string, CliConfigValue>)[key];
            return { key, old: auditValue(old, undefined, 'old'), new: now || raw !== null ? auditValue(now ?? old, raw, 'new') : null };
        });
        this.trackRestart(provider, sectionId, result.applied, before, after);
        const storeKind = this.describeProviderStore(provider)?.kind;
        await this.audit(provider.id, sectionId, result.version, auditChanges, context, storeKind);
        await this.options.eventBus?.()?.publish(
            CLI_CONFIG_CHANGED_EVENT,
            {
                provider: provider.id,
                section: sectionId,
                keys: [...result.applied],
                ...(this.options.instanceId?.() ? { origin: this.options.instanceId() } : {}),
                version: result.version,
                requiresRestart: result.requiresRestart,
                ...(storeKind ? { store: storeKind } : {}),
                ...(context.caller?.userName ? { user: context.caller.userName } : {}),
            },
            { permission: CliConfigPermissions.Read },
        );
        return {
            provider: provider.id,
            section: { ...after, ...(after.mutable ? { version: result.version } : {}) },
            applied: [...result.applied],
            requiresRestart: result.requiresRestart,
            version: result.version,
        };
    }

    /**
     * Marks a changed `requiresRestart` entry as waiting for a restart, and clears it when its value is set
     * back to what it was at start (a secret, whose value is never seen, stays marked).
     */
    private trackRestart(
        provider: ICliConfigProvider,
        sectionId: string,
        applied: readonly string[],
        before: CliConfigSectionView,
        after: CliConfigSectionView,
    ): void {
        const restart = this.options.restart?.();
        if (!restart) return;
        for (const key of applied) {
            const old = before.entries.find((e) => e.key === key);
            const now = after.entries.find((e) => e.key === key);
            if (!old?.requiresRestart && !now?.requiresRestart) continue;
            const id = `config:${provider.id}.${sectionId}.${key}`;
            const sensitive = !!(old?.sensitive || now?.sensitive);
            if (!this.startValues.has(id)) this.startValues.set(id, JSON.stringify(old?.value ?? null));
            const unchanged = !sensitive && JSON.stringify(now?.value ?? null) === this.startValues.get(id);
            try {
                if (unchanged) restart.clearRequired(id);
                else restart.markRequired({ id, source: 'config', description: `${provider.title}: ${(now ?? old)?.label ?? key} changed` });
            } catch (err) {
                logger.error('Marking a restart failed: %s', (err as Error)?.message ?? err);
            }
        }
    }

    private async audit(
        providerId: string,
        sectionId: string,
        version: string,
        changes: CliConfigAuditChange[],
        context: CliConfigContext,
        storeKind: string | undefined,
    ): Promise<void> {
        const sink = this.options.audit?.();
        if (!sink) return;
        const userName = context.caller?.userName ?? 'anonymous';
        try {
            await sink({
                timestamp: Date.now(),
                event: CLI_CONFIG_AUDIT_EVENT,
                username: userName,
                ...(context.caller?.userId ? { userId: context.caller.userId, actorId: context.caller.userId } : {}),
                actor: userName,
                target: `config:${providerId}.${sectionId}`,
                details: `${providerId}.${sectionId}: ${changes.map((c) => c.key).join(', ')}`,
                properties: {
                    provider: providerId,
                    section: sectionId,
                    version,
                    ...(storeKind ? { store: storeKind } : {}),
                    ...(context.via ? { via: context.via } : {}),
                    changes,
                },
            });
        } catch (err) {
            logger.error('Auditing a config change failed: %s', (err as Error)?.message ?? err);
        }
    }
}
