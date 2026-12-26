import { randomBytes } from 'crypto';
import { cacheInvalidationTargets, type ICliCache } from '@qodalis/cli-server-abstractions';

/** The private cache namespace that holds the key of the step cache (contract 39). */
export const STEP_KEY_NAMESPACE = 'flows.steps-key';
/** The entry of {@link STEP_KEY_NAMESPACE} that holds the key. */
export const STEP_KEY_ENTRY = 'key';
/** The key's size in bytes; the entry holds it as base64. */
export const STEP_KEY_BYTES = 32;
/** The cache has no entry without an expiry: ten years stands for none (the entry is lost only by a clear or an eviction). */
const STEP_KEY_TTL_SECONDS = 10 * 365 * 86_400;
const FULL_KEY = `${STEP_KEY_NAMESPACE}:${STEP_KEY_ENTRY}`;

/** Whether a `cache:invalidated` event removes the entry of the key: it names the key, a prefix of it, the namespace as `all`, or everything. */
export function invalidationCoversStepKey(data: Record<string, unknown>): boolean {
    const { keys, prefixes } = cacheInvalidationTargets(data);
    return keys.includes(FULL_KEY) || prefixes.some((prefix) => FULL_KEY.startsWith(prefix));
}

const decode = (text: unknown): Buffer | undefined => {
    if (typeof text !== 'string') return undefined;
    const bytes = Buffer.from(text, 'base64');
    return bytes.length === STEP_KEY_BYTES && bytes.toString('base64') === text ? bytes : undefined;
};

/**
 * The key the step cache's entry keys are keyed with (contract 39): 32 random bytes, kept as base64 in the entry `key` of the private namespace
 * `flows.steps-key`, made on first use with `getOrCreate` (so under the cache's lock on a shared store: copies get one key). It is read once per process
 * and kept here; {@link invalidated} drops the kept copy when an event says the entry is gone. The value never leaves this class except as the bytes of the
 * HMAC key: nothing logs, lists or sends it.
 */
export class StepCacheKey {
    private kept?: Buffer;
    private loading?: Promise<Buffer>;
    /** Raised by every drop: a read that started before it does not keep its answer. */
    private epoch = 0;

    /** @param view the private namespace {@link STEP_KEY_NAMESPACE} of the cache; undefined without a cache service. */
    constructor(private readonly view: () => ICliCache | undefined) {}

    /** The key, or undefined without a cache service. Rejects when the cache cannot make or read it. */
    async get(): Promise<Buffer | undefined> {
        if (this.kept) return this.kept;
        const view = this.view();
        if (!view) return undefined;
        if (!this.loading) {
            const epoch = this.epoch;
            const loading: Promise<Buffer> = this.load(view)
                .then((key) => {
                    if (epoch === this.epoch) this.kept = key;
                    return key;
                })
                .finally(() => {
                    if (this.loading === loading) this.loading = undefined;
                });
            this.loading = loading;
        }
        return this.loading;
    }

    private async load(view: ICliCache): Promise<Buffer> {
        const make = () => view.getOrCreate<string>(STEP_KEY_ENTRY, async () => randomBytes(STEP_KEY_BYTES).toString('base64'), { ttl: STEP_KEY_TTL_SECONDS });
        const found = decode(await make());
        if (found) return found;
        // What is stored is not a key (written by something else): it is replaced, never used
        await view.delete(STEP_KEY_ENTRY);
        const made = decode(await make());
        if (!made) throw new Error('the cache did not keep the key of the step cache');
        return made;
    }

    /** Drops the kept copy: the next use reads the store again. */
    drop(): void {
        this.epoch++;
        this.kept = undefined;
    }

    /** What the handler of `cache:invalidated` calls with the event's data: drops the kept copy when the event covers the entry. */
    invalidated(data: Record<string, unknown>): void {
        if (invalidationCoversStepKey(data)) this.drop();
    }
}
