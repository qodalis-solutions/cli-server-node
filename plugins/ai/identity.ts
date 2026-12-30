/**
 * Who a turn runs as (spec section 4.3). A turn outlives the request that started it, so the conversation stores the auth context of the last request
 * the person made on it (`capture`), and every model call and tool call asks `current` for the person as they are now: the permissions of today, or
 * nothing when the identity ended (the session, the token or the access is gone).
 */
import type { QdCaller } from '@qodalis/server-abstractions';

/** The auth context of a request as the server's auth provider makes it (the plugin cannot import the server's own type). */
export interface QdServerAuthContext {
    userId: string;
    userName: string;
    groups?: string[];
    sessionId?: string;
    tokenId?: string;
    permissions: string[];
    serverAccess?: boolean;
}

/** The part of the server's auth provider the identity uses. */
export interface IQdServerAuth {
    readonly protectServer: boolean;
    revalidate?(ctx: QdServerAuthContext): Promise<QdServerAuthContext | undefined>;
}

/** How long the stored context of an identity that cannot be revalidated without a request is used after the person's last request. */
export const UNREVALIDATED_MS = 15 * 60_000;

/** What the conversation stores in `auth`: the context the request had (all of it: permissions, groups, server access, token) and when it was made. */
export interface StoredIdentity {
    context: QdServerAuthContext;
    /** ISO time of the request. */
    at: string;
}

export interface AiIdentityDeps {
    /** The server's auth provider; none: the server is open and everything belongs to the anonymous administrator. */
    auth?: IQdServerAuth;
    /** The context of the server's anonymous administrator. */
    anonymous: () => QdServerAuthContext;
    now: () => Date;
}

/** The callers that stand for nobody signed in (a server that protects nothing): the tools are called with no caller for them, as the open MCP endpoint does. */
const OPEN_CALLERS = new WeakSet<object>();

export class AiIdentity {
    constructor(private readonly deps: AiIdentityDeps) {}

    /** True for the caller of a turn on a server that protects nothing: no person is behind it, whatever its permissions say. */
    static isOpen(caller: object | undefined): boolean {
        return !!caller && OPEN_CALLERS.has(caller);
    }

    /** The identity to store for a request: its context, or the anonymous administrator's on a server without an auth provider. */
    capture(context: QdServerAuthContext | undefined): StoredIdentity {
        return { context: structuredClone(context ?? this.deps.anonymous()), at: this.deps.now().toISOString() };
    }

    /** True when `value` (a conversation's `auth`) is a stored identity. */
    static isStored(value: unknown): value is StoredIdentity {
        return !!value && typeof value === 'object' && typeof (value as StoredIdentity).at === 'string' && typeof (value as StoredIdentity).context === 'object' && (value as StoredIdentity).context !== null;
    }

    /** The person as they are now, or undefined when the identity ended (the turn then stops with `identity_ended`). Nothing here is a request. */
    async current(stored: StoredIdentity): Promise<QdCaller | undefined> {
        const auth = this.deps.auth;
        const context = stored.context;
        // No auth provider, or one that protects nothing (the gate identifies nobody on its routes): open to whoever reaches the server, nothing is
        // checked and no person is behind the turn, so it does not end. A context with a session or a token is a real person even there: asked again
        if (!auth?.protectServer && context.sessionId === undefined && context.tokenId === undefined) {
            const open = structuredClone(context) as unknown as QdCaller;
            OPEN_CALLERS.add(open);
            return open;
        }
        if (!auth) return context as unknown as QdCaller;
        // A host adapter's identity (no session, no token) cannot be asked again without its request, and a provider may have no way to ask at all
        const canAsk = typeof auth.revalidate === 'function' && (context.sessionId !== undefined || context.tokenId !== undefined);
        if (!canAsk) {
            const age = this.deps.now().getTime() - new Date(stored.at).getTime();
            return age <= UNREVALIDATED_MS ? (context as unknown as QdCaller) : undefined;
        }
        const fresh = await auth.revalidate!(context);
        // An account that lost the server access permission is not a person the server serves any more
        if (!fresh || fresh.serverAccess === false) return undefined;
        return fresh as unknown as QdCaller;
    }
}
