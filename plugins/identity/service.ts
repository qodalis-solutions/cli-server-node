import { randomBytes, randomUUID } from 'crypto';
import type { Request } from 'express';
import { registerPluginHealth, type CliPluginHealthHandle } from '@qodalis/cli-server-abstractions';
import {
    ADMIN_GROUP,
    EMAIL_RE,
    HttpError,
    RateLimiter,
    clientIp,
    inGroup,
    requestOrigin,
    type DirectoryCaller,
    type User,
    type UsersPluginResult,
} from '@qodalis/cli-server-plugin-users';
import {
    COOKIE_MAX_AGE_SECONDS,
    COOKIE_NAME,
    COOKIE_PATH,
    clearCookieHeader,
    INTENT_AAD,
    LINK_AAD,
    deriveCookieKey,
    open,
    openCookie,
    seal,
    pkceChallenge,
    randomToken,
    readCookie,
    safeEqual,
    sealCookie,
    setCookieHeader,
    type AttemptCookie,
} from './cookie';
import {
    IDENTITY_ERROR_CODES,
    IdentityLink,
    IdentityProviderError,
    KNOWN_ICONS,
    PROVIDER_ID_PATTERN,
    isLinkConflict,
    type IdentityProfile,
    type ICliIdentityProvider,
    type ICliIdentityStore,
    type IdentityErrorCode,
    type IdentitySignUpHook,
} from './model';
import { DEFAULT_RETURN_TO, normalizeOrigins, validateReturnTo, withQuery, withToken } from './return-to';
import type { IdentitySettings } from './settings';

export const IDENTITY_PREFIX = COOKIE_PATH;
/** Lifetime of a link intent. */
export const INTENT_TTL_SECONDS = 120;
/** `/start` and `/callback`: attempts per client address per minute. */
export const FLOW_RATE_LIMIT = 30;
/** `/link-intents`: per user per minute. */
export const INTENT_RATE_LIMIT = 10;

export interface IdentityLogger {
    warn(message: string): void;
    error(message: string): void;
}

export interface IdentityServiceOptions {
    store: ICliIdentityStore;
    /** The live settings (the config provider's values). */
    settings: () => IdentitySettings;
    /** The address the provider redirects to; absent: the request's own origin. */
    publicUrl?: string;
    /** The key material of the attempt cookie; absent: 32 random bytes of this process. */
    secret?: string | Buffer;
    /** Origins other than the server's own a `returnTo` may point at. */
    allowedReturnOrigins?: string[];
    onSignUp?: IdentitySignUpHook;
    logger?: IdentityLogger;
}

/** One provider as the API lists it. */
export interface ProviderView {
    id: string;
    title: string;
    icon: string;
}

export interface LinkView extends ProviderView {
    provider: string;
    login?: string;
    email?: string;
    createdAt: number;
    lastUsedAt: number;
}

const err = (status: number, code: string, message: string) => new HttpError(status, message, code);

/** The sign-in flow: attempts, callbacks, accounts, links. */
export class IdentityService {
    readonly store: ICliIdentityStore;
    private readonly providerList: ICliIdentityProvider[] = [];
    /** The health list (contract 37): one entry per sign-in provider, `identity:<provider id>`. */
    private healthServices?: { get<T = unknown>(name: string): T | undefined };
    private readonly healthHandles = new Map<string, CliPluginHealthHandle>();
    private readonly key: Buffer;
    private readonly flowLimiter = new RateLimiter(FLOW_RATE_LIMIT, 60_000);
    private readonly intentLimiter = new RateLimiter(INTENT_RATE_LIMIT, 60_000);
    private readonly confirmLimiter = new RateLimiter(INTENT_RATE_LIMIT, 60_000);
    private readonly allowedOrigins: string[];
    private readonly publicUrl?: string;
    private readonly trustProxy: boolean | number;
    private readonly logger: IdentityLogger;
    private signUpHook?: IdentitySignUpHook;

