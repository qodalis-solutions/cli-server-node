/** Where a flow's `secrets.<NAME>` come from: the host (a map or a function), the environment, the plugin service `flows.secrets`. */
export interface FlowSecretSources {
    /** A map of name to value, or a function `name => value`. */
    host?: Record<string, string> | ((name: string) => string | null | undefined);
    /** The environment (default: `process.env`): the variable is `QCLI_FLOW_SECRET_<NAME>`. */
    env?: Record<string, string | undefined>;
    /** The plugin service `flows.secrets` another plugin provides (the secrets plugin), when there is one. */
    service?: { get(name: string, flow?: FlowSecretReader): string | null | undefined } | ((name: string, flow?: FlowSecretReader) => string | null | undefined);
}

/** The flow that reads a secret: the vault counts the use as `flow:<id>` and applies the rules of that flow. */
export interface FlowSecretReader {
    id: string;
    name?: string;
}

export type FlowSecretResolver = (name: string, flow?: FlowSecretReader) => string | null;

/** The first of host, environment and service that has the name; a missing secret is null. */
export function createSecretResolver(sources: FlowSecretSources = {}): FlowSecretResolver {
    const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
    return (name, flow) => {
        const host = typeof sources.host === 'function' ? sources.host(name) : sources.host && Object.prototype.hasOwnProperty.call(sources.host, name) ? sources.host[name] : undefined;
        const fromHost = text(host);
        if (fromHost !== null) return fromHost;
        const env = text((sources.env ?? process.env)[`QCLI_FLOW_SECRET_${name.toUpperCase()}`]);
        if (env !== null) return env;
        const service = sources.service;
        return text(typeof service === 'function' ? service(name, flow) : service?.get(name, flow));
    };
}

/** Secret values of at least this many characters are masked. */
export const MIN_MASKED_SECRET_LENGTH = 4;

/** Replaces every secret value read during a run with `***` (rows, run errors, logs). */
export class SecretMasker {
    private readonly values = new Set<string>();

    add(value: string): void {
        if (value.length >= MIN_MASKED_SECRET_LENGTH) this.values.add(value);
    }

    get size(): number {
        return this.values.size;
    }

    text(input: string): string {
        if (this.values.size === 0) return input;
        let out = input;
        // Longest first, so a secret that contains another is replaced whole
        for (const secret of [...this.values].sort((a, b) => b.length - a.length)) if (out.includes(secret)) out = out.split(secret).join('***');
        return out;
    }

    value<T>(input: T): T {
        if (this.values.size === 0 || input === null || input === undefined) return input;
        if (typeof input === 'string') return this.text(input) as unknown as T;
        if (Array.isArray(input)) return input.map((item) => this.value(item)) as unknown as T;
        if (typeof input === 'object') {
            const out: Record<string, unknown> = {};
            for (const [key, item] of Object.entries(input as Record<string, unknown>)) out[key] = this.value(item);
            return out as T;
        }
        return input;
    }

    /** A view of `secrets` for expressions: reading a name resolves it and remembers its value for masking. */
    reader(resolve: FlowSecretResolver | undefined, flow?: FlowSecretReader): Record<string, unknown> {
        const lookup = (key: string | symbol): string | undefined => {
            if (typeof key !== 'string' || !resolve) return undefined;
            const value = flow ? resolve(key, flow) : resolve(key);
            if (value === null) return undefined;
            this.add(value);
            return value;
        };
        return new Proxy({} as Record<string, unknown>, {
            get: (_target, key) => lookup(key),
            has: (_target, key) => lookup(key) !== undefined,
            getOwnPropertyDescriptor: (_target, key) => {
                const value = lookup(key);
                return value === undefined ? undefined : { value, enumerable: true, configurable: true, writable: false };
            },
            ownKeys: () => [],
        });
    }
}
