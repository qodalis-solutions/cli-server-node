import { CliStoredConfigProvider, type CliConfigSettingDefinition } from '@qodalis/cli-server-abstractions';
import { IdentityProviderError, type AuthorizeContext, type ICliIdentityProvider, type IdentityProfile, type ProfileContext } from '@qodalis/cli-server-plugin-identity';

/** The id of the provider and of its settings. */
export const GITHUB_PROVIDER_ID = 'github';
export const GITHUB_SETTINGS_ID = 'identity-github';
export const DEFAULT_GITHUB_SCOPES = ['read:user', 'user:email'];
const USER_AGENT = 'qodalis-cli-server';

export interface GitHubIdentityOptions {
    clientId?: string;
    clientSecret?: string;
    /** Default `read:user user:email`; `read:org` is added with `allowedOrganizations`. */
    scopes?: string[];
    /** `https://github.com`; a GitHub Enterprise server (or the fake of a test). */
    baseUrl?: string;
    /** `https://api.github.com`. */
    apiUrl?: string;
    /** The person must be a member of one of these organizations (`GET /user/orgs`), else `not_allowed`. */
    allowedOrganizations?: string[];
    /** Per request, default 10000. */
    timeoutMs?: number;
    /** Default true; the setting `enabled` changes it. */
    enabled?: boolean;
    /** The live settings (the plugin entry hands the server's); by default a provider of its own is built and brought along. */
    settings?: CliStoredConfigProvider;
}

/** The settings of the provider (config provider `identity-github`); options given in code are the defaults. */
export function gitHubSettingDefinitions(options: GitHubIdentityOptions = {}): CliConfigSettingDefinition[] {
    return [
        { key: 'clientId', label: 'Client ID', description: 'Of the GitHub OAuth app (callback: <server>/api/v1/qcli/identity/github/callback)', type: 'string', default: options.clientId ?? '', ...(options.clientId ? { source: 'code' as const } : {}) },
        { key: 'clientSecret', label: 'Client secret', description: 'Of the GitHub OAuth app (kept as a secret, never returned)', type: 'secret', default: options.clientSecret ?? null, sensitive: true, ...(options.clientSecret ? { source: 'code' as const } : {}) },
        { key: 'enabled', label: 'Enabled', description: 'Offer "Continue with GitHub"', type: 'boolean', default: options.enabled ?? true },
        { key: 'allowedOrganizations', label: 'Allowed organizations', description: 'Only members of these GitHub organizations may sign in; empty: anyone with a GitHub account', type: 'string[]', default: options.allowedOrganizations ?? [] },
    ];
}

