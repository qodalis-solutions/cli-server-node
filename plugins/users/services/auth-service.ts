import type { IncomingMessage } from 'http';
import type { Request } from 'express';
import { withCliPermissionAliases, type CliEventAudience, type ICliCache, type ICliEventBus } from '@qodalis/cli-server-abstractions';
import { randomBytes, randomUUID } from 'crypto';
import {
    ICliUserStore,
    ICliSessionStore,
    ICliCredentialStore,
    ICliAuditStore,
    ICliGroupStore,
    ICliApiTokenStore,
} from '../stores/interfaces';
import { InMemoryApiTokenStore } from '../stores/in-memory-api-token-store';
import {
    ApiToken,
    ApiTokenAudience,
    ApiTokenCreateOptions,
    ApiTokenView,
    AuditEntry,
    LoginResult,
    Session,
    SessionMetadata,
    SessionPayload,
    SessionView,
    SignInPolicy,
    User,
    TokenUsageProvider,
    UsersBroadcastFn,
    UsersPermissionCatalog,
} from '../models';
import { HttpError, badRequest, conflict, forbidden, notFound, unauthorized } from '../errors';
import { hashPassword, verifyPasswordHash, dummyVerify } from './password-hasher';
import { LocalPermissionCatalog, USERS_PERMISSION_ENTRIES, UsersPermissions, hasPermission, mergePermissions } from '../permissions';
import { hashToken, sanitize } from '../security';
import { validatePermissions } from './permission-validation';

export const DEFAULT_SESSION_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_LOGIN_ATTEMPTS = 5;
export const DEFAULT_LOCKOUT_MS = 5 * 60 * 1000;
export const DEFAULT_MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 1024;
export const DEFAULT_MAX_SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
export const WS_TICKET_TTL_SECONDS = 30;

export const LOCKED_MESSAGE = 'account locked, try again later';
export const HOST_TOKENS_CREATED_BY_HOST = 'host tokens can only be created by the host application';
export const INVALID_AUDIENCE = 'audience must be cli or host';
export const HOST_TOKENS_NEED_PERMISSIONS = 'host tokens need permissions';
/** Followed by the entry. */
export const NOT_A_HOST_PERMISSION = 'not a host permission: ';
export const EXPIRY_CONFLICT = 'expiresInDays and neverExpires cannot both be set';
export const HOST_TOKENS_CANNOT_USE_CLI_ROUTES = 'forbidden: host tokens cannot use CLI routes';
/** `requireHostToken` (and the public-api guard) refusing a session, an adapter sign-in or a `cli` token. */
export const HOST_TOKEN_REQUIRED = 'forbidden: a host token is required';

/** Prefix of API tokens (`qcli_pat_` + 32 random bytes, base64url without padding). */
export const API_TOKEN_PREFIX = 'qcli_pat_';
export const MAX_API_TOKENS_PER_USER = 20;
export const DEFAULT_API_TOKEN_EXPIRY_DAYS = 90;
export const MAX_API_TOKEN_EXPIRY_DAYS = 365;
/** Seconds a resolved principal (user, permissions) is kept (users setting `principalCacheSeconds`). */
export const DEFAULT_PRINCIPAL_CACHE_SECONDS = 10;
/** The most the setting `principalCacheSeconds` allows: with the memory event transport another copy honours a kicked session this long. */
export const MAX_PRINCIPAL_CACHE_SECONDS = 60;
/** The last-activity write of a session is throttled to once per this interval (a quarter of a short idle timeout at most). */
export const SESSION_ACTIVITY_INTERVAL_MS = 60_000;
/** `lastUsedAt` is written at most once per this interval. */
export const API_TOKEN_LAST_USED_INTERVAL_MS = 60_000;
const API_TOKEN_NAME_RE = /^[A-Za-z0-9._ -]{1,64}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** True when the bearer token is an API token (routed to the token store, not the session store). */
export function isApiToken(token: string): boolean {
    return token.startsWith(API_TOKEN_PREFIX);
}

export interface AuthServiceOptions {
    /** Used to compute effective permissions. Without it users have no permissions. */
    groupStore?: ICliGroupStore;
    sessionTimeoutMs?: number;
    maxLoginAttempts?: number;
    lockoutMs?: number;
    minPasswordLength?: number;
    serverAccessPermission?: string;
    maxSessionLifetimeMs?: number;
    /** Broadcasts `session-kicked` events over the events socket. */
    broadcast?: UsersBroadcastFn;
    /** The server's event bus: `user:*`, `group:*`, `token:*` and `session:*` events are published on it. */
    eventBus?: ICliEventBus;
    /** API token storage (default in-memory). */
    apiTokenStore?: ICliApiTokenStore;
    /** Allow API tokens that never expire (default false). */
    allowNonExpiringTokens?: boolean;
    /** An auth adapter signs users in and they may create API tokens (`apiTokensWithExternalAuth`). */
    apiTokensWithExternalAuth?: boolean;
    /** The host owns the users (published on session payloads as `usersReadOnly`). */
    usersReadOnly?: boolean;
    /** The host owns the groups (published on session payloads as `groupsReadOnly`). */
    groupsReadOnly?: boolean;
}

/**
 * What the principal cache keeps (contract 20.1): who the caller is and what they may do, no more: no token hash, email, address, user agent
 * or profile data. Lives in process memory only.
 */
export interface CachedPrincipal {
    userId: string;
    userName: string;
    groups: string[];
    mustChangePassword: boolean;
    permissions: string[];
    session?: { id: string; createdAt: number; lastActivity: number };
    apiToken?: { id: string; expiresAt: number | null; audience: 'cli' | 'host' };
}

function principalOf(user: User, permissions: string[], source: { session?: Session; apiToken?: ApiToken }): CachedPrincipal {
    return {
        userId: user.id,
        userName: user.name,
        groups: [...(user.groups ?? [])],
        mustChangePassword: !!user.mustChangePassword,
        permissions: [...permissions],
        ...(source.session ? { session: { id: source.session.id, createdAt: source.session.createdAt, lastActivity: source.session.lastActivity } } : {}),
        ...(source.apiToken ? { apiToken: { id: source.apiToken.id, expiresAt: source.apiToken.expiresAt ?? null, audience: tokenAudience(source.apiToken) } } : {}),
    };
}

/** The request context of a principal: the user and the session or token carry only the cached fields (`cached` is true). */
function contextOf(principal: CachedPrincipal, extra: { tokenHash?: string }): AuthContext {
    const user = { id: principal.userId, name: principal.userName, email: '', groups: [...principal.groups], disabled: false, mustChangePassword: principal.mustChangePassword, createdAt: 0, updatedAt: 0 } as User;
    return {
        user,
        permissions: [...principal.permissions],
        cached: true,
        ...(extra.tokenHash ? { tokenHash: extra.tokenHash } : {}),
        ...(principal.session ? { session: { id: principal.session.id, userId: principal.userId, tokenHash: extra.tokenHash ?? '', createdAt: principal.session.createdAt, lastActivity: principal.session.lastActivity } as Session } : {}),
        ...(principal.apiToken ? { apiToken: { id: principal.apiToken.id, userId: principal.userId, name: '', tokenHash: '', createdAt: 0, expiresAt: principal.apiToken.expiresAt, audience: principal.apiToken.audience } as ApiToken } : {}),
    };
}

