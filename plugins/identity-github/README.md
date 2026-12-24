# @qodalis/cli-server-plugin-identity-github

"Continue with GitHub" for the [identity plugin](../identity/README.md) of the [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node): OAuth authorization code with PKCE (S256), the profile and primary verified email, an optional organization allow-list.

## Install

```bash
npm install @qodalis/cli-server-plugin-identity @qodalis/cli-server-plugin-identity-github
```

Create an OAuth app at GitHub (Settings → Developer settings) with the callback `<server>/api/v1/qcli/identity/github/callback`.

## Usage

```typescript
import { gitHubIdentityProvider } from '@qodalis/cli-server-plugin-identity-github';

new CliIdentityBuilder().addProvider(gitHubIdentityProvider({ clientId, clientSecret })).build(usersPlugin);
```

| Option | Default | Description |
|---|---|---|
| `clientId`, `clientSecret` | none | The OAuth app. Without both the provider is not offered |
| `scopes` | `read:user user:email` | `read:org` is added with `allowedOrganizations` |
| `allowedOrganizations` | any | The person must be a member of one of these organizations (`GET /user/orgs`), else the sign-in fails with `not_allowed`. It **fails closed** for an organization that restricts OAuth app access: until the app is approved there, its members are `not_allowed` |
| `baseUrl`, `apiUrl` | `https://github.com`, `https://api.github.com` | A GitHub Enterprise server (or the fake of a test) |
| `timeoutMs` | 10000 | Per request to GitHub |
| `enabled` | true | Offer the button |

The email is the primary address **GitHub marks verified** (`GET /user/emails`); without one the profile has no email. The subject is the numeric account id. The access token is used for the calls of the callback and then dropped: never stored, never logged.

## Settings

Config provider `identity-github` (section `settings`), edited on the Console's Config page or with `config set`: `clientId`, `clientSecret` (a secret, never returned), `enabled` (default true), `allowedOrganizations`. Options given in code are the defaults.

## Install from the dashboard

The entry (`qodalis.entry`, `dist/plugin.js`, order 73) requires the identity plugin and registers the provider on it. Options: `baseUrl`, `apiUrl`, `scopes`, `timeoutMs`; the settings above are also options (their defaults).

```typescript
builder.addPlugin(gitHubIdentityPluginEntry, { clientId, clientSecret });
```
