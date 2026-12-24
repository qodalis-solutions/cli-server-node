import type { ICliConfigProvider } from '@qodalis/cli-server-abstractions';

/** The codes of the failures a person sees (`?identityError=<code>`); the Console and hosts translate them. */
export const IDENTITY_ERROR_CODES = [
    'invalid_state',
    'access_denied',
    'provider_error',
    'not_allowed',
    'sign_up_disabled',
    'domain_not_allowed',
    'sign_up_refused',
    'account_disabled',
    'already_linked',
    'provider_already_linked',
    'rate_limited',
] as const;
export type IdentityErrorCode = (typeof IDENTITY_ERROR_CODES)[number];

/** The id of a provider: `github`, `google`, `my-sso`. */
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

/** The icons the Console knows; any other name is shown as `key`. */
export const KNOWN_ICONS = ['github', 'google', 'microsoft', 'gitlab', 'apple', 'key'] as const;

/** What a provider knows about the person once they signed in there. */
export interface IdentityProfile {
    /** Stable id at the provider (GitHub: the numeric id as a string), at most 255 characters. */
    subject: string;
    /** The handle there (`octocat`). */
    login?: string;
    /** Lower-cased; only when the provider says it is verified, else omitted. */
    email?: string;
    name?: string;
    /** `https` only. */
    avatarUrl?: string;
}

/** A provider failure with the code a person sees (`not_allowed`, `provider_error`, ...). Other failures are `provider_error`. */
export class IdentityProviderError extends Error {
    constructor(
        public readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = 'IdentityProviderError';
    }
}

export interface AuthorizeContext {
    redirectUri: string;
    state: string;
    /** PKCE challenge, S256. */
    codeChallenge: string;
}

export interface ProfileContext {
    redirectUri: string;
    /** The callback's query (first value of each key). */
    query: Record<string, string>;
    codeVerifier: string;
}

/** An external sign-in provider. A provider is always its own plugin: the identity plugin ships none. */
export interface ICliIdentityProvider {
    /** `^[a-z][a-z0-9-]{1,31}$`, unique per server. */
    id: string;
    /** `GitHub`: the button reads "Continue with GitHub". */
    title: string;
    /** A known icon name (`github`, `google`, `microsoft`, `gitlab`, `apple`, `key`); unknown reads as `key`. */
    icon?: string;
    /** The provider's authorize URL for this attempt. */
    authorizeUrl(ctx: AuthorizeContext): string | Promise<string>;
    /** Exchanges the callback's query for the person's profile. Throws {@link IdentityProviderError}. */
    profile(ctx: ProfileContext): Promise<IdentityProfile>;
    /** Whether the provider is configured (client id and secret present). Unconfigured providers are not listed. */
    configured(): boolean;
    /** Whether an administrator turned it on (setting `enabled`); absent reads as true. Disabled providers are not listed. */
    enabled?(): boolean;
    /** The config providers the provider brings (its settings), registered with the identity plugin's. */
    configProviders?: ICliConfigProvider[];
}

/** A person's account at a provider, linked to a user. Timestamps are epoch milliseconds. */
export interface IdentityLink {
    id: string;
    userId: string;
    provider: string;
    subject: string;
    login?: string;
    email?: string;
    createdAt: number;
    lastUsedAt: number;
}

/** `add` refused: the (provider, subject) is linked already, or the user has a link for the provider. */
export class IdentityLinkConflictError extends Error {
    constructor(message = 'identity link already exists') {
        super(message);
        this.name = 'IdentityLinkConflictError';
    }
}

/**
 * True for an {@link IdentityLinkConflictError}, also one thrown by a store in another package (`users-postgres` has no
 * runtime dependency on this package: its error has the same `name`).
 */
export function isLinkConflict(err: unknown): boolean {
    return err instanceof IdentityLinkConflictError || (err as { name?: unknown } | undefined)?.name === 'IdentityLinkConflictError';
}

/** Where the links are kept: in memory by default, in PostgreSQL with `users-postgres`. */
export interface ICliIdentityStore {
    find(provider: string, subject: string): Promise<IdentityLink | undefined>;
    /** Oldest first. */
    listForUser(userId: string): Promise<IdentityLink[]>;
    /** Throws {@link IdentityLinkConflictError} when (provider, subject) is taken or the user has a link for the provider. */
    add(link: IdentityLink): Promise<IdentityLink>;
    /** Sets `lastUsedAt`, and `login` and `email` when given (a value not given is kept). */
    touch(id: string, login: string | undefined, email: string | undefined, now: number): Promise<void>;
    /** Removes the user's link for the provider; false when there was none. */
    remove(userId: string, provider: string): Promise<boolean>;
    /**
     * Removes the user's link for the provider as one atomic step; with `keepOne` it refuses to remove their last link
     * (the count and the delete cannot be split by a concurrent unlink): `removed`, `not_linked`, or `last` (nothing removed).
     */
    unlink(userId: string, provider: string, keepOne: boolean): Promise<'removed' | 'not_linked' | 'last'>;
    countForUser(userId: string): Promise<number>;
    /** Removes every link of the user (stores without a cascading foreign key). */
    removeAllForUser?(userId: string): Promise<void>;
}

/** The host hook of sign-up: `false` refuses (`sign_up_refused`); an object changes the new user's groups or name. */
export type IdentitySignUpHook = (profile: IdentityProfile, provider: string) => false | void | undefined | { groups?: string[]; name?: string } | Promise<false | void | undefined | { groups?: string[]; name?: string }>;
