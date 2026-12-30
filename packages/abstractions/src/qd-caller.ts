import { AsyncLocalStorage } from 'node:async_hooks';

/** Where a tool call comes from when it is not a person's own request: the assistant passes `{ kind: 'ai', id: conversationId }`. */
export interface QdToolOrigin {
    kind: string;
    id?: string;
}

/** The signed-in caller of a CLI request (the server's `QdServerAuthContext`). */
export interface QdCaller {
    userId: string;
    userName: string;
    /** Absent for host-authenticated (adapter) callers. */
    sessionId?: string;
    /** Set when the caller authenticated with an API token (no session). */
    tokenId?: string;
    /** Effective permissions (`resource:action`, `*` wildcards). */
    permissions: string[];
    /**
     * Set when a step of a flow run acts (a command or a tool it runs): the plugins that know flows (tasks) treat the call as the flow's: its
     * membership, its name, one more level of depth. `hops` is how deep the run is; `correlationId` is the run's.
     */
    flow?: { id: string; name: string; runId?: string; hops?: number; correlationId?: string };
    /**
     * Set while a tool runs on behalf of something other than the person's own request (the assistant): the audit sink copies it into every
     * entry written during the call as `metadata.via` and `metadata.viaId`.
     */
    origin?: QdToolOrigin;
}

// One store per process, even when the server and a plugin load different copies of this package
const STORE_KEY = Symbol.for('qodalis.server.caller');
const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<QdCaller> | undefined>;
const callerStorage: AsyncLocalStorage<QdCaller> = (holder[STORE_KEY] ??= new AsyncLocalStorage<QdCaller>());

/**
 * The caller of the CLI request being handled, as the auth provider (e.g. the users plugin) authenticated it:
 * a session, an API token or the host's adapter. Lets plugin and host code, such as a processor, read the
 * signed-in user without a request object, e.g. to record who ran a command from the terminal.
 * `tokenId` is set when an API token signed the caller in, so code can refuse tokens for an operation.
 * Undefined outside an authenticated CLI request (an unprotected server, a background job).
 */
export function getQdCaller<T extends QdCaller = QdCaller>(): T | undefined {
    return callerStorage.getStore() as T | undefined;
}

// The origin of a tool call that runs with no caller at all (the assistant on a server with nobody signed in): there is no person to carry it, but
// the audit entries written during the call still say where it came from
const ORIGIN_KEY = Symbol.for('qodalis.server.tool-origin');
const originHolder = globalThis as unknown as Record<symbol, AsyncLocalStorage<QdToolOrigin> | undefined>;
const originStorage: AsyncLocalStorage<QdToolOrigin> = (originHolder[ORIGIN_KEY] ??= new AsyncLocalStorage<QdToolOrigin>());

/** The origin of the running tool call: the caller's, else the one set with {@link runWithQdToolOrigin}. */
export function getQdToolOrigin(): QdToolOrigin | undefined {
    return callerStorage.getStore()?.origin ?? originStorage.getStore();
}

/** Runs `fn` with `origin` as the origin of the tool call and no caller. */
export function runWithQdToolOrigin<R>(origin: QdToolOrigin, fn: () => R): R {
    return originStorage.run(origin, fn);
}

/** Runs `fn` with `caller` as the CLI caller ({@link getQdCaller}); used by the server's auth gate. */
export function runAsQdCaller<R>(caller: QdCaller, fn: () => R): R {
    return callerStorage.run(caller, fn);
}

// The flow identity is a mark on the object, not a field a request or an authentication adapter could send: only the flows engine marks the caller of
// a step. A copy of the object (a spread) loses the mark. One set per process, even when the server and a plugin load different copies of this package.
const FLOW_MARK_KEY = Symbol.for('qodalis.server.flow-callers');
const markHolder = globalThis as unknown as Record<symbol, WeakSet<object> | undefined>;
const flowCallers: WeakSet<object> = (markHolder[FLOW_MARK_KEY] ??= new WeakSet<object>());

/** Marks `caller` as the caller of a step of a flow run (done by the flows engine); returns it. */
export function markFlowCaller<T extends object>(caller: T): T {
    flowCallers.add(caller);
    return caller;
}

/** True only for an object the flows engine marked: a `flow` field alone is not a flow identity. */
export function isFlowCaller(caller: unknown): boolean {
    return !!caller && typeof caller === 'object' && flowCallers.has(caller);
}
