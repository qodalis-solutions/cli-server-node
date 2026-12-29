import { Router } from 'express';
import { eventGroupDeclaration, type QdInstalledPlugin, type IQdConfigProvider, type IQdEventBus, type ICliModule } from '@qodalis/server-abstractions';
import type { QdStoredConfigProvider } from '@qodalis/server-abstractions';
import type { UsersPluginResult } from '@qodalis/server-plugin-users';
import { CliIdentityCommandProcessor } from './commands';
import { createIdentityRouter } from './controller';
import { InMemoryIdentityStore } from './memory-store';
import type { IQdIdentityProvider, IQdIdentityStore, IdentitySignUpHook } from './model';
import { identityInstalledPlugin } from './package-info';
import { IDENTITY_PREFIX, IdentityService, type IdentityLogger } from './service';
import { createIdentitySettingsProvider, readIdentitySettings, type IdentitySettings } from './settings';

/** What `build(usersPlugin)` returns: mount it with `mountPlugin`. */
export interface QdIdentityPluginResult {
    /** `/api/v1/qd/identity`. */
    prefix: typeof IDENTITY_PREFIX;
    router: Router;
    /** The routes that need no sign-in: `GET /providers` and each provider's `start` and `callback`. */
    publicRoutes: string[];
    /**
     * The routes of the caller's own account (`GET /links`, `POST /link-intents`, `POST /links/confirm`, `DELETE /links/*`):
     * self-service, so an account without the server's `serverAccessPermission` can still manage its sign-in methods.
     */
    selfServiceRoutes: string[];
    /** The `identity` terminal command (none when the plugin is not active). */
    module?: ICliModule;
    installedPlugin: QdInstalledPlugin;
    /** The `identity` settings, and the settings of the providers added in code. */
    configProviders: IQdConfigProvider[];
    /** False when the users plugin is in guard-only or external-auth mode: the plugin serves no routes. */
    active: boolean;
    service: IdentityService;
    store: IQdIdentityStore;
    /**
     * Registers a provider after the plugin was built (a provider plugin that loads later). Once mounted, its
     * `start` and `callback` routes are made public through the server.
     */
    addProvider(provider: IQdIdentityProvider): void;
    /** Receives the function that opens one more public `GET` route under the prefix (called when mounted). */
    setPublicRouteRegistrar(add: (route: string) => void): void;
    /** Receives the server's plugin services when mounted: each sign-in provider is listed in the health list (`identity:<provider id>`). */
    setServices(services: { get<T = unknown>(name: string): T | undefined }): void;
    dispose(): void;
}

/**
 * Builds the identity plugin: sign-in, sign-up and linking with external providers (each provider is its own plugin).
 *
 * @example
 * ```ts
 * const identity = new QdIdentityBuilder()
 *     .setPublicUrl('https://plugins.qodalis.com')
 *     .allowSignUp({ groups: ['publishers'] })
 *     .addProvider(gitHubIdentityProvider({ clientId, clientSecret }))
 *     .build(usersPlugin);
 * mountPlugin(identity);
 * ```
 */
export class QdIdentityBuilder {
    private publicUrl?: string;
    private eventBus?: IQdEventBus;
    private secret?: string | Buffer;
    private origins: string[] = [];
    private defaults: Partial<IdentitySettings> = {};
    private hook?: IdentitySignUpHook;
    private store?: IQdIdentityStore;
    private settingsProvider?: QdStoredConfigProvider;
    private logger?: IdentityLogger;
    private readonly providers: IQdIdentityProvider[] = [];

    /** The address providers redirect to (`https://plugins.qodalis.com`); default: the request's own origin. */
    setPublicUrl(url: string): this {
        this.publicUrl = url;
        return this;
    }

    /** The key material of the attempt cookie (default: random per process; set it when several processes share an address). */
    setSecret(secret: string | Buffer): this {
        this.secret = secret;
        return this;
    }

    /** Origins other than the server's own a `returnTo` may point at (default none). */
    allowReturnOrigins(...origins: string[]): this {
        this.origins.push(...origins);
        return this;
    }

    /** A person who signs in with a provider and has no account gets one (default off), in these groups (default `users`). */
    allowSignUp(options: { groups?: string[] } = {}): this {
        this.defaults.signUp = true;
        if (options.groups) this.defaults.signUpGroups = [...options.groups];
        return this;
    }

    /** Sign-up only for these email domains (default any). */
    allowEmailDomains(...domains: string[]): this {
        this.defaults.allowedEmailDomains = domains;
        return this;
    }

    /** Link a sign-in to the one user whose email equals the provider's verified email (default off: see the README). */
    linkByEmail(on = true): this {
        this.defaults.linkByEmail = on;
        return this;
    }

    /** Whether the password form works (default true; members of `admin` can always use it). */
    passwordSignIn(on: boolean): this {
        this.defaults.passwordSignIn = on;
        return this;
    }

    /** Called before a sign-up creates a user: `false` refuses, `{ groups?, name? }` changes the new user. */
    onSignUp(hook: IdentitySignUpHook): this {
        this.hook = hook;
        return this;
    }

