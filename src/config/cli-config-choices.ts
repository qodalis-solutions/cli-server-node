import { CLI_CONFIG_CHOICE_PROVIDER_ID, type CliChoiceProviderOptions, type CliConfigChoice, type CliConfigChoiceProvider, type CliConfigChoiceRequest } from '@qodalis/cli-server-abstractions';

/** The most options one answer carries. */
export const CLI_CONFIG_CHOICES_MAX = 50;

/**
 * The choice providers of a server (`builder.choices`): lists a setting picks its value from (`choices: { provider }`). The core registers
 * `permissions`, `mcp-tools`, `cache-namespaces`, `time-zones`, `connections`, `secrets`, `event-types` and `data-sources`; plugins register theirs with
 * `addChoiceProvider` (or the `choices` of their mountable result). A provider registered with a permission answers an empty list to a caller without it.
 */
export class CliConfigChoices {
    private readonly providers = new Map<string, { provider: CliConfigChoiceProvider; permissions: string[]; has?: CliChoiceProviderOptions['has'] }>();

    /** Registers a provider. Throws on an invalid id or one already taken (unless `options.replace`). */
    add(id: string, provider: CliConfigChoiceProvider, options: CliChoiceProviderOptions = {}): void {
        if (typeof id !== 'string' || !CLI_CONFIG_CHOICE_PROVIDER_ID.test(id)) throw new Error(`invalid choice provider id: ${id}`);
        if (typeof provider !== 'function') throw new Error(`invalid choice provider: ${id}`);
        if (this.providers.has(id) && options.replace !== true) throw new Error(`choice provider already registered: ${id}`);
        const permissions = (Array.isArray(options.permission) ? options.permission : options.permission ? [options.permission] : []).filter((p) => typeof p === 'string' && p);
        this.providers.set(id, { provider, permissions, ...(typeof options.has === 'function' ? { has: options.has } : {}) });
    }

    /**
     * Whether the provider offers exactly the value (an option that is not disabled): its own `has` when it has one, else its whole answer scanned
     * without the cap of 50 (asked with the value as `q`, then without). A caller without the provider's permission gets false, as from `list`.
     */
    async offers(id: string, value: string, request: CliConfigChoiceRequest): Promise<boolean> {
        const entry = this.providers.get(id);
        if (!entry) throw new Error(`unknown choice provider: ${id}`);
        const caller = request.caller;
        if (entry.permissions.length && caller && !entry.permissions.some((p) => caller.hasPermission(p))) return false;
        if (entry.has) return (await entry.has(value, { ...request, params: { ...request.params } })) === true;
        const found = (all: CliConfigChoice[] | undefined): boolean => (all ?? []).some((c) => c && c.value === value && c.disabled !== true);
        if (found(await entry.provider({ ...request, q: value, params: { ...request.params } }))) return true;
        return found(await entry.provider({ ...request, q: undefined, params: { ...request.params } }));
    }

    /** The options of a provider for no caller in particular, unfiltered by permission and not capped: to name ids (labels), never to show a list. Empty for an unknown id. */
    async lookup(id: string, q?: string): Promise<CliConfigChoice[]> {
        const entry = this.providers.get(id);
        if (!entry) return [];
        return (await entry.provider({ params: {}, ...(q ? { q } : {}) })) ?? [];
    }

    /** The permissions of which the caller needs any one (empty: a signed-in caller is enough). */
    permissionsOf(id: string): string[] {
        return [...(this.providers.get(id)?.permissions ?? [])];
    }

    has(id: string): boolean {
        return this.providers.has(id);
    }

    /** The registered ids, sorted. */
    get ids(): string[] {
        return [...this.providers.keys()].sort();
    }

    /**
     * The provider's options for the request, filtered by `q` (case-insensitive, in `value` and `label`), at most 50, with how many matched; an empty
     * list for a caller without the provider's permission. Throws `unknown choice provider: <id>`.
     */
    async list(id: string, request: CliConfigChoiceRequest): Promise<{ items: CliConfigChoice[]; total: number }> {
        const entry = this.providers.get(id);
        if (!entry) throw new Error(`unknown choice provider: ${id}`);
        const caller = request.caller;
        if (entry.permissions.length && caller && !entry.permissions.some((p) => caller.hasPermission(p))) return { items: [], total: 0 };
        const all = (await entry.provider({ ...request, params: { ...request.params } })) ?? [];
        const q = request.q?.trim().toLowerCase();
        const matching = all.filter(
            (c) => c && typeof c.value === 'string' && (!q || c.value.toLowerCase().includes(q) || (c.label ?? '').toLowerCase().includes(q)),
        );
        return { items: matching.slice(0, CLI_CONFIG_CHOICES_MAX), total: matching.length };
    }
}