/** An authenticated request context: the live user plus, for token auth, the session. */
export interface AuthContext {
    user: User;
    permissions: string[];
    /** Absent for external-auth (adapter) requests. */
    session?: Session;
    /** SHA-256 of the bearer token, for session-token-authenticated requests. */
    tokenHash?: string;
    /** The API token, for requests authenticated by an API token (no session). */
    apiToken?: ApiToken;
    /** The context comes from the principal cache: `user`, `session` and `apiToken` hold only the cached fields (`AuthService.fullContext` reads them again). */
    cached?: true;
    /**
     * External-auth (adapter) identities: the request the adapter accepted. Kept on
     * WebSocket tickets so the sockets they open are re-checked by running the adapter
     * again on that request.
     */
    externalRequest?: Request | IncomingMessage;
}

/**
 * Session lifecycle events (consumed by the CLI server to bind open shells to
 * their session): `session-ended` on logout, expiry, revoke, user disabled or
 * deleted (`revoked` for revocations, which also broadcast `session-kicked`);
 * `access-changed` when users, groups or permissions change, and after each
 * expired-session sweep.
 */
export type UsersSessionEvent =
    | { type: 'session-ended'; sessionId: string; userId?: string; reason?: string; revoked?: boolean }
    | { type: 'access-changed'; userId?: string };

/** Audit events that can change someone's effective permissions or account state. */
const ACCESS_CHANGING_EVENT = /^(user_|group_|password_)/;
/** Group-wide changes: they affect every member, not the acting user the entry is logged for. */
const GROUP_WIDE_EVENT = /^group_(created|updated|deleted)$/;

interface LockoutState {
    /** Failed + in-flight attempts (reserved before verification). */
    failures: number;
    lockedUntil: number;
    /** Time of the latest attempt; an unlocked count older than the lockout window expires. */
    lastAttempt: number;
}

/** Lockout map size above which a new entry first sweeps expired ones. */
const LOCKOUT_SWEEP_THRESHOLD = 1000;

interface TicketEntry {
    expiresAt: number;
    userId: string;
    sessionId?: string;
    /** Identity from an API token (no session). */
    apiTokenId?: string;
    /** External-auth (adapter) requests have no stored session: keep the resolved context. */
    adapterContext?: AuthContext;
}

/**
 * Authentication, credentials, sessions and lockout. Sessions reference users
 * by id; the live user is resolved on every request.
 */
export class AuthService {
    /** Read on every use: the `users` config provider changes it (and the four below) at runtime. */
    sessionTimeoutMs: number;
    maxLoginAttempts: number;
    lockoutMs: number;
    minPasswordLength: number;
    /** The permission needed to use the server at all (trimmed; undefined: none), read on every request. */
    get serverAccessPermission(): string | undefined {
        return this._serverAccessPermission;
    }
    set serverAccessPermission(value: string | undefined) {
        this._serverAccessPermission = typeof value === 'string' && value.trim() ? value.trim() : undefined;
    }
    private _serverAccessPermission?: string;
    maxSessionLifetimeMs: number;
    readonly allowNonExpiringTokens: boolean;
    /** Users signed in by the host's auth adapter (no session) may create API tokens. */
    readonly apiTokensWithExternalAuth: boolean;
    readonly apiTokenStore: ICliApiTokenStore;
    /** The host owns the users: user writes answer 501 (`readOnlyUsers`). */
    readonly usersReadOnly: boolean;
    /** The host owns the groups: group writes answer 501 (`readOnlyGroups`). */
    readonly groupsReadOnly: boolean;
    private readonly groupStore?: ICliGroupStore;
    private broadcast?: UsersBroadcastFn;
    private eventBus?: ICliEventBus;
    private tokenUsageProvider?: TokenUsageProvider;
    private signInPolicy?: SignInPolicy;
    private readonly lockouts = new Map<string, LockoutState>();
    private readonly tickets = new Map<string, TicketEntry>();
    private readonly sessionListeners = new Set<(event: UsersSessionEvent) => void>();
    /** The cache of resolved principals (see {@link setCache}): the process-memory view `local`; `principalCacheSeconds` 0 turns it off. */
    private principalCache?: ICliCache;
    private principalOffs: Array<() => void> = [];
    private _principalCacheSeconds = DEFAULT_PRINCIPAL_CACHE_SECONDS;
    /** When a session's activity / a token's use was last written by this copy, so a cache hit writes at most once per interval. */
    private readonly lastTouch = new Map<string, number>();

    /** Seconds a resolved principal is kept, 0 to 60 (0: off). */
    get principalCacheSeconds(): number {
        return this._principalCacheSeconds;
    }

