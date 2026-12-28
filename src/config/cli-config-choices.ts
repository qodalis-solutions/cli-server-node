import { CLI_CONFIG_CHOICE_PROVIDER_ID, type CliConfigChoice, type CliConfigChoiceProvider, type CliConfigChoiceRequest } from '@qodalis/cli-server-abstractions';

/** The most options one answer carries. */
export const CLI_CONFIG_CHOICES_MAX = 200;

/**
 * The choice providers of a server (`builder.choices`): lists a setting picks its value from (`choices: { provider }`). The core registers
 * `permissions`, `mcp-tools`, `cache-namespaces`, `time-zones` and `secrets`; plugins register theirs with `addChoiceProvider`.
 */
export class CliConfigChoices {
    private readonly providers = new Map<string, CliConfigChoiceProvider>();

    /** Registers a provider. Throws on an invalid id or one already taken. */
    add(id: string, provider: CliConfigChoiceProvider): void {
        if (typeof id !== 'string' || !CLI_CONFIG_CHOICE_PROVIDER_ID.test(id)) throw new Error(`invalid choice provider id: ${id}`);
        if (typeof provider !== 'function') throw new Error(`invalid choice provider: ${id}`);
        if (this.providers.has(id)) throw new Error(`choice provider already registered: ${id}`);
        this.providers.set(id, provider);
    }

    has(id: string): boolean {
        return this.providers.has(id);
    }

    /** The registered ids, sorted. */
    get ids(): string[] {
        return [...this.providers.keys()].sort();
    }

    /**
     * The provider's options for the request, filtered by `q` (case-insensitive, in `value` and `label`), at most 200, with how many matched.
     * Throws `unknown choice provider: <id>`.
     */
    async list(id: string, request: CliConfigChoiceRequest): Promise<{ items: CliConfigChoice[]; total: number }> {
        const provider = this.providers.get(id);
        if (!provider) throw new Error(`unknown choice provider: ${id}`);
        const all = (await provider({ ...request, params: { ...request.params } })) ?? [];
        const q = request.q?.trim().toLowerCase();
        const matching = all.filter(
            (c) => c && typeof c.value === 'string' && (!q || c.value.toLowerCase().includes(q) || (c.label ?? '').toLowerCase().includes(q)),
        );
        return { items: matching.slice(0, CLI_CONFIG_CHOICES_MAX), total: matching.length };
    }
}
