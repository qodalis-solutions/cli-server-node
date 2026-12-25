/**
 * Stores that tell the principal cache about every change made through them: a user, group, session or token changed straight on the store
 * (by the plugin's services, or by host code using `users.groupStore`) takes effect at once on this copy, with no event to wait for.
 * Calls to the raw store the host kept a reference to bypass this; the cache time (`principalCacheSeconds`) bounds those.
 */
import type { ICliApiTokenStore, ICliGroupStore, ICliSessionStore, ICliUserStore } from './interfaces';

export interface PrincipalInvalidation {
    (target: { tokenHash?: string; sessionId?: string; userId?: string; tokenId?: string; all?: boolean }): Promise<void>;
}

const PATCHED = Symbol.for('qodalis.users.invalidatingStore');
const PATCHED_METHODS = Symbol.for('qodalis.users.invalidatingStoreMethods');

/**
 * Makes each method of `rules` on `store` itself tell `drop` what it touched after it has finished (succeeded or not). The store keeps its
 * identity (`users.groupStore` is the store the host passed), so every holder of it, host code included, is covered. A store that cannot be
 * patched (frozen) stays as it is: the cache time bounds the delay then.
 */
function invalidating<T extends object>(store: T, rules: Record<string, (args: unknown[]) => Parameters<PrincipalInvalidation>[0]>, drop: () => PrincipalInvalidation | undefined): T {
    const target = store as Record<string | symbol, unknown>;
    // One store may serve several plugin instances (tests, a host that builds twice): each registers its own drop, the methods are patched once
    const drops = (target[PATCHED] ??= new Set<() => PrincipalInvalidation | undefined>()) as Set<() => PrincipalInvalidation | undefined>;
    drops.add(drop);
    const patched = (target[PATCHED_METHODS] ??= new Set<string>()) as Set<string>;
    for (const [name, rule] of Object.entries(rules)) {
        const original = target[name];
        if (typeof original !== 'function' || patched.has(name)) continue;
        try {
            target[name] = async (...args: unknown[]) => {
                try {
                    return await (original as (...a: unknown[]) => unknown).apply(store, args);
                } finally {
                    // also when the call failed half way: dropping too much is safe, too little is not
                    for (const d of [...drops]) await d()?.(rule(args));
                }
            };
            patched.add(name);
        } catch {
            // frozen: left as it is
        }
    }
    return store;
}

export function invalidatingUserStore(store: ICliUserStore, drop: () => PrincipalInvalidation | undefined): ICliUserStore {
    return invalidating(store, { updateUser: ([id]) => ({ userId: String(id) }), deleteUser: ([id]) => ({ userId: String(id) }) }, drop);
}

export function invalidatingGroupStore(store: ICliGroupStore, drop: () => PrincipalInvalidation | undefined): ICliGroupStore {
    // A group's permissions or members are in everyone's principal
    return invalidating(store, { createGroup: () => ({ all: true }), updateGroup: () => ({ all: true }), deleteGroup: () => ({ all: true }) }, drop);
}

export function invalidatingSessionStore(store: ICliSessionStore, drop: () => PrincipalInvalidation | undefined): ICliSessionStore {
    return invalidating(
        store,
        {
            deleteSession: ([hash]) => ({ tokenHash: String(hash) }),
            deleteSessionById: ([id]) => ({ sessionId: String(id) }),
            deleteUserSessions: ([id]) => ({ userId: String(id) }),
            cleanup: () => ({ all: true }),
        },
        drop,
    );
}

export function invalidatingApiTokenStore(store: ICliApiTokenStore, drop: () => PrincipalInvalidation | undefined): ICliApiTokenStore {
    return invalidating(store, { deleteToken: ([id]) => ({ tokenId: String(id) }), deleteUserTokens: ([id]) => ({ userId: String(id) }) }, drop);
}
