import { isReloadableConfigProvider, type CliEvent, type CliReloadableConfigProvider, type ICliConfigProvider } from '@qodalis/cli-server-abstractions';
import type { CliConfigRegistry } from './cli-config-registry';

/** The title of the system subscription on `config:changed` (core and admin). */
export const CONFIG_RELOAD_TITLE = 'Reloads changed settings';
/** The health entry that fails while a section could not be reloaded. */
export const CONFIG_RELOAD_HEALTH_ID = 'config:reload';

export interface ConfigReloaderOptions {
    registry: CliConfigRegistry;
    /** This copy's id: an event it published itself is ignored. */
    instanceId: string;
    health: { ok(): void; failing(message: string): void };
    warn?: (message: string) => void;
}

/**
 * Settings reach every copy (contract 35.2): on `config:changed` from another copy, the provider named by the event reads the section again from
 * its store and applies it as a local save does. A section that fails keeps its old value, is warned about and raises the health entry `config:reload`
 * until a later reload of it works.
 */
export class ConfigReloader {
    private readonly failing = new Map<string, string>();

    constructor(private readonly options: ConfigReloaderOptions) {}

    /**
     * The handler of the subscription. `source` is the plugin that subscribes: `core` handles every reloadable provider that names no other source,
     * a plugin handles the providers that name it as their `reloadSource`.
     */
    handler(source = 'core'): (event: CliEvent) => Promise<void> {
        return (event) => this.handle(event, source);
    }

    async handle(event: CliEvent, source: string): Promise<void> {
        const data = event.data ?? {};
        if (data.origin === this.options.instanceId) return;
        const providerId = typeof data.provider === 'string' ? data.provider : undefined;
        const sectionId = typeof data.section === 'string' ? data.section : undefined;
        if (!providerId || !sectionId) return;
        const provider = this.options.registry.find(providerId) as (ICliConfigProvider & Partial<CliReloadableConfigProvider>) | undefined;
        if (!provider || !isReloadableConfigProvider(provider) || (provider.reloadSource ?? 'core') !== source) return;
        const key = `${provider.id}.${sectionId}`;
        try {
            await provider.reloadSection(sectionId);
            if (this.failing.delete(key) && this.failing.size === 0) this.options.health.ok();
        } catch (err) {
            const message = `could not reload the setting section ${key}: ${(err as Error)?.message ?? err}`;
            this.options.warn?.(message);
            this.failing.set(key, message);
            this.options.health.failing(message);
        }
    }
}
