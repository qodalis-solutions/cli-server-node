# @qodalis/cli-server-plugin-identity

Sign in to the [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node) with an external provider (GitHub first), on top of the [users plugin](../users/README.md): sign-in, sign-up and linked accounts. The plugin holds the provider contract and the flow; it ships **no provider**: each one is its own plugin ([`identity-github`](../identity-github/README.md)). Implements the same contract as the .NET and Python servers (spec `web-cli/docs/superpowers/specs/2026-12-23-identity-providers-design.md`).

A person presses "Continue with GitHub" on the sign-in page, signs in at GitHub, and comes back to the server signed in: with the account their GitHub account is linked to, or (when sign-up is on) with a new one.

## Install

```bash
npm install @qodalis/cli-server-plugin-identity @qodalis/cli-server-plugin-identity-github
```

## Usage

```typescript
import { CliIdentityBuilder } from '@qodalis/cli-server-plugin-identity';
import { gitHubIdentityProvider } from '@qodalis/cli-server-plugin-identity-github';

const identity = new CliIdentityBuilder()
    .setPublicUrl('https://plugins.qodalis.com') // optional: the address providers redirect to (default: the request's own)
    .allowSignUp({ groups: ['publishers'] })      // off by default
    .addProvider(gitHubIdentityProvider({ clientId, clientSecret }))
    .build(usersPlugin);

mountPlugin(usersPlugin);
mountPlugin(identity);
```

Register the callback `<server>/api/v1/qcli/identity/github/callback` at GitHub (an OAuth app).

With the users plugin in **guard-only** or **external-auth** mode the host owns sign-in: the plugin starts no routes (it logs one warning) and `identity.active` is false.

## Builder

| Method | Default | Description |
|---|---|---|
| `addProvider(provider)` | none | An `ICliIdentityProvider` |
| `setPublicUrl(url)` | the request's origin (trusted proxy rules of the users plugin) | The address the provider redirects to |
| `setSecret(secret)` | 32 random bytes per process | Key material of the attempt cookie; **set it when several processes share one address** |
| `allowReturnOrigins(...origins)` | none | Origins other than the server's own a `returnTo` may point at |
| `allowSignUp({ groups })` | off; groups `users` | A person with no account gets one |
| `allowEmailDomains(...domains)` | any | Sign-up only for these email domains |
| `linkByEmail(on)` | off | See below |
| `passwordSignIn(on)` | on | Off: the password form answers 403 `password_sign_in_disabled` for everyone but members of `admin` |
| `onSignUp(hook)` | none | `(profile, providerId) => false \| { groups?, name? }` before a user is created |
| `setStore(store)` | in memory | An `ICliIdentityStore`: `createPostgresUsersStores(...).identityStore` for PostgreSQL |
| `build(usersPlugin)` | | `{ prefix, router, publicRoutes, module, configProviders, service, store, active, addProvider, dispose }` |

The values given in code are the **defaults of the settings** (config provider `identity`, section `settings`): `signUp`, `signUpGroups`, `linkByEmail`, `allowedEmailDomains`, `passwordSignIn`. An administrator changes them live on the Console's Config page or with `config set identity.settings.signUp true`. `publicUrl`, `secret` and `allowedReturnOrigins` are code (or environment) only.

## The flow