    constructor(
        private readonly users: UsersPluginResult,
        private readonly options: IdentityServiceOptions,
    ) {
        this.store = options.store;
        this.key = deriveCookieKey(options.secret ?? randomBytes(32));
        this.logger = options.logger ?? { warn: (m) => console.warn(`[identity] ${m}`), error: (m) => console.error(`[identity] ${m}`) };
        this.allowedOrigins = normalizeOrigins(options.allowedReturnOrigins);
        if (options.publicUrl !== undefined) {
            let url: URL;
            try {
                url = new URL(options.publicUrl);
            } catch {
                throw new Error('[identity] publicUrl must be an http(s) URL');
            }
            if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('[identity] publicUrl must be an http(s) URL');
            this.publicUrl = options.publicUrl.replace(/\/+$/, '');
        }
        this.trustProxy = users.options.trustProxy ?? false;
        this.signUpHook = options.onSignUp;
    }

    // ------------------------------------------------------------ providers

    addProvider(provider: ICliIdentityProvider): void {
        if (!provider || typeof provider.id !== 'string' || !PROVIDER_ID_PATTERN.test(provider.id)) {
            throw new Error(`[identity] invalid provider id: ${provider?.id} (use ${PROVIDER_ID_PATTERN})`);
        }
        if (typeof provider.title !== 'string' || !provider.title.trim()) throw new Error(`[identity] provider ${provider.id} needs a title`);
        if (this.providerList.some((p) => p.id === provider.id)) throw new Error(`[identity] provider already registered: ${provider.id}`);
        this.providerList.push(provider);
        this.listHealth(provider);
    }

    /** Gets the server's plugin services: every provider is listed in the health list, `unknown` until its first profile read. */
    setHealthServices(services: { get<T = unknown>(name: string): T | undefined }): void {
        this.healthServices = services;
        for (const provider of this.providerList) this.listHealth(provider);
    }

    private listHealth(provider: ICliIdentityProvider): void {
        if (!this.healthServices || this.healthHandles.has(provider.id)) return;
        this.healthHandles.set(provider.id, registerPluginHealth(this.healthServices, `identity:${provider.id}`, `Sign-in: ${provider.title}`, `${provider.title} sign-in`));
    }

    /** Takes the entries out of the health list (the plugin stops). */
    clearHealth(): void {
        for (const handle of this.healthHandles.values()) handle.unregister();
        this.healthHandles.clear();
    }

    /** Every registered provider, in registration order. */
    registered(): ICliIdentityProvider[] {
        return [...this.providerList];
    }

    /** Configured and enabled. */
    isUsable(provider: ICliIdentityProvider): boolean {
        return provider.configured() && (provider.enabled?.() ?? true);
    }

    /** The usable provider with this id. */
    usable(id: unknown): ICliIdentityProvider | undefined {
        return typeof id === 'string' ? this.providerList.find((p) => p.id === id && this.isUsable(p)) : undefined;
    }

    private view(provider: ICliIdentityProvider): ProviderView {
        return { id: provider.id, title: provider.title, icon: (KNOWN_ICONS as readonly string[]).includes(provider.icon ?? '') ? provider.icon! : 'key' };
    }

    /** `GET /providers`. */
    publicInfo(): { providers: ProviderView[]; signUp: boolean; password: boolean } {
        const settings = this.options.settings();
        return {
            providers: this.providerList.filter((p) => this.isUsable(p)).map((p) => this.view(p)),
            signUp: settings.signUp && !this.users.authService.usersReadOnly,
            password: settings.passwordSignIn,
        };
    }

    // -------------------------------------------------------------- intents

    /**
     * A sealed link intent for `userId` and the provider (valid 120 seconds; nothing is kept): the bearer may start a link
     * flow for that user, which the signed-in user still has to confirm (`confirmLink`). 429 over 10 a minute per user.
     */
    createIntent(userId: string, providerId: string): { intent: string; expiresIn: number } {
        if (!this.intentLimiter.tryAcquire(userId)) throw err(429, 'rate_limited', 'too many requests, try again later');
        return { intent: seal(this.key, INTENT_AAD, { userId, provider: providerId, exp: Date.now() + INTENT_TTL_SECONDS * 1000 }), expiresIn: INTENT_TTL_SECONDS };
    }

    /** The user id of an intent that opens, is not expired and is for this provider. */
    private readIntent(intent: unknown, providerId: string): string | undefined {
        const p = typeof intent === 'string' ? open(this.key, INTENT_AAD, intent) : undefined;
        return p && typeof p.userId === 'string' && p.userId && p.provider === providerId && typeof p.exp === 'number' && p.exp > Date.now() ? p.userId : undefined;
    }