/** A provider of the settings, for the host that did not get the server's. */
export function createGitHubSettingsProvider(options: GitHubIdentityOptions = {}): CliStoredConfigProvider {
    return new CliStoredConfigProvider({
        id: GITHUB_SETTINGS_ID,
        title: 'Identity: GitHub',
        description: 'Sign in with GitHub',
        order: 73,
        sections: [{ id: 'settings', title: 'GitHub', settings: gitHubSettingDefinitions(options) }],
    });
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const list = (value: unknown): string[] => (Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : []).map((v) => String(v).trim()).filter(Boolean);

/** The GitHub sign-in provider: OAuth authorization code with PKCE (contract 2.1). */
export function gitHubIdentityProvider(options: GitHubIdentityOptions = {}): ICliIdentityProvider {
    const own = options.settings ? undefined : createGitHubSettingsProvider(options);
    const settings = options.settings ?? own!;
    const base = (options.baseUrl ?? 'https://github.com').replace(/\/+$/, '');
    const api = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    const timeoutMs = options.timeoutMs ?? 10_000;
    const clientId = () => text(settings.value('settings', 'clientId'));
    const clientSecret = () => text(settings.value('settings', 'clientSecret'));
    const organizations = () => list(settings.value('settings', 'allowedOrganizations'));
    const scopes = () => {
        const s = [...(options.scopes ?? DEFAULT_GITHUB_SCOPES)];
        if (organizations().length > 0 && !s.includes('read:org')) s.push('read:org');
        return s;
    };

    const call = async (url: string, init: RequestInit): Promise<Response> => {
        try {
            return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        } catch {
            throw new IdentityProviderError('provider_error', 'GitHub could not be reached');
        }
    };
    const apiGet = (path: string, token: string) =>
        call(`${api}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT, 'X-GitHub-Api-Version': '2022-11-28' } });

    return {
        id: GITHUB_PROVIDER_ID,
        title: 'GitHub',
        icon: 'github',
        configProviders: own ? [own] : [],
        configured: () => !!clientId() && !!clientSecret(),
        enabled: () => settings.value('settings', 'enabled') !== false,

        authorizeUrl(ctx: AuthorizeContext): string {
            const query = new URLSearchParams({
                client_id: clientId(),
                redirect_uri: ctx.redirectUri,
                state: ctx.state,
                scope: scopes().join(' '),
                code_challenge: ctx.codeChallenge,
                code_challenge_method: 'S256',
                allow_signup: 'true',
            });
            return `${base}/login/oauth/authorize?${query}`;
        },

        async profile(ctx: ProfileContext): Promise<IdentityProfile> {
            const code = ctx.query.code;
            if (!code) throw new IdentityProviderError('provider_error', 'GitHub sent no code');
            const tokenResponse = await call(`${base}/login/oauth/access_token`, {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
                body: new URLSearchParams({ client_id: clientId(), client_secret: clientSecret(), code, redirect_uri: ctx.redirectUri, code_verifier: ctx.codeVerifier }),
            });
            let token: string | undefined;
            try {
                const body = (await tokenResponse.json()) as { access_token?: unknown; error?: unknown };
                token = tokenResponse.ok && !body.error && typeof body.access_token === 'string' && body.access_token ? body.access_token : undefined;
            } catch {
                token = undefined;
            }
            if (!token) throw new IdentityProviderError('provider_error', 'GitHub did not issue an access token');
            // The token is used for these calls and dropped: never stored, never logged
            const userResponse = await apiGet('/user', token);
            if (!userResponse.ok) throw new IdentityProviderError('provider_error', `GitHub answered ${userResponse.status} for the profile`);
            const user = (await userResponse.json().catch(() => undefined)) as { id?: unknown; login?: unknown; name?: unknown; avatar_url?: unknown } | undefined;
            if (!user || (typeof user.id !== 'number' && typeof user.id !== 'string')) throw new IdentityProviderError('provider_error', 'GitHub returned no profile');

            const wanted = organizations().map((o) => o.toLowerCase());
            if (wanted.length > 0) {
                const member = new Set<string>();
                for (let page = 1; page <= 5; page++) {
                    const orgs = await apiGet(`/user/orgs?per_page=100&page=${page}`, token);
                    if (!orgs.ok) throw new IdentityProviderError('provider_error', `GitHub answered ${orgs.status} for the organizations`);
                    const rows = (await orgs.json().catch(() => [])) as Array<{ login?: unknown }>;
                    for (const row of rows) if (typeof row.login === 'string') member.add(row.login.toLowerCase());
                    if (rows.length < 100) break;
                }
                if (!wanted.some((o) => member.has(o))) throw new IdentityProviderError('not_allowed', 'the account is not a member of an allowed organization');
            }

            // The primary address, only when GitHub says it is verified (a failure here means no email, not a failed sign-in)
            let email: string | undefined;
            const emails = await apiGet('/user/emails', token);
            if (emails.ok) {
                const rows = (await emails.json().catch(() => [])) as Array<{ email?: unknown; primary?: unknown; verified?: unknown }>;
                const primary = Array.isArray(rows) ? rows.find((r) => r.primary === true && r.verified === true && typeof r.email === 'string') : undefined;
                if (primary) email = String(primary.email).toLowerCase();
            }
            return {
                subject: String(user.id),
                ...(typeof user.login === 'string' && user.login ? { login: user.login } : {}),
                ...(email ? { email } : {}),
                ...(typeof user.name === 'string' && user.name ? { name: user.name } : {}),
                ...(typeof user.avatar_url === 'string' && user.avatar_url.startsWith('https://') ? { avatarUrl: user.avatar_url } : {}),
            };
        },
    };
}
