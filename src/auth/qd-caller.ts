import { getQdCaller as getCaller, runAsQdCaller as runAs } from '@qodalis/server-abstractions';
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