    sweep(): void {
        this.flowLimiter.sweep();
        this.intentLimiter.sweep();
        this.confirmLimiter.sweep();
    }

    // ---------------------------------------------------------------- start

    private origin(req: Request): string {
        // The request's origin without a default port (`https://host`, not `https://host:443`): what the provider has registered
        const own = requestOrigin(req, this.trustProxy);
        const origin = this.publicUrl ?? (own ? new URL(own).origin : undefined);
        if (!origin) throw err(400, 'invalid_host', 'the server address cannot be determined: set publicUrl');
        return origin;
    }

    private isSecure(req: Request): boolean {
        return (requestOrigin(req, this.trustProxy) ?? '').startsWith('https:') || !!this.publicUrl?.startsWith('https:');
    }

    private redirectUri(req: Request, provider: string): string {
        return `${this.origin(req)}${IDENTITY_PREFIX}/${provider}/callback`;
    }

    /** `GET /{provider}/start`: the provider's authorize URL and the cookie of the attempt. */
    async start(req: Request, providerId: string): Promise<{ location: string; setCookie: string }> {
        if (!this.flowLimiter.tryAcquire(clientIp(req, this.trustProxy))) throw err(429, 'rate_limited', 'too many requests, try again later');
        const provider = this.usable(providerId);
        if (!provider) throw err(404, 'unknown_provider', 'unknown provider');
        const query = req.query as Record<string, unknown>;
        const modeIn = query.mode;
        if (modeIn !== undefined && modeIn !== 'signin' && modeIn !== 'link') throw err(400, 'invalid_mode', 'mode must be signin or link');
        const mode: 'signin' | 'link' = modeIn === 'link' ? 'link' : 'signin';
        const returnTo = query.returnTo === undefined ? DEFAULT_RETURN_TO : validateReturnTo(query.returnTo, this.allowedOrigins);
        if (!returnTo) throw err(400, 'invalid_return', 'returnTo must be a path of this server or an allowed address');
        let userId: string | undefined;
        if (mode === 'link') {
            userId = this.readIntent(query.intent, providerId);
            if (!userId) throw err(400, 'invalid_intent', 'the link intent is missing, expired or already used');
        }
        const state = randomToken();
        const verifier = randomToken();
        const redirectUri = this.redirectUri(req, providerId);
        let location: string;
        try {
            location = await provider.authorizeUrl({ redirectUri, state, codeChallenge: pkceChallenge(verifier) });
        } catch (e) {
            this.logger.error(`${providerId}: building the authorize URL failed: ${e instanceof Error ? e.message : String(e)}`);
            throw err(502, 'provider_error', 'the provider could not be reached');
        }
        const attempt: AttemptCookie = { state, verifier, provider: providerId, returnTo, mode, ...(userId ? { userId } : {}), exp: Date.now() + COOKIE_MAX_AGE_SECONDS * 1000 };
        return { location, setCookie: setCookieHeader(sealCookie(this.key, attempt), this.isSecure(req)) };
    }

    // ------------------------------------------------------------- callback

    private readAttempt(req: Request): AttemptCookie | undefined {
        const attempt = openCookie(this.key, readCookie(req.headers.cookie, COOKIE_NAME));
        return attempt && attempt.exp > Date.now() ? attempt : undefined;
    }

