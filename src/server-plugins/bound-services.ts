/**
 * The plugin services as one plugin sees them. The server knows which plugin it is initialising, so what it hands that plugin is bound to its identity: `site.blocks` registers
 * and removes packs as that plugin and no other (the owner is the loader's word, not the pack's id and not an argument the plugin passes). Everything else is the shared registry
 * as it is. A host that registers in code, with no loader, passes the owner itself.
 */
type Services = { get<T = unknown>(name: string): T | undefined };

const bindBlocks = <T extends object>(blocks: T, owner: string): T =>
    new Proxy(blocks, {
        get(target, prop) {
            const value = (target as Record<string | symbol, unknown>)[prop];
            if (prop === 'register') return (pack: unknown) => (value as (p: unknown, plugin: string) => unknown).call(target, pack, owner);
            if (prop === 'unregister') return (id: string) => (value as (i: string, plugin: string) => unknown).call(target, id, owner);
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
    });

/** `services` with `site.blocks` bound to `owner` (the id of the plugin being initialised). */
export function boundPluginServices<S extends Services>(services: S, owner: string): S {
    return new Proxy(services, {
        get(target, prop) {
            const value = (target as unknown as Record<string | symbol, unknown>)[prop];
            if (prop === 'get') {
                return (name: string) => {
                    const found = target.get(name);
                    return name === 'site.blocks' && found && typeof found === 'object' ? bindBlocks(found, owner) : found;
                };
            }
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
    });
}
