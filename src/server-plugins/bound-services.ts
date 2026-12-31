/**
 * The plugin services as one plugin sees them. The server knows which plugin it is initialising, so what it hands that plugin is bound to its identity: `site.blocks` is a
 * closed facade (frozen, only the calls a plugin needs) whose `register` and `unregister` act as that plugin and no other (the owner is the loader's word, not the pack's id
 * and not an argument the plugin passes), and there is no way from it to the registry behind it. A plugin cannot replace a shared service that exists (the loader's `claim` decides: the host's and other plugins' services are refused, a plugin's own and the replaceable ones are not). A host that
 * registers in code, with no loader, uses the shared registry itself and passes the owner itself.
 */
type Services = { get<T = unknown>(name: string): T | undefined; set(name: string, value: unknown): void; has(name: string): boolean };

type Fn = (...args: unknown[]) => unknown;

/** A deep copy that cannot be changed: what the facade hands out of the registry, so a plugin never holds the registry's own object. */
const frozenCopy = (value: unknown): unknown => {
    if (value === undefined || value === null || typeof value !== 'object') return value;
    const copy = structuredClone(value);
    const freeze = (v: unknown): void => {
        if (v && typeof v === 'object' && !Object.isFrozen(v)) {
            Object.freeze(v);
            for (const k of Object.keys(v)) freeze((v as Record<string, unknown>)[k]);
        }
    };
    freeze(copy);
    return copy;
};

/** What a plugin may do with the block registry: register and remove its own packs, ask what is registered, and gate its public routes. */
const bindBlocks = (blocks: object, owner: string): object => {
    const target = blocks as Record<string, Fn>;
    const call = (name: string): Fn => (...args) => target[name](...args);
    return Object.freeze({
        register: (pack: unknown) => target.register(pack, owner),
        unregister: (id: unknown) => target.unregister(id, owner),
        has: call('has'),
        registered: call('registered'),
        pack: (...args: unknown[]) => frozenCopy(target.pack(...args)),
        get: (...args: unknown[]) => frozenCopy(target.get(...args)),
        gate: call('gate'),
    });
};

/** `services` as plugin `owner` sees it. */
export function boundPluginServices<S extends Services>(services: S, owner: string, claim?: (name: string, value: unknown) => void): S {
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
                // the loader's rule (`context.provide`): the same one for both ways of sharing; without a loader no plugin replaces what exists
                return (name: string, shared: unknown) => {
                    if (claim) return claim(name, shared);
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

/**
 * The builder as a plugin the loader initialises sees it: the same builder, except that `pluginServices` is the bound view of that plugin (`services` above) and the loader behind
 * `serverPlugins` cannot be asked to make a claim for anyone (`claimService`): the context's `services` and `builder.pluginServices` are one door, with one rule.
 */
export function boundPluginBuilder<B extends object>(builder: B, services: unknown): B {
    const view = (target: object, deny: string[]): unknown =>
        new Proxy(target, {
            get(t, prop) {
                if (typeof prop === 'string' && deny.includes(prop)) return () => { throw new Error(`${prop} is the loader's: a plugin shares a service with context.provide`); };
                const value = (t as Record<string | symbol, unknown>)[prop];
                return typeof value === 'function' ? (value as Fn).bind(t) : value;
            },
            set() {
                return false;
            },
        });
    return new Proxy(builder, {
        get(t, prop) {
            if (prop === 'pluginServices') return services;
            const value = (t as Record<string | symbol, unknown>)[prop];
            if (prop === 'serverPlugins' && value && typeof value === 'object') return view(value, ['claimService']);
            return typeof value === 'function' ? (value as Fn).bind(t) : value;
        },
    });
}