    /** `GET /{provider}/callback`: always a redirect and always clears the cookie. */
    async callback(req: Request, providerId: string): Promise<{ location: string; clearCookie: string }> {
        const clearCookie = clearCookieHeader(this.isSecure(req));
        const attempt = this.readAttempt(req);
        const returnTo = (attempt && validateReturnTo(attempt.returnTo, this.allowedOrigins)) || DEFAULT_RETURN_TO;
        const providerParam = PROVIDER_ID_PATTERN.test(providerId) ? providerId : undefined;
        const ip = req.ip;
        const failed = async (code: IdentityErrorCode, user?: User, profile?: IdentityProfile) => {
            await this.audit('identity.failed', req, providerId, user, { code, ...(profile?.login ? { login: profile.login } : {}) }, user?.name ?? profile?.login ?? '', code);
            return { location: withQuery(returnTo, { identityError: code, ...(providerParam ? { provider: providerParam } : {}) }), clearCookie };
        };
        try {
            if (!this.flowLimiter.tryAcquire(clientIp(req, this.trustProxy))) return await failed('rate_limited');
            const provider = this.usable(providerId);
            const query = firstValues(req.query as Record<string, unknown>);
            if (!attempt || !provider || attempt.provider !== providerId || !safeEqual(attempt.state, query.state ?? '')) return await failed('invalid_state');
            if (query.error) return await failed(query.error === 'access_denied' ? 'access_denied' : 'provider_error');

            let profile: IdentityProfile;
            try {
                profile = normalizeProfile(await provider.profile({ redirectUri: this.redirectUri(req, providerId), query, codeVerifier: attempt.verifier }));
                this.healthHandles.get(providerId)?.ok();
            } catch (e) {
                // A refusal about the person (a code they cannot use) says the provider answered; anything else is the provider failing
                if (e instanceof IdentityProviderError && e.code !== 'provider_error') this.healthHandles.get(providerId)?.ok();
                else this.healthHandles.get(providerId)?.failing(e instanceof Error ? e.message : String(e));
                if (e instanceof IdentityProviderError && (IDENTITY_ERROR_CODES as readonly string[]).includes(e.code)) return await failed(e.code as IdentityErrorCode);
                this.logger.error(`${providerId}: the profile could not be read: ${e instanceof Error ? e.message : String(e)}`);
                return await failed('provider_error');
            }

            return attempt.mode === 'link' ? await this.finishLink(req, provider, profile, attempt, returnTo, clearCookie, failed) : await this.finishSignIn(req, provider, profile, returnTo, clearCookie, failed, ip);
        } catch (e) {
            this.logger.error(`${providerId}: the callback failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
            return await failed('provider_error').catch(() => ({ location: withQuery(returnTo, { identityError: 'provider_error' }), clearCookie }));
        }
    }

    /**
     * Link mode: every check, no write. The callback only proves which provider account the browser holds; the signed-in
     * Console confirms the link (`confirmLink`) with the sealed code of this redirect (a forged callback cannot link an account).
     */
    private async finishLink(
        req: Request,
        provider: ICliIdentityProvider,
        profile: IdentityProfile,
        attempt: AttemptCookie,
        returnTo: string,
        clearCookie: string,
        failed: (code: IdentityErrorCode, user?: User, profile?: IdentityProfile) => Promise<{ location: string; clearCookie: string }>,
    ) {
        const user = attempt.userId ? await this.users.getUser(attempt.userId) : undefined;
        if (!user) return failed('invalid_state', undefined, profile);
        if (user.disabled) return failed('account_disabled', user, profile);
        const conflict = await this.linkConflict(user.id, provider.id, profile.subject);
        if (conflict) return failed(conflict, user, profile);
        const code = seal(this.key, LINK_AAD, {
            userId: user.id,
            provider: provider.id,
            subject: profile.subject,
            ...(profile.login ? { login: profile.login } : {}),
            ...(profile.email ? { email: profile.email } : {}),
            exp: Date.now() + INTENT_TTL_SECONDS * 1000,
        });
        return { location: withQuery(returnTo, { identity: 'confirm', provider: provider.id, code }), clearCookie };
    }

    /** `already_linked` (the account belongs to another user) or `provider_already_linked` (the user has another there), else undefined. */
    private async linkConflict(userId: string, provider: string, subject: string): Promise<'already_linked' | 'provider_already_linked' | undefined> {
        const existing = await this.store.find(provider, subject);
        if (existing && existing.userId !== userId) {
            // A link of a user that no longer exists never blocks: it is removed and ignored
            if (await this.users.getUser(existing.userId)) return 'already_linked';
            if (this.store.removeAllForUser) await this.store.removeAllForUser(existing.userId);
            else await this.store.remove(existing.userId, provider);
        }
        const own = (await this.store.listForUser(userId)).find((l) => l.provider === provider);
        return own && own.subject !== subject ? 'provider_already_linked' : undefined;
    }

    /**
     * `POST /links/confirm`: adds the link a callback proved. 400 `invalid_code` when the code does not open or is
     * expired, 403 when it was started by another account, 409 `already_linked` / `provider_already_linked`; the same
     * account again refreshes the link. 10 a minute per user.
     */
    async confirmLink(userId: string, userName: string, code: unknown, ip?: string): Promise<LinkView> {
        if (!this.confirmLimiter.tryAcquire(userId)) throw err(429, 'rate_limited', 'too many requests, try again later');
        const p = typeof code === 'string' ? open(this.key, LINK_AAD, code) : undefined;
        const valid = p && typeof p.userId === 'string' && typeof p.provider === 'string' && typeof p.subject === 'string' && typeof p.exp === 'number' && p.exp > Date.now();
        if (!valid) throw err(400, 'invalid_code', 'the link confirmation is missing, expired or invalid');
        if (p.userId !== userId) throw err(403, 'forbidden', 'this link was started by another account');
        const provider = p.provider as string;
        const subject = p.subject as string;
        const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
        const title = this.providerList.find((x) => x.id === provider)?.title ?? provider;
        const conflict = await this.linkConflict(userId, provider, subject);
        if (conflict === 'already_linked') throw err(409, conflict, `this ${title} account is already linked to another user`);
        if (conflict === 'provider_already_linked') throw err(409, conflict, `this account already has a ${title} account linked: unlink it first`);
        const own = (await this.store.listForUser(userId)).find((l) => l.provider === provider);
        try {
            if (own) await this.store.touch(own.id, text(p.login), text(p.email), Date.now());
            else await this.addLink(userId, provider, { subject, login: text(p.login), email: text(p.email) });
        } catch (e) {
            if (isLinkConflict(e)) throw err(409, 'already_linked', `this ${title} account is already linked to another user`);
            throw e;
        }
        await this.users.authService.audit({
            event: 'identity.link',
            username: userName,
            userId,
            properties: { provider, ...(text(p.login) ? { login: text(p.login) } : {}) },
            metadata: { remoteAddress: ip },
        });
        const view = (await this.linksView(userId)).links.find((l) => l.provider === provider)!;
        return view;
    }

    private async finishSignIn(
        req: Request,
        provider: ICliIdentityProvider,
        profile: IdentityProfile,
        returnTo: string,
        clearCookie: string,
        failed: (code: IdentityErrorCode, user?: User, profile?: IdentityProfile) => Promise<{ location: string; clearCookie: string }>,
        ip: string | undefined,
    ) {
        const settings = this.options.settings();
        let user: User | undefined;
        let link = await this.store.find(provider.id, profile.subject);
        if (link) {
            user = await this.users.getUser(link.userId);
            if (!user) {
                // The user was deleted and the store did not cascade
                await this.store.removeAllForUser?.(link.userId);
                link = undefined;
            }
        }
        if (!user && settings.linkByEmail && profile.email) {
            const same = (await this.users.userStore.getUsers()).filter((u) => u.email.toLowerCase() === profile.email);
            if (same.length === 1) {
                user = same[0];
                if (!user.disabled && !(await this.store.listForUser(user.id)).some((l) => l.provider === provider.id)) {
                    try {
                        link = await this.addLink(user.id, provider.id, profile);
                    } catch (e) {
                        if (!isLinkConflict(e)) throw e;
                    }
                } else if (!user.disabled) {
                    // The account has another account of this provider linked: not this person's
                    return failed('provider_already_linked', user, profile);
                }
            }
        }
        if (!user) {
            const created = await this.signUp(provider, profile, settings);
            if (typeof created === 'string') return failed(created, undefined, profile);
            user = created;
            link = await this.store.find(provider.id, profile.subject);
            await this.audit('identity.signUp', req, provider.id, user, { login: profile.login });
        }
        if (user.disabled) return failed('account_disabled', user, profile);
        if (link) await this.store.touch(link.id, profile.login, profile.email, Date.now());
        const result = await this.users.authService.createSessionFor(user.id, { remoteAddress: ip, userAgent: req.headers['user-agent'] }, `Login with ${provider.title}`);
        await this.audit('identity.signIn', req, provider.id, user, { login: profile.login });
        return { location: withToken(returnTo, result.token), clearCookie };
    }

    private async addLink(userId: string, provider: string, profile: IdentityProfile): Promise<IdentityLink> {
        const now = Date.now();
        return this.store.add({
            id: randomUUID(),
            userId,
            provider,
            subject: profile.subject,
            ...(profile.login ? { login: profile.login } : {}),
            ...(profile.email ? { email: profile.email } : {}),
            createdAt: now,
            lastUsedAt: now,
        });
    }

    /** A new user and its link, or the code of the refusal. */
    private async signUp(provider: ICliIdentityProvider, profile: IdentityProfile, settings: IdentitySettings): Promise<User | IdentityErrorCode> {
        if (!settings.signUp || this.users.authService.usersReadOnly) return 'sign_up_disabled';
        if (settings.allowedEmailDomains.length > 0) {
            const domain = profile.email?.split('@')[1];
            if (!domain || !settings.allowedEmailDomains.includes(domain)) return 'domain_not_allowed';
        }
        const hook = await this.signUpHook?.(profile, provider.id);
        if (hook === false) return 'sign_up_refused';
        const override = hook && typeof hook === 'object' ? hook : {};
        const all = await this.users.userStore.getUsers();
        const taken = new Set(all.flatMap((u) => [u.name.toLowerCase(), u.email.toLowerCase()]));
        // A verified email another account already has is not used (the account is not linked by email)
        const email = profile.email && !taken.has(profile.email) && EMAIL_RE.test(profile.email) ? profile.email : undefined;
        const caller: DirectoryCaller = { id: `identity:${provider.id}`, name: `identity:${provider.id}`, permissions: ['*'] };
        const groups = override.groups ?? settings.signUpGroups;
        const data: Record<string, unknown> = {};
        if (profile.avatarUrl) data.avatarUrl = profile.avatarUrl;
        const displayName = profile.name ?? profile.login;
        if (displayName) data.displayName = displayName;
        for (let attempt = 0; attempt < 50; attempt++) {
            const name = pickUserName({ name: override.name, login: profile.login, email: profile.email }, taken, provider.id);
            if (!name) break;
            let user: User;
            try {
                user = await this.users.directory.createUser({ name, email: email ?? placeholderEmail(name, provider.id), groups, ...(Object.keys(data).length ? { data } : {}) }, caller, true);
            } catch (e) {
                if (e instanceof HttpError && e.status === 409) {
                    taken.add(name.toLowerCase());
                    continue;
                }
                throw e;
            }
            try {
                await this.addLink(user.id, provider.id, profile);
            } catch (e) {
                // Through the users plugin's own delete: its audit entry and event
                await this.users.directory.deleteUser(user, caller).catch((undo) => this.logger.error(`the new user ${user.name} could not be removed: ${undo instanceof Error ? undo.message : String(undo)}`));
                throw e;
            }
            return user;
        }
        throw new Error('no free user name for the new account');
    }

    // ---------------------------------------------------------------- links

    /** The links of a user and the usable providers (`GET /links`). */
    async linksView(userId: string): Promise<{ links: LinkView[]; providers: ProviderView[]; hasPassword: boolean }> {
        const links = await this.store.listForUser(userId);
        return {
            links: links.map((l) => {
                const provider = this.providerList.find((p) => p.id === l.provider);
                const view = provider ? this.view(provider) : { id: l.provider, title: l.provider, icon: 'key' };
                return { ...view, provider: l.provider, ...(l.login ? { login: l.login } : {}), ...(l.email ? { email: l.email } : {}), createdAt: l.createdAt, lastUsedAt: l.lastUsedAt };
            }),
            providers: this.providerList.filter((p) => this.isUsable(p)).map((p) => this.view(p)),
            hasPassword: await this.users.authService.hasPassword(userId),
        };
    }

    /**
     * Removes a user's link, atomically. Their own last way to sign in cannot go (409 `last_sign_in_method`); an administrator
     * removing it (`enforceLastMethod` false) may, but only for a user they can act on (the users routes' rule: a caller
     * lacking the target's permissions is refused with 403 `insufficient privileges for this user`).
     */
    async unlink(userId: string, provider: string, actor: { name: string; id?: string; permissions?: string[]; tokenId?: string | null }, enforceLastMethod: boolean, ip?: string): Promise<void> {
        const user = await this.users.getUser(userId);
        // The administrator route on one's own account is the own unlink (A12): a session only, and the last-method rule
        if (!enforceLastMethod && actor.id !== undefined && actor.id === userId) {
            if (actor.tokenId) throw err(403, 'forbidden', 'API tokens cannot change sign-in methods');
            enforceLastMethod = true;
        }
        if (!enforceLastMethod && actor.permissions && user) {
            try {
                await this.users.directory.assertCanActOn({ id: actor.id ?? '', name: actor.name, permissions: actor.permissions }, user);
            } catch (e) {
                if (e instanceof HttpError) throw err(e.status, 'forbidden', e.message);
                throw e;
            }
        }
        const keepOne = enforceLastMethod && !(await this.users.authService.hasPassword(userId));
        const result = await this.store.unlink(userId, provider, keepOne);
        if (result === 'not_linked') throw err(404, 'not_linked', 'this account is not linked to that provider');
        if (result === 'last') throw err(409, 'last_sign_in_method', 'this is the only way to sign in to this account: set a password or link another provider first');
        await this.users.authService.audit({
            event: 'identity.unlink',
            username: user?.name ?? userId,
            userId,
            actor: actor.name,
            ...(actor.id ? { actorId: actor.id } : {}),
            details: `Unlinked ${provider}`,
            properties: { provider },
            metadata: { remoteAddress: ip },
        });
    }

    /** The groups the identity plugin treats as the operator's (the password form stays open to them). */
    isOperator(user: User): boolean {
        return inGroup(user.groups, ADMIN_GROUP);
    }

    private async audit(event: string, req: Request, provider: string, user: User | undefined, properties: Record<string, unknown> = {}, username?: string, code?: string): Promise<void> {
        try {
            await this.users.authService.audit({
                event,
                username: username ?? user?.name ?? '',
                ...(user ? { userId: user.id } : {}),
                ...(code ? { details: code } : {}),
                properties: { provider, ...properties },
                metadata: { remoteAddress: req.ip },
            });
        } catch (e) {
            this.logger.warn(`audit failed: ${e instanceof Error ? e.message : String(e)}`);
        }
    }
}

/** The first value of each query key, strings only. */
function firstValues(query: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(query)) {
        const first = Array.isArray(v) ? v[0] : v;
        if (typeof first === 'string') out[k] = first;
    }
    return out;
}

/** The profile as the flow stores it: trimmed, the email lower-cased, an avatar only over https; throws without a subject. */
function normalizeProfile(raw: IdentityProfile): IdentityProfile {
    const subject = typeof raw?.subject === 'string' ? raw.subject.trim() : '';
    if (!subject || subject.length > 255) throw new Error('the provider returned no usable subject');
    const text = (v: unknown, max = 255) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
    const email = text(raw.email, 254)?.toLowerCase();
    const avatar = text(raw.avatarUrl, 1024);
    return {
        subject,
        ...(text(raw.login) ? { login: text(raw.login) } : {}),
        ...(email ? { email } : {}),
        ...(text(raw.name) ? { name: text(raw.name) } : {}),
        ...(avatar && /^https:\/\//i.test(avatar) ? { avatarUrl: avatar } : {}),
    };
}

/**
 * A user name from a handle: lower-case, characters outside `[a-z0-9._-]` become `-`, leading characters that are not a
 * letter or digit are dropped, at most 60 characters; `user` when nothing is left.
 */
export function baseName(value: string): string {
    const name = value
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '-')
        .replace(/^[^a-z0-9]+/, '')
        .slice(0, 60);
    return name || 'user';
}

/** `<name>@<provider id>.users.invalid`: the address of an account whose provider gave no usable verified email. */
export function placeholderEmail(name: string, providerId: string): string {
    return `${name}@${providerId}.users.invalid`;
}

/**
 * The name of a new user: the base from the hook's name, else the login, else the email's local part, else `user` (see
 * {@link baseName}); `-2`, `-3`, ... until neither the name nor its placeholder address is in `taken` (the lower-case names and
 * emails of the existing users). Undefined after 50 tries.
 */
export function pickUserName(source: { name?: string; login?: string; email?: string }, taken: ReadonlySet<string>, providerId: string): string | undefined {
    const base = baseName(source.name?.trim() || source.login?.trim() || source.email?.split('@')[0] || 'user');
    for (let n = 1; n <= 50; n++) {
        const name = n === 1 ? base : `${base.slice(0, 64 - String(n).length - 1)}-${n}`;
        if (!taken.has(name.toLowerCase()) && !taken.has(placeholderEmail(name, providerId).toLowerCase())) return name;
    }
    return undefined;
}
