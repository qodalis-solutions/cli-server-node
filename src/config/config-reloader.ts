import { isReloadableConfigProvider, type CliEvent, type CliReloadableConfigProvider, type ICliConfigProvider, type ICliConfigStore } from '@qodalis/cli-server-abstractions';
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
    /** The first wait before a failed reload is tried again, doubling up to `retryMaxMs` (default 5 s and 5 min; contract 36). */
    retryBaseMs?: number;
    retryMaxMs?: number;
    /** How often the versions of the sections are compared with the store (default 5 min). */
    checkIntervalMs?: number;
}


/**
 * Settings reach every copy (contract 35.2): on `config:changed` from another copy, the provider named by the event reads the section again from
 * its store and applies it as a local save does. A section that fails keeps its old value, is warned about and raises the health entry `config:reload`
 * until a later reload of it works.
 */
export class ConfigReloader {
    private readonly failing = new Map<string, string>();
    private readonly retries = new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>();
    private timer?: ReturnType<typeof setInterval>;
    private stopped = false;

    constructor(private readonly options: ConfigReloaderOptions) {}

    /** Starts the periodic comparison of the sections' versions with the store (every 5 minutes); the timer never keeps the process alive. */
    start(): void {
        if (this.timer || this.stopped) return;
        this.timer = setInterval(() => void this.check(), this.options.checkIntervalMs ?? 300_000);
        this.timer.unref?.();
    }

    /** Ends the comparison and every retry. */
    stop(): void {
        this.stopped = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        for (const retry of this.retries.values()) if (retry.timer) clearTimeout(retry.timer);
        this.retries.clear();
    }

    /**
     * Compares the versions this copy holds with the store's (one query per store, none for a store without `versions`, which makes every section
     * be read again) and reloads the sections that are behind: a lost `config:changed` is repaired (contract 36).
     */
    async check(): Promise<void> {
        const groups = new Map<ICliConfigStore, Array<{ provider: CliReloadableConfigProvider; section: string; held: number }>>();
        for (const provider of this.options.registry.providers as Array<ICliConfigProvider & Partial<CliReloadableConfigProvider>>) {
            if (!isReloadableConfigProvider(provider) || typeof provider.heldVersions !== 'function') continue;
            const held = provider.heldVersions();
            if (!held) continue;
            const list = groups.get(held.store) ?? [];
            for (const s of held.sections) list.push({ provider, section: s.id, held: s.version });
            groups.set(held.store, list);
        }
        for (const [store, items] of groups) {
            let behind = items;
            let known: number[] | undefined;
            if (typeof store.versions === 'function') {
                try {
                    known = await store.versions(items.map((i) => ({ provider: i.provider.id, section: i.section })));
                } catch (err) {
                    this.options.warn?.(`could not compare the setting versions with the store: ${(err as Error)?.message ?? err}`);
                    continue;
                }
                // Any difference is behind: a store that lost a section counts again from 1 (contract 38)
                behind = items.filter((_, n) => known![n] !== items[n].held);
            }
            for (const item of behind) {
                const key = `${item.provider.id}.${item.section}`;
                if (known) {
                    const message = `the setting section ${key} is behind the store (this copy holds version ${item.held}, the store ${known[items.indexOf(item)]})`;
                    this.failing.set(key, message);
                    this.options.health.failing(message);
                }
                await this.reload(item.provider, item.section);
            }
        }
    }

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
        await this.reload(provider, sectionId);
    }

    /** Reloads a section; a failure raises the health entry and is tried again after 5 s, 10 s, 20 s ... at most 5 min, until it works. */
    private async reload(provider: CliReloadableConfigProvider, sectionId: string): Promise<void> {
        const key = `${provider.id}.${sectionId}`;
        const pending = this.retries.get(key);
        if (pending?.timer) clearTimeout(pending.timer);
        try {
            await provider.reloadSection(sectionId);
            this.retries.delete(key);
            if (this.failing.delete(key) && this.failing.size === 0) this.options.health.ok();
        } catch (err) {
            const message = `could not reload the setting section ${key}: ${(err as Error)?.message ?? err}`;
            this.options.warn?.(message);
            this.failing.set(key, message);
            this.options.health.failing(message);
            if (this.stopped) return;
            const attempts = pending?.attempts ?? 0;
            const delay = Math.min((this.options.retryBaseMs ?? 5_000) * 2 ** attempts, this.options.retryMaxMs ?? 300_000);
            const retry: { attempts: number; timer?: ReturnType<typeof setTimeout> } = { attempts: attempts + 1 };
            retry.timer = setTimeout(() => void this.reload(provider, sectionId), delay);
            retry.timer.unref?.();
            this.retries.set(key, retry);
        }
    }
}