    set principalCacheSeconds(seconds: number) {
        this._principalCacheSeconds = Math.min(MAX_PRINCIPAL_CACHE_SECONDS, Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : DEFAULT_PRINCIPAL_CACHE_SECONDS)));
    }
    /** The plugin's own entries until the server's catalog is handed over (`attachToServer`). */
    private catalog: UsersPermissionCatalog = new LocalPermissionCatalog(USERS_PERMISSION_ENTRIES);

    constructor(
        private readonly userStore: ICliUserStore,
        private readonly sessionStore: ICliSessionStore,
        private readonly credentialStore: ICliCredentialStore,
        private readonly auditStore: ICliAuditStore,
        options: AuthServiceOptions = {},
    ) {
        this.groupStore = options.groupStore;
        this.sessionTimeoutMs = options.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
        this.maxLoginAttempts = options.maxLoginAttempts ?? DEFAULT_MAX_LOGIN_ATTEMPTS;
        this.lockoutMs = options.lockoutMs ?? DEFAULT_LOCKOUT_MS;
        this.minPasswordLength = options.minPasswordLength ?? DEFAULT_MIN_PASSWORD_LENGTH;
        this.serverAccessPermission = options.serverAccessPermission;
        this.maxSessionLifetimeMs = options.maxSessionLifetimeMs ?? DEFAULT_MAX_SESSION_LIFETIME_MS;
        this.broadcast = options.broadcast;
        this.eventBus = options.eventBus;
        this.apiTokenStore = options.apiTokenStore ?? new InMemoryApiTokenStore();
        this.allowNonExpiringTokens = options.allowNonExpiringTokens ?? false;
        this.apiTokensWithExternalAuth = options.apiTokensWithExternalAuth ?? false;
        this.usersReadOnly = options.usersReadOnly ?? false;
        this.groupsReadOnly = options.groupsReadOnly ?? false;
    }

    /**
     * Hands the plugin the server's cache (the namespace `users`). Who a caller is is kept on `cache.local`, the process memory, whatever store
     * is mounted: a shared Redis must never decide a sign-in or a permission (contract 20.1). An entry is `principal:<token hash>`, holds only what
     * a request needs ({@link CachedPrincipal}) for `principalCacheSeconds`, is tagged `user:<id>` and `session:<id>` or `token:<id>`, and is
     * dropped (a) on this copy at once by the changes that end or alter an access (through the plugin's stores and the session events the sockets
     * re-check on) and (b) on every copy by the plugin's own `user:*`, `group:*`, `session:*` and `token:*` events. A group change drops every
     * principal. A value read before an invalidation is not stored after it.
     */
    setCache(cache: ICliCache | undefined): void {
        for (const off of this.principalOffs.splice(0)) off();
        const local = cache?.local;
        this.principalCache = local;
        if (!local) return;
        const one = (prefix: string, id: unknown) => (typeof id === 'string' && id ? [`${prefix}:${id}`] : []);
        this.principalOffs.push(
            local.invalidateOn('user:*', (e) => one('user', e.data.userId)),
            local.invalidateOn('session:*', (e) => [...one('session', e.data.sessionId), ...one('user', e.data.userId)]),
            local.invalidateOn('token:*', (e) => [...one('token', e.data.tokenId), ...one('user', e.data.userId)]),
            // An event naming no user, and a group's permissions or members changing, may touch everyone
            local.invalidatePrefixOn('group:*', () => ['principal:']),
            local.invalidatePrefixOn('user:*', (e) => (typeof e.data.userId === 'string' && e.data.userId ? [] : ['principal:'])),
        );
    }

    private principalKey(tokenHash: string): string {
        return `principal:${tokenHash}`;
    }

    /** A principal from the cache (or made by `resolve` and kept): the cache is off for 0 seconds or without one. */
    private async principalOf(tokenHash: string, resolve: () => Promise<CachedPrincipal>): Promise<{ principal: CachedPrincipal; fromCache: boolean }> {
        const cache = this.principalCache;
        if (!cache || !(this.principalCacheSeconds > 0)) return { principal: await resolve(), fromCache: false };
        let made = false;
        const principal = await cache.getOrCreate<CachedPrincipal>(
            this.principalKey(tokenHash),
            async () => {
                made = true;
                return resolve();
            },
            {
                ttl: this.principalCacheSeconds,
                tagsFrom: (p: CachedPrincipal) => [`user:${p.userId}`, ...(p.session ? [`session:${p.session.id}`] : []), ...(p.apiToken ? [`token:${p.apiToken.id}`] : [])],
            },
        );
        return { principal, fromCache: !made };
    }

    /** Drops cached principals for a change made straight on a store (see `invalidatingStores`): by token hash, session, user, token, or all. */
    async invalidatePrincipals(target: { tokenHash?: string; sessionId?: string; userId?: string; tokenId?: string; all?: boolean }): Promise<void> {
        const cache = this.principalCache;
        if (!cache) return;
        try {
            if (target.all) await cache.deleteByPrefix('principal:');
            if (target.tokenHash) await cache.delete(this.principalKey(target.tokenHash));
            if (target.sessionId) await cache.deleteByTag(`session:${target.sessionId}`);
            if (target.userId) await cache.deleteByTag(`user:${target.userId}`);
            if (target.tokenId) await cache.deleteByTag(`token:${target.tokenId}`);
        } catch (err) {
            console.error('[users] dropping cached principals failed:', err);
        }
    }

    /** Drops the cached principals an event of the session lifecycle touches (before the change is reported done). */
    private async dropPrincipals(event: UsersSessionEvent): Promise<void> {
        const cache = this.principalCache;
        if (!cache) return;
        try {
            if (event.type === 'session-ended') {
                await cache.deleteByTag(`session:${event.sessionId}`);
                if (event.userId) await cache.deleteByTag(`user:${event.userId}`);
            } else if (event.userId) {
                await cache.deleteByTag(`user:${event.userId}`);
            } else {
                await cache.deleteByPrefix('principal:');
            }
        } catch (err) {
            console.error('[users] dropping cached principals failed:', err);
        }
    }

    setBroadcast(fn: UsersBroadcastFn | undefined): void {
        this.broadcast = fn;
    }

    hasBroadcast(): boolean {
        return !!this.broadcast;
    }

    setEventBus(eventBus: ICliEventBus | undefined): void {
        this.eventBus = eventBus;
    }

    hasEventBus(): boolean {
        return !!this.eventBus;
    }

    /** Uses the server's permission catalog (which already holds the plugin's entries). */
    setPermissionCatalog(catalog: UsersPermissionCatalog): void {
        this.catalog = catalog;
    }

    /** The permission catalog served at `GET /permissions` and checked for host tokens. */
    permissionCatalog(): UsersPermissionCatalog {
        return this.catalog;
    }

    /**
     * Publishes a server event on the event bus (none without one: the broadcast
     * function only carries `session-kicked`). Never throws.
     */
    async publishEvent(type: string, data: Record<string, unknown>, audience: CliEventAudience): Promise<void> {
        try {
            await this.eventBus?.publish(type, data, audience);
        } catch (err) {
            console.error(`[users] failed to publish ${type}:`, err);
        }
    }

    /** `session:closed` (audience `sessions:read`); looks the user's name up when not given. */
    private async publishSessionClosed(session: Session, username?: string): Promise<void> {
        if (!this.eventBus) return;
        const name = username ?? (await this.userStore.getUser(session.userId).catch(() => undefined))?.name ?? session.userId;
        await this.publishEvent(
            'session:closed',
            { userId: session.userId, username: name, sessionId: session.id },
            { permission: UsersPermissions.SessionsRead },
        );
    }

    /** `token:created` / `token:revoked`: for `tokens:read` holders and the token's owner. */
    private async publishTokenEvent(type: 'token:created' | 'token:revoked', token: ApiToken, actor?: string): Promise<void> {
        await this.publishEvent(
            type,
            { tokenId: token.id, name: token.name, userId: token.userId, ...(actor ? { actor } : {}) },
            { permission: UsersPermissions.TokensRead, userId: token.userId },
        );
    }

    /** Subscribes to session lifecycle events; returns an unsubscribe function. */
    onSessionEvent(listener: (event: UsersSessionEvent) => void): () => void {
        this.sessionListeners.add(listener);
        return () => this.sessionListeners.delete(listener);
    }

    private async emitSessionEvent(event: UsersSessionEvent): Promise<void> {
        await this.dropPrincipals(event);
        for (const listener of [...this.sessionListeners]) {
            try {
                listener(event);
            } catch (err) {
                console.error('[users] session event listener failed:', err);
            }
        }
    }

    generateToken(): string {
        return randomBytes(32).toString('hex');
    }

    // ---------------------------------------------------------------- audit

    /** Logs an audit entry; string fields are stripped of control characters. */
    async audit(entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: number }): Promise<void> {
        const clean: AuditEntry = {
            timestamp: entry.timestamp ?? Date.now(),
            event: entry.event,
            username: sanitize(entry.username ?? ''),
        };
        if (entry.id !== undefined) clean.id = entry.id;
        if (entry.userId !== undefined) clean.userId = entry.userId;
        if (entry.details !== undefined) clean.details = sanitize(entry.details, 1024);
        if (entry.actor !== undefined) clean.actor = sanitize(entry.actor);
        if (entry.actorId !== undefined) clean.actorId = entry.actorId;
        if (entry.target !== undefined) clean.target = sanitize(entry.target, 256);
        if (entry.properties !== undefined) clean.properties = { ...entry.properties };
        if (entry.metadata !== undefined) {
            const metadata = Object.fromEntries(Object.entries(entry.metadata).filter(([, v]) => v !== undefined));
            if (Object.keys(metadata).length > 0) clean.metadata = metadata;
        }
        await this.auditStore.log(clean);
        if (ACCESS_CHANGING_EVENT.test(clean.event)) {
            await this.emitSessionEvent({ type: 'access-changed', userId: GROUP_WIDE_EVENT.test(clean.event) ? undefined : clean.userId });
        }
    }

    // ---------------------------------------------------------- credentials

    /** Throws 400 when the password does not satisfy the policy. */
    validatePassword(password: unknown): asserts password is string {
        if (typeof password !== 'string' || password.length === 0) {
            throw badRequest('password is required');
        }
        if (password.length < this.minPasswordLength) {
            throw badRequest(`password must be at least ${this.minPasswordLength} characters`);
        }
        if (password.length > MAX_PASSWORD_LENGTH) {
            throw badRequest(`password must be at most ${MAX_PASSWORD_LENGTH} characters`);
        }
    }

    async setPassword(userId: string, password: string): Promise<void> {
        const { hash, salt } = await hashPassword(password);
        await this.credentialStore.setPassword(userId, hash, salt);
    }

    async verifyPassword(userId: string, password: string): Promise<boolean> {
        const creds = await this.credentialStore.getCredentials(userId);
        if (!creds || typeof password !== 'string') {
            return false;
        }
        return verifyPasswordHash(password, creds.passwordHash, creds.salt);
    }

    async deleteCredentials(userId: string): Promise<void> {
        await this.credentialStore.deleteCredentials(userId);
        this.clearLockout(userId);
    }

    // -------------------------------------------------------------- lockout

    private static userKey(userId: string): string {
        return `id:${userId}`;
    }

    private static nameKey(name: string): string {
        return `name:${name.toLowerCase()}`;
    }

    isLocked(userId: string): boolean {
        return this.isKeyLocked(AuthService.userKey(userId));
    }

    private isKeyLocked(key: string): boolean {
        const state = this.lockouts.get(key);
        if (!state) return false;
        if (this.isLockoutExpired(state, Date.now())) {
            this.lockouts.delete(key);
            return false;
        }
        return state.lockedUntil !== 0;
    }

    /**
     * A lock is over once `lockedUntil` passed; an unlocked failure count expires
     * once its latest attempt is older than the lockout window (failures only add
     * up while each one follows the previous within the window).
     */
    private isLockoutExpired(state: LockoutState, now: number): boolean {
        return state.lockedUntil !== 0 ? now >= state.lockedUntil : now - state.lastAttempt >= this.lockoutMs;
    }

    /** Drops expired lockout entries (run periodically and when the map grows large). */
    sweepLockouts(): void {
        const now = Date.now();
        for (const [key, state] of this.lockouts) {
            if (this.isLockoutExpired(state, now)) this.lockouts.delete(key);
        }
    }

    /** Clears the lockout of a user (admin password reset, deletion). */
    clearLockout(userId: string): void {
        this.lockouts.delete(AuthService.userKey(userId));
    }

    /**
     * Synchronously reserves an attempt before the (slow) PBKDF2 check, so
     * concurrent requests can never exceed `maxLoginAttempts`. Throws 429 when
     * the key is locked or every remaining attempt is already in flight.
     */
    private reserveAttempt(key: string): void {
        const now = Date.now();
        let state = this.lockouts.get(key);
        if (state && this.isLockoutExpired(state, now)) {
            this.lockouts.delete(key);
            state = undefined;
        }
        if (!state) {
            if (this.lockouts.size >= LOCKOUT_SWEEP_THRESHOLD) this.sweepLockouts();
            state = { failures: 0, lockedUntil: 0, lastAttempt: now };
            this.lockouts.set(key, state);
        }
        if (state.lockedUntil > now || state.failures >= this.maxLoginAttempts) {
            throw new HttpError(429, LOCKED_MESSAGE);
        }
        state.failures += 1;
        state.lastAttempt = now;
    }

    private attemptFailed(key: string): void {
        const now = Date.now();
        const state = this.lockouts.get(key) ?? { failures: 1, lockedUntil: 0, lastAttempt: now };
        state.lastAttempt = now;
        if (state.failures >= this.maxLoginAttempts && state.lockedUntil === 0) {
            state.lockedUntil = now + this.lockoutMs;
        }
        this.lockouts.set(key, state);
    }

    private attemptSucceeded(key: string): void {
        this.lockouts.delete(key);
    }

    /**
     * Verifies a password with lockout: reserves the attempt first (429 while
     * locked), resets on success, audits `login_failed` on mismatch. Unknown
     * users (`user` undefined) are tracked by the attempted name and run a
     * dummy PBKDF2 so timing does not reveal whether the account exists.
     */
    async verifyPasswordWithLockout(
        user: User | undefined,
        password: string,
        context: { attemptedName?: string; actor?: string; actorId?: string; remoteAddress?: string; details?: string } = {},
    ): Promise<boolean> {
        const attempted = sanitize(context.attemptedName ?? user?.name ?? '', 64);
        const key = user ? AuthService.userKey(user.id) : AuthService.nameKey(attempted);
        try {
            this.reserveAttempt(key);
        } catch (err) {
            await this.audit({
                event: 'login_failed',
                username: user?.name ?? attempted,
                userId: user?.id,
                actor: context.actor,
                actorId: context.actorId,
                details: 'Account locked',
                metadata: { remoteAddress: context.remoteAddress },
            });
            throw err;
        }

        const valid = user ? await this.verifyPassword(user.id, password) : await dummyVerify(password);
        if (valid) {
            this.attemptSucceeded(key);
            return true;
        }
        this.attemptFailed(key);
        await this.audit({
            event: 'login_failed',
            username: user?.name ?? attempted,
            userId: user?.id,
            actor: context.actor,
            actorId: context.actorId,
            details: user ? context.details ?? 'Wrong password' : 'User not found',
            metadata: { remoteAddress: context.remoteAddress },
        });
        return false;
    }

    // ---------------------------------------------------------------- users

    /** Resolves a user by id, name or email (case-insensitive). */
    async findUser(idNameOrEmail: string): Promise<User | undefined> {
        const user = await this.userStore.getUser(idNameOrEmail);
        if (user) {
            return user;
        }
        const lower = idNameOrEmail.toLowerCase();
        return (await this.userStore.getUsers()).find((u) => u.email?.toLowerCase() === lower);
    }

    /** Union of the permissions of the user's groups (group names are case-insensitive). */
    async getEffectivePermissions(user: User): Promise<string[]> {
        if (!this.groupStore) {
            return [];
        }
        const lists: string[][] = [];
        for (const name of user.groups ?? []) {
            const group = await this.groupStore.getGroup(name);
            if (group) {
                lists.push(group.permissions ?? []);
            }
        }
        // A permission granted under its old name is listed under the new one too (`dashboard:install` -> `console:install`)
        return withCliPermissionAliases(mergePermissions(...lists));
    }

    // -------------------------------------------------------------- sessions

    async login(username: string, password: string, metadata: SessionMetadata = {}): Promise<LoginResult> {
        const user = await this.findUser(username);
        const valid = await this.verifyPasswordWithLockout(user, password, {
            attemptedName: username,
            remoteAddress: metadata.remoteAddress,
        });
        if (!user || !valid) {
            throw unauthorized('invalid credentials');
        }

        // After the password is verified, so a refusal never tells a stranger who exists
        const refusal = await this.signInPolicy?.(user, 'password');
        if (refusal) {
            await this.audit({
                event: 'login_failed',
                username: user.name,
                userId: user.id,
                details: refusal.message,
                metadata: { remoteAddress: metadata.remoteAddress },
            });
            throw new HttpError(refusal.status ?? 403, refusal.message, refusal.code);
        }

        return this.openSession(user, metadata, 'Login successful');
    }

    /**
     * The session a password login creates, for a sign-in that proved the identity another way (the identity
     * plugin's providers): the same lifetime, metadata, events and `lastLoginAt`; 404 for an unknown user and 403
     * `account disabled` for a disabled one. Audits `login` with `details`.
     */
    async createSessionFor(userId: string, metadata: SessionMetadata = {}, details = 'Login successful'): Promise<LoginResult> {
        const user = await this.userStore.getUser(userId);
        if (!user || user.id !== userId) {
            throw notFound('user not found');
        }
        return this.openSession(user, metadata, details);
    }

    /** True when the user has a password (a user created by an external sign-in has none). */
    async hasPassword(userId: string): Promise<boolean> {
        return (await this.credentialStore.getCredentials(userId)) !== undefined;
    }

    /** Sets (or, with undefined, removes) the policy applied to password sign-ins (`login`). */
    setSignInPolicy(policy: SignInPolicy | undefined): void {
        this.signInPolicy = policy;
    }

    private async openSession(user: User, metadata: SessionMetadata, details: string): Promise<LoginResult> {
        if (user.disabled) {
            await this.audit({
                event: 'login_failed',
                username: user.name,
                userId: user.id,
                details: 'Account disabled',
                metadata: { remoteAddress: metadata.remoteAddress },
            });
            throw new HttpError(403, 'account disabled');
        }

        const liveUser = await this.userStore.updateUser(user.id, { lastLoginAt: Date.now() });

        const token = this.generateToken();
        const session = await this.sessionStore.createSession(user.id, hashToken(token), metadata);

        await this.audit({
            event: 'login',
            username: user.name,
            userId: user.id,
            details,
            metadata: { remoteAddress: metadata.remoteAddress, sessionId: session.id },
        });
        await this.publishEvent(
            'session:opened',
            { userId: user.id, username: user.name, sessionId: session.id },
            { permission: UsersPermissions.SessionsRead },
        );

        const permissions = await this.getEffectivePermissions(liveUser);
        return { token, session: this.toSessionPayload(session, liveUser, permissions) };
    }

    /** Ends the session identified by the token hash. */
    async logout(tokenHash: string): Promise<void> {
        const session = await this.sessionStore.getSession(tokenHash);
        await this.sessionStore.deleteSession(tokenHash);
        if (!session) {
            return;
        }
        await this.emitSessionEvent({ type: 'session-ended', sessionId: session.id, userId: session.userId, reason: 'logout' });
        const user = await this.userStore.getUser(session.userId);
        await this.audit({
            event: 'logout',
            username: user?.name ?? session.userId,
            userId: session.userId,
            details: 'User logged out',
            metadata: { sessionId: session.id },
        });
        await this.publishSessionClosed(session, user?.name);
    }

    /** `min(lastActivity + idle timeout, createdAt + absolute lifetime)`. */
    expiresAt(session: Session): number {
        return Math.min(session.lastActivity + this.sessionTimeoutMs, session.createdAt + this.maxSessionLifetimeMs);
    }

    private isExpired(session: Session, now = Date.now()): boolean {
        return now > this.expiresAt(session);
    }

    /** Validates a stored session: expiry (deleted, 401) and live user (missing/disabled → 401). */
    private async validateSession(session: Session): Promise<{ user: User; permissions: string[] }> {
        if (this.isExpired(session)) {
            await this.sessionStore.deleteSession(session.tokenHash);
            await this.emitSessionEvent({ type: 'session-ended', sessionId: session.id, userId: session.userId, reason: 'session expired' });
            await this.publishSessionClosed(session);
            throw unauthorized('session expired');
        }
        const user = await this.userStore.getUser(session.userId);
        if (!user || user.id !== session.userId || user.disabled) {
            await this.sessionStore.deleteSession(session.tokenHash);
            await this.emitSessionEvent({ type: 'session-ended', sessionId: session.id, userId: session.userId, reason: 'user unavailable' });
            await this.publishSessionClosed(session, user?.name);
            throw unauthorized('invalid or expired token');
        }
        return { user, permissions: await this.getEffectivePermissions(user) };
    }

    /**
     * Resolves a bearer token: checks idle/absolute expiry (expired → deleted,
     * 401), resolves the live user (missing/disabled → 401) and slides
     * `lastActivity`.
     */
    async authenticateToken(token: string): Promise<AuthContext> {
        if (isApiToken(token)) {
            return this.authenticateApiToken(token);
        }
        const tokenHash = hashToken(token);
        // A request that read the stores itself has the whole user and session; one served from the cache has the cached fields
        let full: AuthContext | undefined;
        const resolve = async (): Promise<CachedPrincipal> => {
            const session = await this.sessionStore.getSession(tokenHash);
            if (!session) {
                throw unauthorized('invalid or expired token');
            }
            const { user, permissions } = await this.validateSession(session);
            await this.slideActivity(session, tokenHash);
            full = { user, permissions, session, tokenHash };
            return principalOf(user, permissions, { session });
        };
        const { principal, fromCache } = await this.principalOf(tokenHash, resolve);
        if (!fromCache && full) return full;
        if (fromCache) {
            const snapshot = principal.session!;
            // The idle and absolute limits are checked on every request with the live settings
            if (this.isExpired(snapshot as Session)) {
                await this.principalCache?.delete(this.principalKey(tokenHash));
                const again = await resolve();
                return full ?? contextOf(again, { tokenHash });
            }
            await this.touchSessionOnHit(snapshot, tokenHash);
        }
        return contextOf(principal, { tokenHash });
    }

    /** A cache hit slides the session's activity at most once per interval (the interval of a quarter of a short idle timeout at most). */
    private async touchSessionOnHit(snapshot: { id: string; lastActivity: number }, tokenHash: string): Promise<void> {
        const now = Date.now();
        const interval = Math.min(SESSION_ACTIVITY_INTERVAL_MS, Math.floor(this.sessionTimeoutMs / 4));
        const key = `s:${snapshot.id}`;
        if (now - (this.lastTouch.get(key) ?? snapshot.lastActivity) < interval) return;
        this.rememberTouch(key, now);
        await this.sessionStore.updateLastActivity(tokenHash);
    }

    private rememberTouch(key: string, at: number): void {
        if (this.lastTouch.size > 10_000) this.lastTouch.clear();
        this.lastTouch.set(key, at);
    }

    /** Slides a session's `lastActivity`, writing it at most once per interval (a quarter of a short idle timeout). True when it wrote. */
    private async slideActivity(session: Session, tokenHash: string): Promise<boolean> {
        const now = Date.now();
        const interval = Math.min(SESSION_ACTIVITY_INTERVAL_MS, Math.floor(this.sessionTimeoutMs / 4));
        if (now - session.lastActivity < interval) return false;
        await this.sessionStore.updateLastActivity(tokenHash);
        session.lastActivity = now;
        this.rememberTouch(`s:${session.id}`, now);
        return true;
    }

    /** A cached context with the user and session read from the stores again (the routes that show the whole user or the session's times). */
    async fullContext(ctx: AuthContext): Promise<AuthContext> {
        if (!ctx.cached) return ctx;
        const user = await this.userStore.getUser(ctx.user.id);
        const session = ctx.session ? await this.sessionStore.getSessionById(ctx.session.id) : undefined;
        if (!user || (ctx.session && !session)) throw unauthorized('invalid or expired token');
        return { ...ctx, user, ...(session ? { session } : {}), cached: undefined };
    }

    // ----------------------------------------------------------- api tokens

    /** Effective permissions of a token: the user's, narrowed to the scope entries the user still holds. */
    static scopePermissions(userPermissions: string[], scope: string[] | undefined): string[] {
        if (!scope) return userPermissions;
        return withCliPermissionAliases(scope.filter((p) => hasPermission(userPermissions, p)));
    }

    /** True once the token's `expiresAt` passed (null: never expires). */
    static isTokenExpired(token: ApiToken, now = Date.now()): boolean {
        return token.expiresAt !== null && token.expiresAt !== undefined && now >= token.expiresAt;
    }

    /** Validates a stored token: not expired, live user enabled (401 otherwise). */
    private async validateApiToken(token: ApiToken): Promise<AuthContext> {
        if (AuthService.isTokenExpired(token)) {
            throw unauthorized('invalid or expired token');
        }
        const user = await this.userStore.getUser(token.userId);
        if (!user || user.id !== token.userId || user.disabled) {
            throw unauthorized('invalid or expired token');
        }
        const permissions = AuthService.scopePermissions(await this.getEffectivePermissions(user), token.permissions);
        return { user, permissions, apiToken: token };
    }

    /** Resolves an API bearer token (missing/expired/user unavailable → 401) and records its use. */
    async authenticateApiToken(token: string): Promise<AuthContext> {
        const hash = hashToken(token);
        let full: AuthContext | undefined;
        const resolve = async (): Promise<CachedPrincipal> => {
            const stored = await this.apiTokenStore.getTokenByHash(hash);
            if (!stored) {
                throw unauthorized('invalid or expired token');
            }
            const ctx = await this.validateApiToken(stored);
            await this.recordUse(stored);
            full = ctx;
            return principalOf(ctx.user, ctx.permissions, { apiToken: stored });
        };
        const { principal, fromCache } = await this.principalOf(hash, resolve);
        if (!fromCache && full) return full;
        if (fromCache) {
            const snapshot = principal.apiToken!;
            if (snapshot.expiresAt !== null && Date.now() >= snapshot.expiresAt) {
                await this.principalCache?.delete(this.principalKey(hash));
                const again = await resolve();
                return full ?? contextOf(again, {});
            }
            const now = Date.now();
            const key = `t:${snapshot.id}`;
            if (now - (this.lastTouch.get(key) ?? 0) >= API_TOKEN_LAST_USED_INTERVAL_MS) {
                this.rememberTouch(key, now);
                await this.apiTokenStore.updateLastUsed(snapshot.id, now);
            }
        }
        return contextOf(principal, {});
    }

    /** `lastUsedAt` of a token, written at most once per interval. True when it wrote. */
    private async recordUse(stored: ApiToken): Promise<boolean> {
        const now = Date.now();
        if (stored.lastUsedAt === undefined || stored.lastUsedAt === null || now - stored.lastUsedAt >= API_TOKEN_LAST_USED_INTERVAL_MS) {
            await this.apiTokenStore.updateLastUsed(stored.id, now);
            stored.lastUsedAt = now;
            this.rememberTouch(`t:${stored.id}`, now);
            return true;
        }
        return false;
    }

    /** Re-validates a token identity (long-lived sockets); undefined when revoked, expired or the user is unavailable. */
    async revalidateApiToken(userId: string, apiTokenId: string): Promise<AuthContext | undefined> {
        const token = await this.apiTokenStore.getToken(apiTokenId);
        if (!token || token.userId !== userId) return undefined;
        try {
            return await this.validateApiToken(token);
        } catch {
            return undefined;
        }
    }

    toApiTokenView(token: ApiToken, userName: string): ApiTokenView {
        const view: ApiTokenView = {
            id: token.id,
            name: token.name,
            userId: token.userId,
            userName,
            createdAt: token.createdAt,
            expiresAt: token.expiresAt ?? null,
            lastUsedAt: token.lastUsedAt ?? null,
            audience: tokenAudience(token),
        };
        if (token.permissions) view.permissions = [...token.permissions];
        return view;
    }

    /** Registers (or, with null, removes) the provider of `usage` on token views. */
    setTokenUsageProvider(provider: TokenUsageProvider | null): void {
        this.tokenUsageProvider = provider ?? undefined;
    }

    /**
     * Adds `usage` (last) to the views, with one provider call for every id; the views
     * unchanged without a provider. A provider failure is logged and the views are
     * returned without `usage`.
     */
    async withTokenUsage(views: ApiTokenView[]): Promise<ApiTokenView[]> {
        const provider = this.tokenUsageProvider;
        if (!provider || views.length === 0) return views;
        let usage: Record<string, ApiTokenView['usage']>;
        try {
            usage = (await provider(views.map((v) => v.id))) ?? {};
        } catch (err) {
            console.error('[users] token usage provider failed:', err);
            return views;
        }
        for (const view of views) {
            const u = Object.prototype.hasOwnProperty.call(usage, view.id) ? usage[view.id] : undefined;
            if (u) view.usage = u;
        }
        return views;
    }

    /** Tokens of `userId`, or every token when omitted, oldest first. */
    async listApiTokens(userId?: string): Promise<ApiToken[]> {
        const tokens = await this.apiTokenStore.getTokens(userId);
        return tokens.sort((a, b) => a.createdAt - b.createdAt);
    }

    /**
     * Creates an API token for the caller (a session, or a user signed in by the
     * auth adapter with `apiTokensWithExternalAuth`; 501 otherwise) through
     * {@link createApiTokenFor}, with the `cli` audience (body `audience` absent or
     * `cli`; `host` and anything else → 400) and the caller's permissions as the
     * grantable ones. `expiresInDays: null` asks for a token that never expires.
     */
    async createApiToken(ctx: AuthContext, body: Record<string, unknown>): Promise<{ token: string; apiToken: ApiToken }> {
        if (ctx.apiToken) {
            throw forbidden('forbidden: API tokens cannot create tokens');
        }
        // Adapter users have no session: they create tokens only with `apiTokensWithExternalAuth`
        if (!ctx.session && !this.apiTokensWithExternalAuth) {
            throw new HttpError(501, 'Authentication is managed by the host application');
        }
        if ('audience' in body && body.audience !== 'cli') {
            throw badRequest(body.audience === 'host' ? HOST_TOKENS_CREATED_BY_HOST : INVALID_AUDIENCE);
        }
        const options: ApiTokenCreateOptions = {
            name: body.name as string,
            ...(body.expiresInDays === null ? { neverExpires: true } : body.expiresInDays !== undefined ? { expiresInDays: body.expiresInDays as number } : {}),
            permissions: body.permissions as string[] | null | undefined,
            audience: 'cli',
        };
        return this.createApiTokenFor(ctx.user, ctx.permissions, options, { name: ctx.user.name, id: ctx.user.id });
    }

    /**
     * Creates a token for `owner` (the shared path of `POST /tokens` and
     * `usersPlugin.apiTokens.create`; the caller checked who may create it). In order:
     * the name (400), the expiry (1-365 days, default 90; `neverExpires` only with
     * `allowNonExpiringTokens`, never with `expiresInDays`; 400), the permissions'
     * syntax (400), for `host` tokens that permissions are given and each is a
     * `host`-surface catalog entry (400, stored with the catalog's spelling), that
     * `grantable` covers each entry (403), then duplicate names (409) and the
     * 20-token limit (400), both audiences counted together.
     */
    async createApiTokenFor(
        owner: User,
        grantable: string[],
        options: ApiTokenCreateOptions,
        actor: { name: string; id?: string },
    ): Promise<{ token: string; apiToken: ApiToken }> {
        const audience: ApiTokenAudience = options.audience ?? 'cli';
        const name = options.name;
        if (typeof name !== 'string' || !API_TOKEN_NAME_RE.test(name)) {
            throw badRequest('name must be 1-64 characters of [A-Za-z0-9._ -]');
        }

        let expiresAt: number | null;
        const now = Date.now();
        const days: unknown = options.expiresInDays;
        if (options.neverExpires === true) {
            if (days !== undefined && days !== null) {
                throw badRequest(EXPIRY_CONFLICT);
            }
            if (!this.allowNonExpiringTokens) {
                throw badRequest('non-expiring tokens are not allowed');
            }
            expiresAt = null;
        } else if (days === undefined || days === null) {
            expiresAt = now + DEFAULT_API_TOKEN_EXPIRY_DAYS * DAY_MS;
        } else if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_API_TOKEN_EXPIRY_DAYS) {
            throw badRequest(`expiresInDays must be an integer between 1 and ${MAX_API_TOKEN_EXPIRY_DAYS}`);
        } else {
            expiresAt = now + days * DAY_MS;
        }

        let permissions: string[] | undefined;
        if (options.permissions !== undefined && options.permissions !== null) {
            const value: unknown = options.permissions;
            if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.length === 0)) {
                throw badRequest('permissions must be an array of strings');
            }
            permissions = mergePermissions(validatePermissions(value as string[]));
        }
        if (audience === 'host') {
            if (!permissions || permissions.length === 0) {
                throw badRequest(HOST_TOKENS_NEED_PERMISSIONS);
            }
            // Only the host's own catalog entries, exactly (wildcards never match one)
            permissions = mergePermissions(
                permissions.map((p) => {
                    const entry = this.catalog.find(p);
                    if (!entry || entry.surface !== 'host') {
                        throw badRequest(`${NOT_A_HOST_PERMISSION}${p}`);
                    }
                    return entry.name;
                }),
            );
        }
        for (const p of permissions ?? []) {
            if (!hasPermission(grantable, p)) {
                throw forbidden(`forbidden: cannot grant ${p}`);
            }
        }

        const existing = await this.apiTokenStore.getTokens(owner.id);
        if (existing.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
            throw conflict(`token '${name}' already exists`);
        }
        if (existing.filter((t) => !AuthService.isTokenExpired(t, now)).length >= MAX_API_TOKENS_PER_USER) {
            throw badRequest(`a user may have at most ${MAX_API_TOKENS_PER_USER} tokens`);
        }

        const token = API_TOKEN_PREFIX + randomBytes(32).toString('base64url');
        const apiToken = await this.apiTokenStore.createToken({
            id: randomUUID(),
            userId: owner.id,
            name,
            tokenHash: hashToken(token),
            createdAt: now,
            expiresAt,
            audience,
            ...(permissions ? { permissions } : {}),
        });
        await this.audit({
            event: 'token_created',
            username: owner.name,
            userId: owner.id,
            actor: actor.name,
            actorId: actor.id,
            details: `${apiToken.name} (${apiToken.id})`,
            metadata: { tokenId: apiToken.id, tokenName: apiToken.name },
        });
        await this.publishTokenEvent('token:created', apiToken, actor.name);
        return { token, apiToken };
    }

    /**
     * Revokes a token: the owner, or a caller holding `tokens:revoke`. Unknown
     * tokens and other users' tokens without the permission → 404.
     */
    async revokeApiToken(ctx: AuthContext, id: string, canRevokeAny: boolean): Promise<void> {
        const token = await this.apiTokenStore.getToken(id);
        if (!token || (token.userId !== ctx.user.id && !canRevokeAny)) {
            throw notFound('token not found');
        }
        const ownerName = token.userId === ctx.user.id ? ctx.user.name : (await this.userStore.getUser(token.userId))?.name ?? token.userId;
        await this.revokeApiTokenCore(token, ownerName, { name: ctx.user.name, id: ctx.user.id });
    }

    /** Deletes a token, audits `token_revoked`, publishes `token:revoked` and closes its sockets. */
    async revokeApiTokenCore(token: ApiToken, ownerName: string, actor: { name: string; id?: string }): Promise<void> {
        await this.apiTokenStore.deleteToken(token.id);
        await this.audit({
            event: 'token_revoked',
            username: ownerName,
            userId: token.userId,
            actor: actor.name,
            actorId: actor.id,
            details: `${token.name} (${token.id})`,
            metadata: { tokenId: token.id, tokenName: token.name },
        });
        await this.publishTokenEvent('token:revoked', token, actor.name);
        // Sockets opened with this token re-check their identity and close.
        await this.emitSessionEvent({ type: 'access-changed', userId: token.userId });
    }

    /** Deletes every token of a user (user deletion); `token:revoked` for each. */
    async deleteUserTokens(userId: string, actor?: string): Promise<void> {
        const tokens = this.eventBus ? await this.apiTokenStore.getTokens(userId) : [];
        await this.apiTokenStore.deleteUserTokens(userId);
        await this.emitSessionEvent({ type: 'access-changed', userId });
        for (const token of tokens) {
            await this.publishTokenEvent('token:revoked', token, actor);
        }
    }

    // --------------------------------------------------------- ws tickets

    /** Issues a single-use WebSocket ticket bound to the caller's session (30 s). */
    issueTicket(ctx: AuthContext): { ticket: string; expiresIn: number } {
        this.sweepTickets();
        const ticket = randomBytes(32).toString('hex');
        this.tickets.set(hashToken(ticket), {
            expiresAt: Date.now() + WS_TICKET_TTL_SECONDS * 1000,
            userId: ctx.user.id,
            sessionId: ctx.session?.id,
            apiTokenId: ctx.apiToken?.id,
            adapterContext: ctx.session || ctx.apiToken ? undefined : ctx,
        });
        return { ticket, expiresIn: WS_TICKET_TTL_SECONDS };
    }

    /**
     * Consumes a ticket (single use). Returns the live context, or undefined when
     * invalid/expired. Throws 403 `password change required` when the user must
     * change their password first.
     */
    async consumeTicket(ticket: string): Promise<AuthContext | undefined> {
        if (typeof ticket !== 'string' || ticket.length === 0) return undefined;
        const key = hashToken(ticket);
        const entry = this.tickets.get(key);
        this.tickets.delete(key);
        if (!entry || Date.now() > entry.expiresAt) return undefined;

        if (entry.apiTokenId) {
            const fresh = await this.revalidateApiToken(entry.userId, entry.apiTokenId);
            if (!fresh) return undefined;
            if (fresh.user.mustChangePassword) {
                throw new HttpError(403, 'password change required');
            }
            return fresh;
        }
        if (!entry.sessionId) {
            return entry.adapterContext;
        }
        const session = await this.sessionStore.getSessionById(entry.sessionId);
        if (!session || session.userId !== entry.userId) return undefined;
        let validated: { user: User; permissions: string[] };
        try {
            validated = await this.validateSession(session);
        } catch {
            return undefined;
        }
        if (validated.user.mustChangePassword) {
            throw new HttpError(403, 'password change required');
        }
        return { ...validated, session, tokenHash: session.tokenHash };
    }

    /**
     * Re-validates an identity without sliding the session (used by long-lived
     * sockets such as the shell): the session still exists and is not expired,
     * the user exists, is enabled and has no pending password change. Adapter
     * identities (no session) only re-check the user. Undefined when ended.
     */
    async revalidate(userId: string, sessionId?: string, apiTokenId?: string): Promise<AuthContext | undefined> {
        if (apiTokenId) {
            const fresh = await this.revalidateApiToken(userId, apiTokenId);
            return fresh && !fresh.user.mustChangePassword ? fresh : undefined;
        }
        if (sessionId) {
            const session = await this.sessionStore.getSessionById(sessionId);
            if (!session || session.userId !== userId) return undefined;
            try {
                const { user, permissions } = await this.validateSession(session);
                if (user.mustChangePassword) return undefined;
                return { user, permissions, session, tokenHash: session.tokenHash };
            } catch {
                return undefined;
            }
        }
        const user = await this.userStore.getUser(userId);
        if (!user || user.id !== userId || user.disabled || user.mustChangePassword) return undefined;
        return { user, permissions: await this.getEffectivePermissions(user) };
    }

    /** Slides the idle expiry of a session (activity on a long-lived socket). */
    async touchSession(sessionId: string): Promise<void> {
        const session = await this.sessionStore.getSessionById(sessionId);
        if (session && !this.isExpired(session)) {
            await this.sessionStore.updateLastActivity(session.tokenHash);
        }
    }

    private sweepTickets(): void {
        const now = Date.now();
        for (const [k, v] of this.tickets) {
            if (now > v.expiresAt) this.tickets.delete(k);
        }
    }

    toSessionPayload(session: Session, user: User, permissions: string[]): SessionPayload {
        return {
            id: session.id,
            user: toUserJson(user),
            permissions,
            loginTime: session.createdAt,
            lastActivity: session.lastActivity,
            expiresAt: this.expiresAt(session),
            usersReadOnly: this.usersReadOnly,
            groupsReadOnly: this.groupsReadOnly,
        };
    }

    toSessionView(session: Session, userName: string, currentSessionId?: string): SessionView {
        const view: SessionView = {
            id: session.id,
            userId: session.userId,
            userName,
            createdAt: session.createdAt,
            lastActivity: session.lastActivity,
            expiresAt: this.expiresAt(session),
            metadata: {
                ...(session.metadata?.userAgent !== undefined ? { userAgent: session.metadata.userAgent } : {}),
                ...(session.metadata?.remoteAddress !== undefined ? { remoteAddress: session.metadata.remoteAddress } : {}),
            },
        };
        if (currentSessionId !== undefined) {
            view.current = session.id === currentSessionId;
        }
        return view;
    }

    /** Lists non-expired sessions (expired ones are removed). */
    async listSessions(): Promise<Session[]> {
        const now = Date.now();
        const sessions = await this.sessionStore.getActiveSessions();
        const live: Session[] = [];
        for (const s of sessions) {
            if (this.isExpired(s, now)) {
                await this.sessionStore.deleteSession(s.tokenHash);
                await this.emitSessionEvent({ type: 'session-ended', sessionId: s.id, userId: s.userId, reason: 'session expired' });
                await this.publishSessionClosed(s);
            } else {
                live.push(s);
            }
        }
        return live;
    }

    async getSessionById(id: string): Promise<Session | undefined> {
        return this.sessionStore.getSessionById(id);
    }

    /** Deletes a session, audits `session_revoked` and broadcasts `session-kicked`. */
    async revokeSession(session: Session, reason: string, actor?: string, userName?: string, actorId?: string): Promise<void> {
        await this.sessionStore.deleteSessionById(session.id);
        await this.emitSessionEvent({ type: 'session-ended', sessionId: session.id, userId: session.userId, reason, revoked: true });
        const name = userName ?? (await this.userStore.getUser(session.userId))?.name ?? session.userId;
        await this.audit({
            event: 'session_revoked',
            username: name,
            userId: session.userId,
            actor,
            actorId,
            details: reason,
            metadata: { sessionId: session.id },
        });
        const kicked = { sessionId: session.id, userId: session.userId, reason };
        try {
            if (this.broadcast) {
                this.broadcast({ type: 'session-kicked', data: kicked });
            } else if (this.eventBus) {
                // Same control message ({ type, data }) through the bus, for the user's sockets only
                await this.eventBus.publish('session-kicked', { data: kicked }, { userId: session.userId });
            }
        } catch (err) {
            console.error('[users] failed to broadcast session-kicked:', err);
        }
        await this.publishSessionClosed(session, name);
    }

    /** Revokes every session of a user, optionally keeping one. */
    async revokeUserSessions(
        userId: string,
        reason: string,
        options: { actor?: string; actorId?: string; exceptSessionId?: string; userName?: string } = {},
    ): Promise<number> {
        const sessions = (await this.sessionStore.getActiveSessions()).filter(
            (s) => s.userId === userId && s.id !== options.exceptSessionId,
        );
        for (const s of sessions) {
            await this.revokeSession(s, reason, options.actor, options.userName, options.actorId);
        }
        return sessions.length;
    }

    /**
     * Expired-session sweep: drops expired sessions (`session-ended` for each one
     * found), then lets open sockets re-check theirs (`access-changed`) in case
     * the store dropped some silently.
     */
    async cleanupExpiredSessions(): Promise<void> {
        await this.listSessions(); // idle and absolute expiry
        await this.sessionStore.cleanup(this.sessionTimeoutMs);
        this.sweepTickets();
        await this.emitSessionEvent({ type: 'access-changed' });
    }
}