1. `GET /api/v1/qcli/identity/github/start?returnTo=/qcli/admin/` builds `state` and a PKCE verifier, keeps them in the cookie `qcli_identity` (HttpOnly, `SameSite=Lax`, `Secure` on https, 10 minutes, AES-256-GCM sealed with a key derived from the secret) and redirects to the provider.
2. The provider redirects to `/github/callback`. The plugin checks the cookie and the `state`, exchanges the code for the profile (the provider's access token is used for that and dropped), finds or creates the user, opens the session exactly as a password login does, and redirects to `returnTo#token=<session token>` (a fragment never reaches servers or logs). A failure redirects to `returnTo?identityError=<code>&provider=github`.
3. **Linking** (an account that is already signed in): `POST /link-intents` gives a sealed intent, the browser goes to `/start?mode=link&intent=…`, and the callback only *proves* which provider account the browser holds: it writes nothing and redirects to `returnTo?identity=confirm&provider=github&code=<sealed>`. The signed-in Console then posts the code to `POST /links/confirm`, which adds the link. A forged callback therefore cannot link someone else's account to yours (login CSRF), and nothing is kept in memory.

Failure codes: `invalid_state`, `access_denied`, `provider_error`, `not_allowed`, `sign_up_disabled`, `domain_not_allowed`, `sign_up_refused`, `account_disabled`, `already_linked`, `provider_already_linked`, `rate_limited`.

**Production: set `publicUrl`** (`setPublicUrl`, or `QCLI_IDENTITY_PUBLIC_URL`). Without it the redirect address comes from the request: behind a reverse proxy the `X-Forwarded-Proto` / `X-Forwarded-Host` entry that is `trustProxy` hops from the right (the users plugin's rule for the client address, never the client-controlled leftmost entry), else the `Host` header. A `publicUrl` is exact and independent of the proxy.

Redirects are ASCII: every character above U+007F in a `Location` is percent-encoded as UTF-8 (existing `%XX` stay). A link whose user no longer exists never blocks a new link (it is removed), and the memory store drops a user's links when the users plugin reports the user deleted. `DELETE /users/{id}/links/{provider}` on your own id behaves like the own unlink (session only, never the last sign-in method).

`returnTo` is a root-relative path (`/x`, never `//x` or `/\x`) or an absolute http(s) URL of an allowed origin, never a path under `/api` (a token fragment must not travel to an API route) and never one with `.` or `..` segments; it is checked at `start` and again at `callback`. The rules are tested with the shared vectors file `test/fixtures/2026-12-23-identity-vectors.json`.

### Who signs in

1. The account already linked to (provider, subject).
2. With `linkByEmail` on: the one user whose email equals the provider's **verified** email. It is off by default: an email match hands an existing account to whoever controls that email at the provider.
3. With sign-up on (and the email domain allowed, and `onSignUp` not refusing): a new user named after the handle (lower-case, `[a-z0-9._-]`, `-2`, `-3` when taken), with the verified email or the placeholder `<name>@<provider id>.users.invalid` (a reserved top-level domain: never a real mailbox), in `signUpGroups`, without a password. If the link cannot be saved, the user is removed again through the users plugin's own delete. A user created this way may set a password on the Account page without a current one (`PUT /users/{id}/password`, own session).

An email the provider does not mark as verified is never used. A disabled user is `account_disabled`.

## API

| Method | Path | Who | Description |
|---|---|---|---|
| GET | `/identity/providers` | public | `{ providers: [{ id, title, icon }], signUp, password }`; only configured and enabled providers; `Cache-Control: no-store` |
| GET | `/identity/{provider}/start` | public | `?returnTo=`, `?mode=signin\|link`, `?intent=`; 302 to the provider; 404 `unknown_provider`, 400 `invalid_return`, `invalid_mode`, `invalid_intent`, 429 `rate_limited` |
| GET | `/identity/{provider}/callback` | public | Always a 302 and always clears the cookie |
| GET | `/identity/links` | signed in | `{ links: [{ provider, title, icon, login, email, createdAt, lastUsedAt }], providers, hasPassword }` |
| POST | `/identity/link-intents` | session | `{ provider }` → `{ intent, expiresIn: 120 }`: a sealed intent (120 s, bound to the user and provider): navigate to `/start?mode=link&intent=…` |
| POST | `/identity/links/confirm` | session | `{ code }` from the callback's redirect → `{ link }`; 400 `invalid_code`, 403 `forbidden` (started by another account), 409 `already_linked` / `provider_already_linked` |
| DELETE | `/identity/links/{provider}` | session | 204; 409 `last_sign_in_method` (no password and the only link; checked and deleted in one atomic step); 404 `not_linked` |
| GET | `/identity/users/{id}/links` | `users:read` | The links of a user |
| DELETE | `/identity/users/{id}/links/{provider}` | `users:update` | Removes a link (no last-method check), only for a user the caller can act on (the users routes' rule) |

**API tokens never change sign-in methods**: `link-intents`, `links/confirm` and the own unlink need a session (403 `API tokens cannot change sign-in methods`); reading links and the administrator routes accept tokens with the permissions.

Errors are `{ "error": "<text>", "code": "<code>" }`. `/start` and `/callback` allow 30 a minute per client address, `/link-intents` and `/links/confirm` 10 a minute per user. **The limits are per process** (behind several processes each has its own count). The routes under a provider's id are public on a protected server for the providers registered when the plugin is mounted, and for the ones added later through `identity.addProvider` (the server opens their `start` and `callback`).

Intents and link codes are sealed with the key derived from the secret (nothing is kept in memory), so they work across processes that share the `secret`. **Without a `secret`** a random per-process key is used and one warning is logged at start: sign-in attempts then only survive within one process.

## Terminal and audit

`identity providers` (id, title, configured, enabled), `identity links [--user <name>]`, `identity unlink <provider> [--user <name>]` (another user's: `users:read`, `users:update`, and only a user you can act on). A server that is not protected lets a caller-less terminal do everything; on a protected one it must sign in. Your own unlink needs a session, not an API token.

Audit events (the users plugin's log): `identity.signIn`, `identity.signUp`, `identity.link` (when the link is confirmed), `identity.unlink`, `identity.failed` (code, provider, address), next to the usual `login` and `user_created`.

## Storage

Links are kept in memory by default (lost on a restart; a user who signed up through a provider and has no password then cannot come back, so keep them in a database in production). With [`users-postgres`](../users-postgres/README.md):

```typescript
const stores = createPostgresUsersStores(process.env.DATABASE_URL!);
await stores.init();
new CliIdentityBuilder().setStore(stores.identityStore)...
```

Table `QcliIdentities` (`Id` uuid, `UserId` → users with `ON DELETE CASCADE`, `Provider`, `Subject`, `Login`, `Email`, `CreatedAt`, `LastUsedAt`; unique (`Provider`, `Subject`) and (`UserId`, `Provider`)).

## Writing a provider

```typescript
const myProvider: ICliIdentityProvider = {
    id: 'acme', title: 'Acme', icon: 'key',
    configured: () => true,
    authorizeUrl: ({ redirectUri, state, codeChallenge }) => `https://sso.acme.test/authorize?...`,
    profile: async ({ redirectUri, query, codeVerifier }) => ({ subject: '42', login: 'mona', email: 'mona@acme.test' /* only when verified */ }),
};
```

Throw `IdentityProviderError('not_allowed', '...')` to refuse a person; any other failure is `provider_error` (logged, never shown). `configProviders` brings the provider's own settings.

## Install from the dashboard

An entry (`qodalis.entry`, `dist/plugin.js`, order 72) loads after the users plugin and shares the `identity` service the provider plugins register on (`identity-github`, order 73). Settings: provider `identity` (above). Code options: `publicUrl`, `secret`, `allowedReturnOrigins`, `onSignUp`, `store`, `providers` (also the environment: `QCLI_IDENTITY_PUBLIC_URL`, `QCLI_IDENTITY_SECRET`, `QCLI_IDENTITY_RETURN_ORIGINS`). The links use the store `users-postgres` shares (`identity.store`).

```typescript
builder.addPlugin(usersPluginEntry, { defaultAdminPassword });
builder.addPlugin(identityPluginEntry, { signUp: true, secret });
builder.addPlugin(gitHubIdentityPluginEntry, { clientId, clientSecret });
```

## Health

Every sign-in provider is listed in the server's health list at start as `identity:<provider id>` (name `Sign-in: <title>`, description `<title> sign-in`): `unknown` until its first profile read, `ok` after one, `failing` when the provider could not be read; a person's refusal (access denied, not allowed) says the provider answered and does not fail it.
