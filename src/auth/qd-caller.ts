import { getQdToolOrigin, getQdCaller as getCaller, runAsQdCaller as runAs } from '@qodalis/server-abstractions';
import type { QdServerAuthContext } from './qd-server-auth';

/**
 * The caller of the CLI request being handled, as the auth provider (e.g. the users plugin) authenticated it:
 * a session, an API token or the host's adapter. Lets host code, such as a processor's services, read the
 * signed-in user without a request object, e.g. for a host command run from a terminal linked with an API token.
 * `tokenId` is set when an API token signed the caller in, so host code can refuse tokens for an operation.
 * Undefined outside an authenticated CLI request (an unprotected server, a background job). Plugins read the
 * same caller with `getQdCaller` from `@qodalis/server-abstractions`.
 */
export function getQdCaller(): QdServerAuthContext | undefined {
    return getCaller<QdServerAuthContext>();
}

/** Runs `fn` with `caller` as the CLI caller ({@link getQdCaller}); used by the server's auth gate. */
export function runAsQdCaller<T>(caller: QdServerAuthContext, fn: () => T): T {
    return runAs(caller, fn);
}

/**
 * `metadata` with `via` / `viaId` from the origin of the ambient caller (a tool call the assistant runs), so every audit entry written during
 * the call says where it came from. A `via` already in `metadata` is kept; without an origin the metadata is returned as it is.
 */
export function withToolOrigin<M extends Record<string, unknown>>(metadata?: M): M | (M & { via?: string; viaId?: string }) | undefined {
    const origin = getQdToolOrigin();
    if (!origin || metadata?.via !== undefined) return metadata;
    return { ...(metadata as M), via: origin.kind, ...(origin.id !== undefined ? { viaId: origin.id } : {}) };
}
