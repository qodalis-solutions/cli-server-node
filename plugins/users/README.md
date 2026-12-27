# @qodalis/cli-server-plugin-users

User management plugin for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Adds REST endpoints for authentication, users, groups with permissions, sessions and API tokens, backed by swappable storage interfaces with in-memory defaults. It is the server side of the `@qodalis/cli-users` plugin's *server mode* and implements the same contract as the .NET and Python servers. It records its events in the [audit plugin](../audit/README.md) (`@qodalis/cli-server-plugin-audit`), which it adds and serves at `/audit`.

## Install

```bash
npm install @qodalis/cli-server-plugin-users
```

## Quick Start

```typescript
import { createCliServer } from '@qodalis/cli-server-node';
import { CliUsersBuilder } from '@qodalis/cli-server-plugin-users';

const { mountPlugin } = createCliServer({ /* ... */ });

const usersPlugin = new CliUsersBuilder()
    .setDefaultAdminPassword('admin')
    .setSessionTimeout(30 * 60 * 1000)
    // Publishes its events (and `session-kicked`) on the server's event bus, handed over by mountPlugin
    .build();

mountPlugin(usersPlugin);      // mounted at usersPlugin.prefix (/api/v1/qcli)
await usersPlugin.ready;       // optional: seeding done (requests wait for it anyway)

// On shutdown
usersPlugin.dispose();
```

Mounting the plugin protects the **whole** CLI server by default (`protectServer`): every `/api/...` route and WebSocket then requires a users session — see *Server protection* below.

`build()` is synchronous; seeding runs in the background and is exposed as `ready`. Seeding creates the built-in groups `admin` (`["*"]`) and `users` (`["commands:execute"]`) when missing and, unless an auth adapter is configured, a `root` user (`root@localhost`, group `admin`) when the user store is empty. Without `setDefaultAdminPassword` a random 16-character password is generated and printed once to the process's stderr (written directly, not through `console`, so it never reaches the admin plugin's log buffer or the log/event sockets), and root must change it at first login (`mustChangePassword`). An explicit well-known password (`root`, `admin`, `password`) logs a warning.

## Builder

