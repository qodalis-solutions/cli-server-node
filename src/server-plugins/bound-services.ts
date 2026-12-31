/**
 * The plugin services as one plugin sees them. The server knows which plugin it is initialising, so what it hands that plugin is bound to its identity: `site.blocks` is a
 * closed facade (frozen, only the calls a plugin needs) whose `register` and `unregister` act as that plugin and no other (the owner is the loader's word, not the pack's id
 * and not an argument the plugin passes), and there is no way from it to the registry behind it. A plugin cannot replace a shared service that already exists. A host that
 * registers in code, with no loader, uses the shared registry itself and passes the owner itself.
 */
type Services = { get<T = unknown>(name: string): T | undefined; set(name: string, value: unknown): void; has(name: string): boolean };

type Fn = (...args: unknown[]) => unknown;

/** What a plugin may do with the block registry: register and remove its own packs, ask what is registered, and gate its public routes. */
const bindBlocks = (blocks: object, owner: string): object => {
    const target = blocks as Record<string, Fn>;
    const call = (name: string): Fn => (...args) => target[name](...args);
    return Object.freeze({
        register: (pack: unknown) => target.register(pack, owner),
        unregister: (id: unknown) => target.unregister(id, owner),
        has: call('has'),
        registered: call('registered'),
        pack: call('pack'),
        get: call('get'),
        gate: call('gate'),
    });
};

/** `services` as plugin `owner` sees it. */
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
            if (prop === 'set') {
                return (name: string, shared: unknown) => {
                    if (target.has(name)) throw new Error(`the service "${name}" is already shared: a plugin cannot replace it`);
                    target.set(name, shared);
                };
            }
            return typeof value === 'function' ? (value as Fn).bind(target) : value;
        },
        set() {
            return false;
        },
    });
}