    /** Where the links are kept (default memory; `createPostgresUsersStores(...).identityStore` in PostgreSQL). */
    setStore(store: IQdIdentityStore): this {
        this.store = store;
        return this;
    }

    addProvider(provider: IQdIdentityProvider): this {
        this.providers.push(provider);
        return this;
    }

    /** The settings provider to read (the plugin entry hands it the server's); by default one is built and returned in `configProviders`. */
    useSettingsProvider(provider: QdStoredConfigProvider): this {
        this.settingsProvider = provider;
        return this;
    }

    /** The server's event bus: a deleted user's links are dropped on `user:deleted` (stores without a cascading foreign key). */
    useEventBus(bus: IQdEventBus | undefined): this {
        this.eventBus = bus;
        return this;
    }

    setLogger(logger: IdentityLogger): this {
        this.logger = logger;
        return this;
    }

    build(users: UsersPluginResult): QdIdentityPluginResult {
        const logger = this.logger ?? { warn: (m: string) => console.warn(`[identity] ${m}`), error: (m: string) => console.error(`[identity] ${m}`) };
        const settingsProvider = this.settingsProvider ?? createIdentitySettingsProvider(this.defaults);
        const settings = () => readIdentitySettings(settingsProvider);
        const store = this.store ?? new InMemoryIdentityStore();
        const service = new IdentityService(users, { store, settings, publicUrl: this.publicUrl, secret: this.secret, allowedReturnOrigins: this.origins, onSignUp: this.hook, logger });
        const configProviders: IQdConfigProvider[] = this.settingsProvider ? [] : [settingsProvider];
        const publicRoutes: string[] = [];
        let register: ((route: string) => void) | undefined;
        const openRoutes = (provider: IQdIdentityProvider) => [`GET ${IDENTITY_PREFIX}/${provider.id}/start`, `GET ${IDENTITY_PREFIX}/${provider.id}/callback`];
        const addProvider = (provider: IQdIdentityProvider) => {
            service.addProvider(provider);
            configProviders.push(...(provider.configProviders ?? []));
            for (const route of openRoutes(provider)) {
                if (register) register(route);
                else publicRoutes.push(route);
            }
        };

        const active = !users.guardOnly && !users.externalAuth;
        if (!active) {
            logger.warn(`the users plugin is in ${users.guardOnly ? 'guard-only' : 'external-auth'} mode: the host owns sign-in, so the identity routes are not started`);
            return {
                prefix: IDENTITY_PREFIX,
                router: Router(),
                publicRoutes: [],
                selfServiceRoutes: [],
                installedPlugin: identityInstalledPlugin,
                configProviders: [],
                active: false,
                service,
                store,
                addProvider: (provider) => service.addProvider(provider),
                setPublicRouteRegistrar: () => undefined,
                setServices: () => undefined,
                dispose: () => undefined,
            };
        }

        if (this.secret === undefined) {
            logger.warn('no secret is set: sign-in attempts only survive within this process; set the identity secret when the server runs as several processes');
        }
        publicRoutes.push(`GET ${IDENTITY_PREFIX}/providers`);
        for (const provider of this.providers) addProvider(provider);

        // The password form can be turned off for everyone but the operators
        users.authService.setSignInPolicy((user) =>
            settings().passwordSignIn || service.isOperator(user) ? undefined : { code: 'password_sign_in_disabled', message: 'password sign-in is disabled', status: 403 },
        );

        const unsubscribe = this.eventBus?.subscribe('user:deleted', async (event) => {
            const userId = event.data?.userId;
            if (typeof userId === 'string' && store.removeAllForUser) await store.removeAllForUser(userId);
        }, { group: 'identity.links', source: '@qodalis/server-plugin-identity', maxAttempts: 5, ...eventGroupDeclaration('identity.links') });
        const sweep = setInterval(() => service.sweep(), 60_000);
        sweep.unref?.();
        return {
            prefix: IDENTITY_PREFIX,
            router: createIdentityRouter(service, users),
            publicRoutes,
            selfServiceRoutes: [
                `GET ${IDENTITY_PREFIX}/links`,
                `POST ${IDENTITY_PREFIX}/link-intents`,
                `POST ${IDENTITY_PREFIX}/links/confirm`,
                `DELETE ${IDENTITY_PREFIX}/links/*`,
            ],
            module: {
                name: 'identity',
                version: identityInstalledPlugin.version ?? '1.0.0',
                description: 'Sign-in providers and linked accounts',
                author: { name: 'Qodalis', email: 'nicolae.lupei@qodalis.com' },
                icon: '🪪',
                processors: [new CliIdentityCommandProcessor(service, users)],
            },
            installedPlugin: identityInstalledPlugin,
            configProviders,
            active: true,
            service,
            store,
            addProvider,
            setPublicRouteRegistrar: (add) => {
                register = add;
            },
            setServices: (services) => service.setHealthServices(services),
            dispose: () => {
                service.clearHealth();
                clearInterval(sweep);
                unsubscribe?.();
                users.authService.setSignInPolicy(undefined);
            },
        };
    }
}