| Method | Default | Description |
|--------|---------|-------------|
| `setDefaultAdminPassword(pw)` | `'root'` | Password of the seeded `root` user |
| `setUserStore(store)` / `setSessionStore` / `setCredentialStore` / `setAuditStore` / `setGroupStore` / `setApiTokenStore` | in-memory | Custom storage (`setAuditStore`: the store of the audit plugin it adds) |
| `setAuditPlugin(plugin)` | built by the plugin | Record events in, and serve, the host's own audit plugin (`new CliAuditBuilder()...build()`) |
| `setAllowNonExpiringTokens(bool)` | `false` | Allow API tokens created with `expiresInDays: null` (never expire) |
| `setLinkApprovalUrl(url)` | `/qcli/admin/link` | The page where users approve a terminal's link request (absolute or root-relative; `{code}` is replaced, otherwise `?code=` is appended) |
| `setAuthAdapter(fn)` | — | Delegate authentication to the host app; `fn` may be sync or async (see below) |
| `allowApiTokens(bool = true)` | `false` | With an auth adapter, also accept API tokens and terminal links (see [API tokens with an auth adapter](#api-tokens-with-an-auth-adapter)) |
| `setReadOnlyUsers(bool = true)` | `false` | The host owns the users: user writes answer `501` (see [Read-only stores](#read-only-stores)) |
| `setReadOnlyGroups(bool = true)` | `false` | The host owns the groups: group writes answer `501` |
| `setSessionTimeout(ms)` | 30 min | Idle timeout; checked on every request, `lastActivity` slides |
| `setMaxLoginAttempts(n)` | 5 | Consecutive failures before lockout (each within the lockout duration of the previous one; an older count resets) |
| `setLockoutDuration(ms)` | 5 min | Lockout duration, and how long a failure count below the threshold is remembered |
| `setMinPasswordLength(n)` | 8 | Password policy (max length is always 1024) |
| `setServerAccessPermission(name)` | none | A permission every account needs to use the server at all, see [Server access permission](#server-access-permission) (also the `serverAccessPermission` setting) |
| `setMaxSessionLifetime(ms)` | 12 h | Absolute session lifetime; `expiresAt` = min(idle, absolute) |
| `setProtectServer(bool)` | `true` | Protect every server route and socket when mounted |
| `setAllowedOrigins(list)` | server's | Origins accepted for adapter/cookie-mode state changes (CSRF) |
| `setTrustProxy(bool \| hops)` | `false` | Trusted proxy hops (`true` = 1): client IP = `X-Forwarded-For` entry at index `len - hops` (rightmost with one hop) |
| `setIpRateLimit(max, windowMs)` | 20 / min | Per-IP limit on login, verify-password and self password change |
| `setCleanupInterval(ms)` | 5 min | Background sweep of expired sessions |
| `setGuardOnly(bool = true)` | `false` | Guard-only mode for a second service that only validates tokens (see [Guard-only mode](#guard-only-mode)) |
| `setOptions(options)` | — | Same options as a plain object |

The result exposes `prefix`, `router`, `ready`, `authService`, `directory`, the six stores (including `apiTokenStore`), `auditPlugin` (the audit plugin it records in and serves), `serverAuth` (the server/admin auth provider), `apiTokens` (tokens the host creates for its users, see [Host tokens](#host-tokens-userspluginapitokens)), `requireAuth()`, `requirePermission(...perms)`, `requireHostToken(...perms)`, `setTokenUsageProvider(provider)`, `getUser(id)`, `guardOnly` and `dispose()`.

## Events

The plugin publishes on the server's event bus (`build(eventBus)`, or the server's bus once mounted; a raw broadcast
function passed to `build()` still relays `session-kicked`, and the events then go to the server's bus when mounted):

| Type | Fields | Audience |
|---|---|---|
| `user:created`, `user:updated`, `user:deleted` | userId, username, actor | `users:read` |
| `group:created`, `group:updated`, `group:deleted` | group (its name), actor | `groups:read` |
| `token:created`, `token:revoked` | tokenId, name, userId, actor | `tokens:read` or the token's owner |
| `session:opened`, `session:closed` | userId, username, sessionId | `sessions:read` |

`user:updated` covers profile, password, enabled/disabled and group membership changes (a deleted group publishes
`user:updated` for each former member). `session:closed` covers sign-out, expiry and kicks; deleting a user publishes
`token:revoked` for each of its tokens. Events are published from the services every caller goes through, so the
REST API and a host's own calls publish alike. The audit plugin it serves publishes `audit:recorded`.

## Server protection

`mountPlugin(usersPlugin)` (or `createCliServer({ auth: usersPlugin.serverAuth })`) protects every CLI server route and socket. Public: `POST /api/v1/qcli/sessions`, version discovery and capabilities.

| Surface | Permission |
|---|---|
| `GET /commands` | authenticated |
| `POST /execute`, `/execute/stream` | `commands:execute` + the processor's `requiredPermissions` |
| fs read / write | `files:read` / `files:write` |
| data explorer | `data:query` (shared saved queries also `data:manage`) |
| jobs read / manage | `jobs:read` / `jobs:manage` |
| audit log read / clear | `audit:read` / `audit:clear` |
| events / logs / shell WebSocket | authenticated / `logs:read` / `shell:execute` (an open shell is closed with 4401 when its session ends or loses `shell:execute`) |
| the Qodalis Console (`setAuthProvider`) | `admin:access` |

WebSockets take a single-use ticket: `POST /sessions/ws-ticket` → `201 { ticket, expiresIn: 30 }`, then `?ticket=<ticket>` on the upgrade URL (bound to the session, 30 s, consumed on first use). Bearer tokens are not accepted in WS query strings. `session-kicked` is sent only to sockets of the affected user. Events and logs sockets authenticated with a stored session are bound to it: when the session ends (logout, revoke/kick, user disabled or deleted, a password change becoming required, idle/absolute expiry) the socket is closed with 4401 `session ended`; for a revoke the events socket first receives `session-kicked`. Bound sockets are re-checked on every session/user/group change and after each expired-session sweep (`setCleanupInterval`, default 5 minutes). Sockets opened through an external auth adapter are re-checked through the adapter (see [External auth adapter](#external-auth-adapter)). Host routes can use `usersPlugin.requireAuth()` / `usersPlugin.requirePermission('deploy:run')`: 401/403 for auth failures (errors with a numeric `status` keep it and their message), while unexpected errors (e.g. a failing store or adapter) are logged and answered with 500 `{ "error": "internal server error" }`.

While a user has `mustChangePassword` (checked before the server access permission), only `GET/DELETE /sessions/current` and `PUT /users/{self}/password` work; everything else answers `403 { "error": "password change required" }`.

### Server access permission

By default a signed-in account without any permission can still read the routes that need none (the commands list, the permission catalog, group names). `setServerAccessPermission('store:access')` (option `serverAccessPermission`, also the `serverAccessPermission` setting of the `users` config provider, changeable at run time, empty = none) closes that: a **signed-in** caller (session or `cli` API token) who does not hold the permission (through their groups; `*` and members of `admin` hold it; permission aliases apply) is refused on every route and socket the server protects with `403 { "error": "forbidden: this account cannot use this server", "code": "server_access" }`. Order of checks: authentication (401) → password change required → server access → the route's own permission. Public routes (no sign-in: sign-in itself, version, capabilities, health) are not affected, nor are `host` tokens and the host's own guards (`requireAuth`, `requirePermission`, `requireHostToken`: check the permission yourself when you want the rule there).

Still allowed without the permission (**self-service**): `GET /api/v1/qcli/auth/me` (the Console's account status: the body carries `"serverAccess": false` for such a caller, `true` otherwise, and the field exists only when the option is set), `DELETE /sessions/current` (sign-out), `PUT /users/{own id}/password`, the caller's own API tokens (`/tokens`, unchanged rules), the identity plugin's own-account routes (`/identity/links`, `/link-intents`, `/links/confirm`, `DELETE /links/{provider}`), and the routes a host or plugin registers as self-service: `createCliServer(...).builder.addSelfServiceRoute('GET', '/api/v1/qcli/my/status')` (a path ending in `/*` is a prefix; exact method), or `selfServiceRoutes: ['GET /prefix/path']` on a mountable plugin (entries under its own prefix, else `invalid self-service route: <entry>` at mount). A self-service route still needs sign-in and its own permission. Socket upgrades are refused the way a missing permission is (events and logs: HTTP 403; shell and plugin sockets: close code 4403), and an open socket is closed with 4401 `permission removed` when its account loses access. A ticket (`POST /sessions/ws-ticket`) is not self-service, so such an account cannot open any socket.

Details: self-service means the caller's own things, so without access `PUT /users/{id}/password` works only when `{id}` resolves to the caller's own account (403 `server_access` otherwise, even with `users:update`), and `/tokens` shows and revokes the caller's own tokens only (`?all=true` and another user's token: 403 `server_access`, even with `tokens:read` / `tokens:revoke`). Members of the group `admin` and `*` always have access, whatever the group's permissions, and the config API refuses to set `serverAccessPermission` to a permission the caller does not hold (400, `errors.serverAccessPermission`; an empty value is always accepted), so nobody locks themselves out. Only a server the plugin protects (`protectServer`) applies the rule; on an unprotected one it is ignored and `auth/me` has no `serverAccess`. Where a public route takes an optional sign-in (a plugin's public prefix), an account without access is anonymous. Open events and logs sockets are re-checked like the shell and closed with 4401 `permission removed`. `serverAccess` is also on `auth/me` when the host signs users in (external adapter). `host` tokens are never subject to the rule, but host routes mounted on the CLI app under the gate are refused for accounts without access like any other route, and a `cli` token scoped without the access permission is refused everywhere once the option is on.

## Settings at runtime

The plugin result carries the `users` [config provider](../../README.md#config-providers) (`configProviders`,
registered by `mountPlugin`):

| Section | Settings | Writable |
|---|---|---|
| `sessions` | `sessionTimeout` (1m-30d), `maxSessionLifetime` (1m-365d) | yes |
| `security` | `maxLoginAttempts` (1-100), `lockout` (1s-1d), `minPasswordLength` (1-1024) | yes |
| `serverAccess` | `serverAccessPermission` (a permission name, empty = none) | yes |
| `access` | `protectServer`, `signIn` (`users`, `external`, `guard-only`), `allowNonExpiringTokens`, `apiTokensWithExternalAuth`, `usersReadOnly`, `groupsReadOnly` | no (set in code) |

Changes apply at once (the auth service reads them on every sign-in, request and password change) and are kept in the
server's config store, or in the provider's own with `new CliUsersBuilder().setConfigStore(store)` (the host's
`config.stores.users` still wins). Config changes are audited as `config.update` in the plugin's audit log (`target`
`config:<provider>.<section>`, `properties.changes` with old and new values, secrets as `***`); grant `config:read`
and `config:write` through groups (`admin` has them through `*`).

## Permissions

Groups carry `permissions` (`resource:action`, `*` wildcards, case-insensitive — same semantics as `cliPermissionMatches` in `@qodalis/cli-core`). A user's effective permissions are the union of their groups' permissions; group names are case-insensitive. Built-in permissions: `users:read|create|update|delete`, `groups:read|create|update|delete`, `sessions:read|revoke`, `audit:read|clear`, `tokens:read|revoke`.

The session references the user by id; the **live** user and permissions are resolved on every request, so group/disabled changes apply immediately.

### Permission catalog

The server keeps a catalog of known permissions (`builder.permissions` in `@qodalis/cli-server-node`), served by `GET /permissions` so clients can offer them when creating a token. Each entry is `{ name, description, group, surface }`, `surface` being `cli` (the CLI's routes) or `host` (the host application's routes). Core registers its 11 entries (`commands:execute`, `shell:execute`, `files:read|write`, `data:query`, `jobs:read|manage`, `logs:read`, `admin:access`, `audit:read|clear`); mounting this plugin adds its 12 (`users:*`, `groups:*`, `sessions:read|revoke`, `tokens:read|revoke`; `USERS_PERMISSION_ENTRIES`) as `cli`; the host adds its own with `builder.addPermissions([...])` (`host` by default). The list order is every `cli` entry in registration order, then every `host` entry. A name registered twice (case-insensitive), including a host entry named like one of this plugin's, fails startup with `permission already registered: <name>`.

The catalog is for choosing, not for validation: `cli` tokens and groups still accept any valid permission string, wildcards and commands' own permissions included. Only `host` tokens are checked against it.

## API Endpoints

Mounted under `/api/v1/qcli`; protected routes expect `Authorization: Bearer <token>`. Paths work with and without a trailing slash. Errors are always `{ "error": "<message>" }`. Missing/invalid auth → 401, missing permission → 403.

| Endpoint | Requirement | Notes |
|----------|-------------|-------|
| `POST /sessions` | public | Login `{ username, password }` (name or email) → `201 { token, session }`; disabled → 403, locked → 429 |
| `GET /sessions/current` | authenticated | `{ id, user, permissions, loginTime, lastActivity, expiresAt, usersReadOnly, groupsReadOnly }` |
| `DELETE /sessions/current` | authenticated | Logout (204) |
| `GET /sessions` | `sessions:read` | Sessions (never tokens), `current` flag |
| `DELETE /sessions/:id` | `sessions:revoke` or own session | 204, broadcasts `session-kicked` |
| `GET /users` | `users:read` | `?query=&skip=&take=` |
| `GET /users/:idOrName` | `users:read` or self | |
| `GET /users/:idOrName/permissions` | `users:read` or self | `{ userId, groups, permissions }` |
| `POST /users` | `users:create` | `{ name, email, groups?, password?, disabled?, homeDir?, data? }` → 201 |
| `PUT /users/:idOrName` | `users:update`; self: `email`, `data` only | → 200 |
| `DELETE /users/:idOrName` | `users:delete` | 204 |
| `PUT /users/:idOrName/password` | self (with `currentPassword`) or `users:update` | `{ password, currentPassword? }` → 204 |
| `POST /users/:idOrName/verify-password` | self or `users:update` | `{ password }` → `{ valid }`; failures count toward lockout |
| `GET /groups`, `GET /groups/:name` | authenticated | |
| `GET /groups/:name/members` | `groups:read` or member | `User[]` |
| `POST /sessions/ws-ticket` | authenticated | `201 { ticket, expiresIn: 30 }` |
| `POST /groups` | `groups:create` | `{ name, description?, permissions? }` → 201 |
| `PUT /groups/:name` | `groups:update` | `{ description?, permissions? }`; `admin` permissions → 409 |
| `DELETE /groups/:name` | `groups:delete` | built-in → 409 |
| `POST /groups/:name/members/:idOrName` | `groups:update` | 204 (`PUT` accepted as a legacy alias) |
| `DELETE /groups/:name/members/:idOrName` | `groups:update` | 204 |
| `GET /permissions` | authenticated | The catalog entries you hold (wildcards match), what you may put on a token; `?all=true` (requires `users:read`, else `403 permission denied: users:read`) lists every entry; other `all` values → 400 `all must be true or false` |
| `GET /tokens` | authenticated | Own API tokens; `?all=true` (requires `tokens:read`) lists every user's |
| `POST /tokens` | authenticated, **session only** | `{ name, expiresInDays?, permissions?, audience? }` → `201 { token, apiToken }` (see [API tokens](#api-tokens)) |
| `DELETE /tokens/:id` | owner or `tokens:revoke` | 204; unknown or someone else's token without `tokens:revoke` → 404 |
| `POST /link` | public, 10 per minute per address | `{ client, permissions? }` → `201 { linkId, userCode, verificationUrl, expiresIn, interval }` (see [Linking a terminal](#linking-a-terminal)) |
| `GET /link/:linkId` | public | `{ status: 'pending' \| 'denied' }`, or `{ status: 'approved', token, userName, expiresAt }` once; 404 `{ status: 'expired' }` |
| `GET /link/code/:userCode` | authenticated | The request the approval page shows |
| `POST /link/code/:userCode/approve` \| `deny` | **session only** (approve) | Approve creates the approver's API token for the terminal; deny → 204 |
| `GET /audit` | `audit:read` | The audit plugin's API: `?event=&username=&actor=&limit=&offset=`, newest first (`actor`: who did it, case-insensitive); without a `limit` the newest 100, at most 1000 |
| `DELETE /audit` | `audit:clear` | 204; records `audit_cleared` with the caller |

### Protections and cascades

- Duplicate user name/email (one shared namespace) or group → 409; unknown referenced group → 400 `unknown group: x`.
- No privilege escalation: granting permissions, adding to groups, or acting on a user (name/groups/disabled, password reset, delete, session revoke) requires holding every permission involved; otherwise 403 (`cannot grant permissions you do not hold: …` / `insufficient privileges for this user`).
- Validation (400): names 1–64 `[A-Za-z0-9][A-Za-z0-9._@-]*`, email `local@domain` ≤ 254, permissions ≤ 128 chars (≤ 100 per group), description ≤ 256, `data` ≤ 16 KB, no control characters; request bodies ≤ 1 MB.
- An admin password reset makes the password temporary (`mustChangePassword`) unless the body has `"temporary": false`, and clears the target's lockout.
- You cannot delete yourself; the last enabled member of `admin` cannot be deleted, disabled or removed from `admin` (409).
- Deleting a group removes it from every user. Deleting a user deletes its credentials and revokes its sessions. Disabling a user revokes its sessions. A password change by the user revokes their other sessions; by someone else, all of the target's sessions.
- Every revoked session is broadcast as `{ "type": "session-kicked", "data": { "sessionId", "userId", "reason" } }`.

### Credentials

Passwords are hashed with PBKDF2-HMAC-SHA256 (100,000 iterations, 16-byte salt, 32-byte key, at most 4 concurrent hashes), stored as `pbkdf2$100000$<saltB64>$<hashB64>` and compared in constant time. After 5 consecutive failures an account is locked for 5 minutes (`429 { "error": "account locked, try again later" }`); attempts are reserved before hashing so concurrent requests cannot exceed the limit, and unknown usernames are tracked and locked the same way (with a dummy hash for equal timing). Session stores only keep `SHA-256(token)`.

In adapter/cookie mode, state-changing requests without a bearer header must come from an `Origin` in `allowedOrigins` or from the server's own origin (same-origin, e.g. the bundled Qodalis Console) (CSRF), otherwise 403.

### Audit log

The audit log is the [audit plugin](../audit/README.md)'s: its entries, store and API. The users plugin adds it (`usersPlugin.auditPlugin`), serves its API at `/audit` behind the users sign-in and lists it among the installed plugins, so hosts that only add the users plugin keep their audit log. `setAuditStore(store)` sets its store; a host that builds the audit plugin itself passes it with `setAuditPlugin(auditPlugin)` (mounting it too is fine: it is the same plugin). The contract (`AuditEntry`, `AuditQueryOptions`, `ICliAuditStore`, `pruneAudit`) is in `@qodalis/cli-server-abstractions`; this package still re-exports it, with `InMemoryAuditStore` and `CliAuditBuilder`.

Entries carry `userId` / `actorId` when known. `login_failed` entries are capped separately (last 200).

`login`, `login_failed`, `logout`, `token_created`, `token_revoked` (details: token name and id), `user_created`, `user_updated`, `user_deleted`, `user_disabled`, `user_enabled`, `password_changed`, `group_created`, `group_updated`, `group_deleted`, `group_member_added`, `group_member_removed`, `session_revoked`, `audit_cleared`, `shell_opened`, `shell_closed` (written by the CLI server's shell; `metadata: { mode, sessionId, durationMs, reason, exitCode? }`, never the command text) — with `actor` set to the acting user. The group events set `target: "group:<name>"`. The host can record its own events with `authService.audit({ event, username, actor, target, properties })` (`target`: what the event is about when it is not a user; `properties`: the host's own values). The in-memory store keeps the last 1000 entries; a store may implement `prune(before)` to delete old entries (`pruneAudit(store, before)`; the in-memory store implements it).

## API tokens

API tokens are long-lived, revocable bearer tokens for MCP clients, CI and scripts (sessions expire and need a password sign-in). A token looks like `qcli_pat_` + 43 base64url characters; only its SHA-256 is stored, and it is shown **once**, when created.

```bash
# sign in, then create a token (sessions only: an API token cannot create tokens)
curl -X POST http://localhost:8047/api/v1/qcli/tokens \
     -H "Authorization: Bearer <session token>" -H "Content-Type: application/json" \
     -d '{ "name": "claude", "expiresInDays": 30, "permissions": ["commands:execute"] }'
# → 201 { "token": "qcli_pat_…", "apiToken": { "id", "name", "userId", "userName", "createdAt", "expiresAt", "lastUsedAt": null, "audience": "cli", "permissions": [...] } }
```

- `name`: 1-64 characters of `[A-Za-z0-9._ -]`, unique per user (case-insensitive; duplicate → 409).
- `expiresInDays`: integer 1-365, default 90; `null` (never expires) only with `setAllowNonExpiringTokens(true)`, otherwise 400.
- `permissions` (optional scope): valid permission strings covered by your current permissions (else `403 forbidden: cannot grant <perm>`). The token's effective permissions are your **live** permissions, narrowed to the scope entries you still hold.
- `audience` (optional): absent or `"cli"`. `"host"` → 400 `host tokens can only be created by the host application`; any other value → 400 `audience must be cli or host`. Every token view carries `audience` (`"cli"` or `"host"`), after `lastUsedAt`.
- At most 20 (non-expired) tokens per user (400), both audiences counted together. Views never contain the token or its hash; `lastUsedAt` is updated at most once a minute.

To offer the right choices, read `GET /permissions` first: its entries are exactly those you may grant.

`Authorization: Bearer qcli_pat_…` works wherever a session token does (server routes, the MCP endpoint, WS tickets). Unknown, revoked or expired tokens and disabled/deleted users → 401; `mustChangePassword` → 403 as for sessions. With a token, `GET`/`DELETE /sessions/current` → 404 `not a session` and password changes → `403 forbidden: API tokens cannot change passwords`. Sockets opened with a token identity close with 4401 `session ended` when the token is revoked or expires, or the user is disabled. Deleting a user deletes their tokens; disabling a user makes them fail without deleting them.

To use a token with an MCP client, see the core server's [MCP endpoint](../../README.md#mcp-endpoint):

```bash
claude mcp add --transport http qcli http://localhost:8047/api/qcli/mcp --header "Authorization: Bearer <token>"
```

### Host tokens (`usersPlugin.apiTokens`)

A host application can issue tokens for its own API to its users, on its own pages, without opening the console, the Console or the CLI's routes to them. Register the permissions its routes check, guard the routes, and create `host` tokens through the plugin:

```typescript
const cli = createCliServer({
    configure: (b) =>
        b.addPermissions([
            { name: 'rates:read', description: 'Official exchange rates', group: 'Rates' },
            { name: 'banks:read', description: 'Banks and their buy and sell rates', group: 'Rates' },
        ]),
});
cli.mountPlugin(usersPlugin);
app.get('/api/rates', usersPlugin.requirePermission('rates:read'), handler);

const { token, apiToken } = await usersPlugin.apiTokens.create(user.id, {
    name: 'my app',
    audience: 'host',
    permissions: ['rates:read'],
});
```

`usersPlugin.apiTokens` (`ApiTokenManager`) applies the same validation, limits, audit entries (`token_created`, `token_revoked`) and events (`token:created`, `token:revoked`) as the HTTP routes. Errors are `HttpError`s with the status and text the route would answer:

| Method | Result |
|---|---|
| `create(userId, { name, expiresInDays?, neverExpires?, permissions?, audience?, actor? })` | `{ token, apiToken }`, as `POST /tokens` |
| `list(userId)` | the user's token views, oldest first, both audiences; `[]` for an unknown user |
| `revoke(userId, tokenId, actor?)` | `true` once revoked; `false` when the token does not exist or belongs to another user |
| `grantablePermissions(userId, audience = 'cli')` | the catalog entries the user holds (`host`: only the `host`-surface ones); unknown user → 404 |

`create` checks, in order (first failure wins):

1. An auth adapter without `allowApiTokens()` → 501 `Authentication is managed by the host application`.
2. Unknown user → 404 `user not found` (users are matched by id only); a disabled user → 403 `account disabled`.
3. `audience` other than `cli`/`host` → 400 `audience must be cli or host`.
4. Name and expiry as `POST /tokens`. `expiresInDays` defaults to 90; `neverExpires: true` needs `setAllowNonExpiringTokens(true)` (else 400 `non-expiring tokens are not allowed`) and never goes with `expiresInDays` (400 `expiresInDays and neverExpires cannot both be set`).
5. Permission syntax as `POST /tokens`.
6. `host` only: permissions are required (400 `host tokens need permissions`), and each must be a `host`-surface catalog entry (case-insensitive; wildcards never match; else 400 `not a host permission: <p>`). Entries are stored with the catalog's spelling (`RATES:READ` → `rates:read`).
7. Each entry must be held by the user's live permissions (wildcards in the user's groups count) → else 403 `forbidden: cannot grant <p>`.
8. Duplicate name → 409 `token '<name>' already exists`; more than 20 tokens → 400 `a user may have at most 20 tokens`.

`actor` names the audit entry's actor (default the owner). A missing or empty `userId` throws a `TypeError` in every method, before any store is read.

**Where a host token works.** A `host` token is refused with `403 { "error": "forbidden: host tokens cannot use CLI routes" }` on every CLI route, whatever the route requires and also once its live permissions have shrunk to none, whether or not the server is protected (`setProtectServer`):

- every authenticated route of this plugin (`/users`, `/sessions`, `/groups`, `/audit`, `/tokens`, `/permissions`, the link approval routes) and of the Qodalis Console. Public routes are not checked: sign-in (`POST /sessions`), `POST /link` and `GET /link/:linkId` answer a request with a host token as they answer one without it, as do version discovery and capabilities;
- the core routes (`/api/qcli/...`, `/api/v1/qcli/...`, the MCP endpoint) and every route of a plugin mounted with `cli.mountPlugin(plugin)` (its `prefix` and `consolePrefix`). A router you mount yourself with `app.use(...)` is a host route;
- the sockets: a host token cannot get a ticket (`POST /sessions/ws-ticket` refuses it). Presented as `Authorization: Bearer` on the upgrade, the events and logs sockets answer an HTTP 403 at the upgrade, and the shell opens and closes with 4403 and the same text.

It is accepted only by `usersPlugin.requireAuth()`, `usersPlugin.requirePermission(...)` and `usersPlugin.requireHostToken(...)`, which check its permissions against the user's live permissions as for any token (403 `forbidden: missing permission <perm>`). The catalog is checked only when the token is created: a host that later stops registering an entry does not invalidate existing tokens.

On a protected server, a host token on a host route under `/api` passes the server's auth gate unauthenticated, for the route's guard to decide. A host route **without** a guard sees no identity (`req.qcliServerAuth` unset) and `req.qcliHostToken === true`, so guard every route that serves host tokens. Sessions and `cli` tokens are unaffected.

### The caller on guarded routes (`req.qcliCaller`)

`requireAuth()`, `requirePermission(...)` and `requireHostToken(...)` set `req.qcliCaller` for your handler (next to `req.qcliAuth`, which keeps working):

```typescript
app.get('/v1/rates', usersPlugin.requireHostToken('rates:read'), (req, res) => {
    const { userId, userName, tokenId, audience, permissions } = req.qcliCaller!;
    res.json(rates.for(userId));
});
```

`tokenId` and `audience` are `null` for a session or an auth-adapter sign-in; `audience` is `cli` or `host` for a token (anything stored that is not exactly `cli` reads as `host`). `permissions` are the live effective permissions, narrowed to the token's scope.

### Routes only host tokens may call (`requireHostToken`)

`usersPlugin.requireHostToken(...permissions)` authenticates as the other guards (401 `unauthorized`, 401 `invalid or expired token`, 403 `password change required`), then refuses a session, an auth-adapter sign-in or a `cli` token with **403 `forbidden: a host token is required`**, and only then checks the permissions (403 `forbidden: missing permission <perm>`). `requireAuth` and `requirePermission` do not change. For per-account quotas and usage on such routes, use the [public-api plugin](../public-api/README.md)'s guard.

### Token usage on token views

`usersPlugin.setTokenUsageProvider(provider)` registers `(tokenIds: string[]) => Promise<Record<string, ApiTokenUsage>>` (`null` removes it). With a provider, `GET /tokens` (own and `?all=true`) and `apiTokens.list` add `usage` as the last key of every view: `{ today, last30Days, days: [{ date: 'yyyy-MM-dd', requests }] }`, 30 UTC days oldest first. The provider is called once per list with every id; when it fails the error is logged and the views are returned without `usage`. `POST /tokens` and `apiTokens.create` never include it. The public-api plugin registers a provider; without one nothing changes.

### Guard-only mode

A second service (say a public API on its own host) can validate the tokens of the service that manages users, over the same stores:

```typescript
const cli = createCliServer({ cliRoutes: false }); // none of the CLI's routes or sockets
cli.builder.addPermissions([{ name: 'rates:read', description: 'Exchange rates', group: 'Rates' }]);
const users = new CliUsersBuilder().setOptions({ userStore, groupStore, apiTokenStore, sessionStore }).setGuardOnly().build();
cli.mountPlugin(users); // logs: [qcli] CLI routes are turned off; /api/v1/qcli is not mounted
cli.app.get('/v1/rates', users.requireHostToken('rates:read'), handler);
```

In guard-only mode the plugin serves no routes (sign-in, users, groups, sessions, tokens, permissions, link, audit), seeds nothing (no `root`, no built-in groups), does not protect the server and does not sweep the shared session store. The guards and `apiTokens` stay. It is accepted only by a server without CLI routes: mounting it (or `setAuth`, `createCliServer({ auth })`) on a server with CLI routes throws `guard-only needs cliRoutes: false`, so the CLI routes are never left open without sign-in.

**Create and revoke tokens from one service only.** Token names and the 20-token limit are checked in the process that creates the token; several services may validate tokens over shared stores, but only one should create and revoke them.

## Linking a terminal

`server add` in the web CLI links a terminal to the server through the browser, like the OAuth device flow:

1. The terminal sends `POST /link` with its name (`{ "client": "Qodalis CLI on Pixel 7" }`, optionally `permissions` for a scoped token) and gets a `linkId` (secret), a code such as `ABCD-2345` and the approval page (`/qcli/admin/link?code=ABCD-2345`, the Qodalis Console).
2. The user opens the page, signs in, compares the code and approves. Approving creates an API token for that user named `link <client>`, with the requested permissions (never more than the user has), listed and revocable like any token.
3. The terminal polls `GET /link/:linkId` every `interval` seconds and receives the token once.

Requests expire after 10 minutes, are single-use and live in memory; a request that expires while it is approved answers 404 and its new token is revoked. Approvals and denials are audited (`link_approved`, `link_denied`). Hosts with their own page set `setLinkApprovalUrl`.

## Custom storage

Implement any of `ICliUserStore`, `ICliSessionStore`, `ICliCredentialStore`, `ICliAuditStore` (from `@qodalis/cli-server-abstractions`), `ICliGroupStore`, `ICliApiTokenStore` and pass it to the builder:

```typescript
const usersPlugin = new CliUsersBuilder()
    .setUserStore(new PostgresUserStore(pool))
    .setSessionStore(new RedisSessionStore(redis))
    .build(broadcast);
```

An `ICliApiTokenStore` must persist every field of `ApiToken`, `audience` included: dropping it turns host tokens into CLI tokens. A missing, null or empty `audience` (tokens stored before 1.0.0-beta.29) reads as `cli`; any value other than `cli` reads as `host` and is refused on the CLI's routes.

## External auth adapter

The middleware order and a complete setup with the Qodalis Console are in [Use with your app's sign-in](../../README.md#use-with-your-apps-sign-in).

If the host application already authenticates requests, pass an adapter. It receives the Express request and returns an `ExternalAuthResult` (the CLI user, an optional admin flag and optional permissions), or `null` when unauthenticated. The user is resolved per request; login, logout, verify-password and password endpoints answer `501`; no `root` user is seeded (built-in groups still are); adapter sessions are not stored or listed. Permissions come from the groups the adapter returns (`isAdmin` adds `admin`) plus the result's `permissions`. Group names missing from the group store grant nothing (and break nothing).

```typescript
const usersPlugin = new CliUsersBuilder()
    .setAuthAdapter((req) => {
        const principal = (req as any).user; // set by your middleware
        return principal ? { user: toCliUser(principal), isAdmin: principal.roles.includes('admin') } : null;
    })
    .build(broadcast);
```

Hosts with their own roles can grant permissions directly instead of keeping a group per permission:

```typescript
return {
    user: toCliUser(account),                       // groups may be empty
    permissions: ['commands:execute', 'logs:read'], // added to the groups' permissions
};
```

The adapter may also be async (return a Promise), so it can load the user, their roles or their disabled state from a database. The plugin always awaits it: for requests, ticket issuance and every re-check of an open socket.

```typescript
const usersPlugin = new CliUsersBuilder()
    .setAuthAdapter(async (req) => {
        const account = await accounts.findBySession(req.headers.cookie);
        return account ? { user: toCliUser(account), isAdmin: account.isAdmin } : null;
    })
    .build(broadcast);
```

**Remote shell.** A shell opened by an adapter-authenticated user has no stored session to re-check. Instead, every periodic/event re-check (and one right after the shell opens) calls the adapter again on the request it accepted: the `POST /sessions/ws-ticket` request the shell's ticket was issued from (the Express request, as your middleware left it, e.g. with `req.user` set). Without such a request it falls back to the shell socket's HTTP upgrade request (a raw Node `IncomingMessage`: headers such as `Cookie`, URL, socket; no Express middleware has run on it). Returning `null`/`undefined`, throwing, or returning a different or disabled user closes the shell with 4401 `session ended`; a user that no longer holds `shell:execute` (after the `isAdmin` → `admin` group mapping) closes it with audit reason `permission removed`.

**Events and logs sockets opened by adapter users** are re-checked the same way: every `sessionCheckIntervalMs` of the server's `shell` options (default 30 s, capped at 60 s; it applies whether or not the shell is enabled), and on every users/groups change, the adapter runs again on the ticket request. `null`/`undefined`, a different user, a disabled user, an exception, or a user who no longer holds the socket's permission (`logs:read` for the logs socket; the events socket only needs authentication) closes the socket with 4401 `session ended`. A slow adapter never stacks checks: a socket whose check is still running is skipped.

A user the adapter returns with `disabled: true` is refused (401 `account disabled`) on requests and ticket issuance.

The Qodalis Console plugin keeps its own login at `/auth/login`; both plugins can be mounted at the same prefix.

### API tokens with an auth adapter

With an adapter, API tokens are off: `POST /tokens` and `POST /link/code/{code}/approve` (`server add` in the web CLI) answer `501`, and a `qcli_pat_` bearer token goes to the adapter like any other request. `allowApiTokens()` (`apiTokensWithExternalAuth: true`) turns them on next to the host's sign-in:

```typescript
const usersPlugin = new CliUsersBuilder()
    .setAuthAdapter(hostAdapter)
    .setUserStore(new HostUserStore())          // finds the adapter's users by id and reports `disabled`
    .setApiTokenStore(new PostgresTokenStore()) // persistent: the default store forgets tokens on restart
    .allowApiTokens()
    .build(broadcast);
```

- A `qcli_pat_` bearer token is checked by the token store before the adapter (the adapter never sees it).
- Users signed in by the host create tokens (`POST /tokens`) and approve terminal links (`POST /link/code/{code}/approve`). An API token still cannot create another token (`403`). The other credential endpoints (login, logout, verify-password, password changes) keep answering `501`.
- The token's user is read from the user store by id on every request and socket re-check: a user the store reports `disabled` (or no longer finds) gets `401`.

## Read-only stores

When the host application owns the users or groups (a custom `ICliUserStore`/`ICliGroupStore` over its own accounts and roles), mark them read-only instead of throwing from the store's write methods:

```typescript
const usersPlugin = new CliUsersBuilder()
    .setAuthAdapter(hostAdapter)
    .setUserStore(new HostUserStore()) // only the read methods need real implementations
    .setReadOnlyUsers()
    .setReadOnlyGroups()
    .build(broadcast);
```

(or `setOptions({ readOnlyUsers: true, readOnlyGroups: true })`)

- **`setReadOnlyUsers()`** (`readOnlyUsers: true`): `POST /users`, `PUT /users/{idOrName}` (self updates too), `DELETE /users/{idOrName}`, `PUT /users/{idOrName}/password` and `POST`/`PUT`/`DELETE /groups/{name}/members/{idOrName}` answer `501 { "error": "Users are managed by the host application" }` without calling any store (before authentication; with an auth adapter, password changes keep answering `501` `Authentication is managed by the host application`). No `root` user is seeded, and deleting a group leaves the users' memberships alone.
- **`setReadOnlyGroups()`** (`readOnlyGroups: true`): `POST /groups`, `PUT /groups/{name}` and `DELETE /groups/{name}` answer `501 { "error": "Groups are managed by the host application" }` without calling the store, and the built-in `admin` and `users` groups are not seeded (the host's store provides the groups it needs).
- Reads keep working. `GET /sessions/current` and the login response (`session`) carry `usersReadOnly` and `groupsReadOnly` (always present, `false` by default) so clients can hide `adduser`, `groupadd` and the like.

## Console pages

The plugin serves three pages of the Qodalis Console, copied into this package at build (`npm run copy-console`:
the sibling `qodalis-console/modules/<name>/dist`, else `cli-server-dashboard/modules/<name>/dist`, else the npm
package `@qodalis/console-module-<name>`, else its old name `@qodalis/cli-dashboard-module-<name>`) and served outside
the API, so the Console loads them without a token:

- **Users** (users, groups, sessions; `users:read`): `@qodalis/console-module-users`, in `console-users/`,
  served at `/qcli/modules/users`.
- **Account** (the signed-in user's profile and password change; every user, in the Console's account menu, group
  `account`): the same build, served again at `/qcli/modules/account`; the module renders the page for this id. When the
  host application signs users in (`setAuthAdapter`), the page hides the password change.
- **API tokens** (every user sees their own tokens): `@qodalis/console-module-tokens`, in `console/`, served at
  `/qcli/modules/tokens`.

They are registered with the Audit page of the audit plugin this plugin serves; none in guard-only mode.
`new CliUsersBuilder().setUsersConsoleDir(dir)` and `setConsoleDir(dir)` (API tokens) serve another build, `false`
leaves the pages out.

## Terminal commands

The plugin has no server-side command: the web CLI plugin [`@qodalis/cli-users`](https://www.npmjs.com/package/@qodalis/cli-users)
drives its API in server mode. Its settings (session timeouts, lockout, password length) are the core `config`
command (`config get users`).

| Command | Permission | Does |
|---|---|---|
| `login [user]`, `logout` (`exit`), `su <user>` | | Sign in, sign out, switch user |
| `whoami` (`me`), `id [user]`, `groups [user]`, `perms [user]` | signed in (`users:read` for others) | Identity, groups, effective permissions |
| `passwd [user]` | signed in (`users:update` for others) | Changes your password, or resets another user's |
| `adduser [name]` (`useradd`) | `users:create` | Creates a user |
| `usermod <user>` | `users:update` | Changes a user (groups, name, email, enabled) |
| `userdel <user>` (`deluser`) | `users:delete` | Deletes a user (asks first) |
| `listusers` (`users`) | `users:read` | Lists users (`--query`, `--skip`, `--take`) |
| `groupadd <name>`, `groupmod <group>`, `groupdel <name>` | `groups:create`, `groups:update`, `groups:delete` | Groups and their permissions |
| `w` (`who`), `sessions` | signed in, `sessions:read` | Who is signed in, active sessions |
| `session-kick <id>` | signed in (`sessions:revoke` for others) | Ends a session |
| `token create <name>`, `token list` (`ls`), `token revoke <id>` (`rm`), `token permissions` | signed in (`tokens:revoke` for others' tokens) | API tokens |
| `link approve <code> [--yes]`, `link deny <code>` | signed in | Approves or denies another terminal's link request (as the Console does) |
| `last [user]`, `audit`, `audit clear` | `audit:read`, `audit:clear` | Sign-in history and the audit log (the [audit plugin](../audit/README.md)) |

## Hooks for external sign-in

What the [identity plugin](../identity/README.md) builds on, usable by a host that signs people in another way:

| Member | Description |
|---|---|
| `authService.createSessionFor(userId, metadata?, details?)` | The session a password login creates (same lifetime, metadata, events, `lastLoginAt`, audit `login`), without a password; 404 for an unknown user, 403 `account disabled` |
| `authService.hasPassword(userId)` | Whether the user has a password (a user created by a provider sign-in has none) |
| `authService.setSignInPolicy(policy)` | `(user, 'password') => { code, message, status? } \| undefined`, consulted after a password was verified: a refusal answers `POST /sessions` with its status (default 403) and `{ error, code }` |
| `usersPlugin.externalAuth`, `.options` | Whether a host auth adapter signs users in; the options the plugin was built with |

A user who has no password (created by a provider sign-in) may set one with their session without `currentPassword` (`PUT /users/{id}/password`); once they have one, it is required as before.

Error answers carry an optional `code` next to `error`; the ones that have none are unchanged.

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install users`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into
`<dataDir>/server-plugins` and loads it at the next start ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)).
Its entry (`qodalis.entry`, `dist/plugin.js`) brings the sign-in, users, groups, permissions, sessions, API tokens and the audit log. Its stores are users-postgres's when that plugin is installed (it loads before), else in memory. Its setup is the `users-plugin` provider; sessions, lockout and passwords stay the `users` provider's. Load order: `AUTH` (10): first; requests wait until it is loaded, so it protects the very first one.

| Setting | Type | Default | | |
|---|---|---|---|---|
| `defaultAdminPassword` | secret | — |  | The seeded root user's password; empty: a random one, logged once |
| `protectServer` | boolean | `true` |  | Every route and socket needs a sign-in |
| `allowNonExpiringTokens` | boolean | `false` |  | API tokens may be created without an expiry date |
| `linkApprovalUrl` | string | — |  | Where users approve a terminal's link request; empty: the Console's |

Every setting needs a restart. Set them on the Config page or with `config set users-plugin.settings.<key> <value>`, then
restart. Nothing is required: without a root password a random one is printed once to stderr. A plugin waiting for a required setting is `needs-configuration`: it registers nothing, is listed
with that status and its `missing` settings (installed.json, `GET /api/v1/qcli/server/marketplace/installed`, the
installed plugins), and runs once they are saved and the server restarts. Secrets are kept by the config store
(`<dataDir>/plugin-settings.json` while the server keeps its settings in memory), never returned (`isSet` only).
The plugin store reads these settings from `qodalis.config` of the package.json (`npm run sync:plugin-config`).

## Install in code

The same entry and settings: `builder.addPlugin(entry, options)` runs it with the plugins installed at runtime, in
load order. Options of a setting's key are its defaults (origin `code` on the Config page and in `config get`); a
saved setting overrides them at the next start. Read from code only: `authAdapter`, the stores, `allowedOrigins` and the other `UsersModuleOptions`.

```ts
import { usersPluginEntry } from '@qodalis/cli-server-plugin-users';

const cli = createCliServer({
    configure: (builder) => builder.addPlugin(usersPluginEntry, { defaultAdminPassword: process.env.ADMIN_PASSWORD, protectServer: true }),
});
await cli.serverPlugins.ready(); // before listening
```

The builder API above (`mountPlugin`) keeps working; it does not expose the settings.

## License

MIT