/**
 * True when the request was authenticated by a `host` token: refused on every CLI
 * route, accepted only by the host's guards (`requireAuth` / `requirePermission`).
 */
export function isHostToken(ctx: Pick<AuthContext, 'apiToken'> | undefined): boolean {
    return !!ctx?.apiToken && tokenAudience(ctx.apiToken) === 'host';
}

/**
 * The token's audience. Absent, null or empty (tokens stored before audiences, stores
 * that drop the field) reads as `cli`; any other value that is not exactly `cli`
 * reads as `host`, so an unexpected value fails closed on the CLI routes.
 */
export function tokenAudience(token: Pick<ApiToken, 'audience'>): ApiTokenAudience {
    const audience: unknown = token.audience;
    return audience === undefined || audience === null || audience === '' || audience === 'cli' ? 'cli' : 'host';
}

/**
 * The 403 a host token gets on a CLI route. `hostToken: true` lets the server's auth
 * gate tell it apart: on paths the CLI does not serve (the host's own routes) the
 * request goes on to the host's guard instead.
 */
export function hostTokenRefused(): HttpError & { hostToken: true } {
    return Object.assign(forbidden(HOST_TOKENS_CANNOT_USE_CLI_ROUTES), { hostToken: true as const });
}

/** Serializes a user for the API: `disabled` always present, absent optionals omitted. */
export function toUserJson(user: User): User {
    const out: User = {
        id: user.id,
        name: user.name,
        email: user.email,
        groups: [...(user.groups ?? [])],
        disabled: !!user.disabled,
        mustChangePassword: !!user.mustChangePassword,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
    };
    if (user.homeDir !== undefined && user.homeDir !== null) out.homeDir = user.homeDir;
    if (user.lastLoginAt !== undefined && user.lastLoginAt !== null) out.lastLoginAt = user.lastLoginAt;
    if (user.data !== undefined && user.data !== null) out.data = user.data;
    return out;
}
