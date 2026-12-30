# @qodalis/server-plugin-admin

Admin plugin for [Qodalis server (Node.js)](https://github.com/qodalis-solutions/server-node): serves the **Qodalis Console** (the admin UI, at `/qd/admin`) and its REST API: JWT authentication, server status, plugin management, configuration, log viewing and WebSocket client monitoring.

## Framing

Everything under `/qd/admin` (pages and assets) is sent with `Content-Security-Policy: frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`, so other sites cannot embed the Console. `setAllowFraming(['https://portal.example.com'])` (http(s) origins only) makes it `frame-ancestors 'self' <origins>` and drops `X-Frame-Options`.

## Install

```bash
npm install @qodalis/server-plugin-admin
```

## Quick Start

```typescript
import { createQdServer } from '@qodalis/server-node';
import { QdAdminBuilder } from '@qodalis/server-plugin-admin';

const { app, registry, builder, eventSocketManager, eventBus } = createQdServer({
    configure: (builder) => {
        // register your modules...
    },
});

const adminPlugin = new QdAdminBuilder()
    .setCredentials('admin', 'my-secret-password')
    .setJwtSecret('my-jwt-secret')
    // eventBus: log entries are published as `log:entry` (audience `logs:read`)
    .build({ registry, eventSocketManager, builder, eventBus });

// Using createQdServer:
mountPlugin(adminPlugin);

// Or on an existing Express app:
app.use(adminPlugin.prefix, adminPlugin.router);
app.use(adminPlugin.consolePrefix, adminPlugin.consoleRouter);
```

## Configuration

When the users plugin is installed, pass `setAuthProvider(usersPlugin.serverAuth)`: the Console then logs in with users credentials, its token is a users session token, and every admin route requires `admin:access`. The static credentials below are only used when the users plugin is absent.

Credentials and JWT secret can be set via the builder or environment variables:

| Environment Variable | Default | Description |
|---|---|---|
| `QD_ADMIN_USERNAME` | `admin` | Admin login username |
| `QD_ADMIN_PASSWORD` | `admin` | Admin login password |
| `QD_ADMIN_JWT_SECRET` | Random | JWT signing secret |

## Builder Options

| Method | Description |
|---|---|
| `setCredentials(username, password)` | Set admin login credentials (only used without the users plugin) |
| `setAuthProvider(usersPlugin.serverAuth)` | Log in through the users plugin; requires the `admin:access` permission (`admin` has it via `*`) |
| `setJwtSecret(secret)` | Set JWT signing secret |
| `setSignInUrl(url)` | Where the host app signs users in, for external sign-in mode (see [Sign in with the host app's session](#sign-in-with-the-host-apps-session)); `build()` throws on an invalid URL |
| `setRegisteredJobs(count)` | Report job count in the status endpoint (`jobs` is listed in `enabledFeatures` once the jobs plugin is mounted, or with a count above 0) |
| `setEnabledFeatures(features)` | Add custom feature flags to the status endpoint |
| `setRedirectRoot(value)` | The default of the setting "Open the Console at the server's address" (see [Open the Console at the server's address](#open-the-console-at-the-servers-address)); a stored setting wins |
| `setConsoleDir(dir)` | Override the path to the Console's build (the directory with its `index.html`) |
| `setTheme(theme)` | The Console's color scheme: mode and per-scheme colors (see [Color scheme](#color-scheme)) |
| `setBranding(branding)` | The Console's name and icon, and its terminal's name (see [Name and icon](#name-and-icon)) |
| `setMarketplace({ url, install, dir, fetch })` | Console plugins from the plugin store (see [Console plugins from the plugin store](#console-plugins-from-the-plugin-store)); `false` turns them off |

## REST API

All endpoints are mounted at the plugin's built-in prefix (`/api/v1/qd`). Routes below `/auth/login` require a valid JWT in the `Authorization: Bearer <token>` header.

### Authentication

| Method | Endpoint | Description |
|---|---|---|
| GET | `/auth/mode` | Public. Which sign-in the Console shows: `{ "mode": "password" \| "external", "signInUrl": string \| null }` (`Cache-Control: no-store`) |
| POST | `/auth/login` | Authenticate with username/password, receive JWT (501 in external mode) |
| GET | `/auth/me` | Get current user info from token |

### Status

| Method | Endpoint | Description |
|---|---|---|
| GET | `/status` | Server uptime, process memory (`memoryUsageMb`), the machine's memory (`systemMemoryTotalMb`, `systemMemoryUsedMb`, `memoryLimited`), CPU (latest sample), platform, connections, registered commands, enabled features (`filesystem`, `jobs`, `audit` with the audit plugin, which the users plugin adds) |
| GET | `/status/history` | Status samples of the last `?minutes=` (default 60, 1-1440), oldest first: `{ intervalSeconds: 15, samples: [{ timestamp, memoryMb, systemMemoryUsedMb, systemMemoryTotalMb, cpuPercent, activeWsConnections, activeShellSessions }] }` |

The plugin samples the status every 15 seconds (the first at build) and keeps 24 hours in memory (lost on restart). `cpuPercent` is the process CPU time over the last interval as a percentage of one core (null for the first sample). The timer never keeps the process alive; `dispose()` stops it.

`systemMemoryTotalMb` is the RAM the server can use: the container (cgroup) limit when one is set below the installed RAM (`process.constrainedMemory()`), then `memoryLimited` is true, otherwise the installed RAM (`os.totalmem()`). `systemMemoryUsedMb` is the memory in use: the container's usage when limited (cgroup v2 `memory.current`, v1 `memory.usage_in_bytes`), otherwise the machine's (`os.totalmem() - os.freemem()`). Each is null when it cannot be read.

### Plugins

| Method | Endpoint | Description |
|---|---|---|
| GET | `/plugins` | List all registered modules, and the commands added on their own grouped by their `module` (see [Command modules](#command-modules)) |
| GET | `/plugins/:id` | One module (case-insensitive id); 404 when unknown |
| GET | `/plugins/installed` | The installed server plugin packages (`id`, `name`, `version`, `description`), the server (`Core`) first; a plugin loaded through its entry adds `pluginId` and its dependencies (`requires`, `dependencies`, `dependents`, ...) |
| GET | `/plugins/dependencies` | The plugins' dependency graph: `{ nodes, edges }` ([plugin dependencies](../../README.md#plugin-dependencies)) |
| POST | `/plugins/:id/toggle` | Enable or disable a module (its commands answer as unknown while disabled) |

The built-in plugins list themselves when added (`mountPlugin` for users, admin and jobs; `addModule`, `setFileStorageProvider`/`addFileSystem` and `addDataExplorerProvider` for modules and providers). A plugin of your own calls `builder.addInstalledPlugin(__dirname)` (reads the nearest `package.json`) or `builder.addInstalledPlugin({ id, name, version, description })`; modules and providers can instead carry the description under `QD_INSTALLED_PLUGIN` (`@qodalis/server-abstractions`).

### Configuration

When the users plugin is installed, pass `setAuthProvider(usersPlugin.serverAuth)`: the Console then logs in with users credentials, its token is a users session token, and every admin route requires `admin:access`. The static credentials below are only used when the users plugin is absent.

The Config page shows the server's [config providers](../../README.md#config-providers) (`builder.config`): the
server's built-in ones, the plugins' and the host's. The former hardcoded sections are providers now: `server`
(core), `auth` and `custom` (core, on the server's config store). The plugin adds two providers when built:

- `auth` (read-only): `admin.mode` (`password`, `users`, `external`), `username`, `defaultCredentials`, `jwtSecretConfigured`, `signInUrl` (never a password or the secret);
- `logs`: `buffer.capacity` (entries kept, 100-100000) and `buffer.minLevel` (`DEBUG`, `INFO`, `WARN`, `ERROR`), changed at runtime; kept in the server's default config store, or in its own with `new QdAdminBuilder().setConfigStore(store)`.

| Method | Endpoint | Description |
|---|---|---|
| GET | `/config` | `{ defaultStore, providers: [...] }`: the store providers use unless they have their own (`{ kind, title, detail, persistent }`) and the providers the caller may see (`config:read`), each with its `storage` and, when it saves to a store, its `store`, secrets masked |
| GET | `/config/{provider}` | One provider with its `store` (404 unknown, 403 without its `requiredPermission`) |
| PATCH | `/config/{provider}/{section}` | `{ changes, version? }` (`config:write`): 200 with the section, 400 `{ error, errors }` per key, 409 `{ error, version }` for a stale version |

The former `PUT /config` is gone. With the static credentials the admin holds every permission; with the users
plugin the session's permissions apply (`config:read`, `config:write`, and the server's gate checks them too:
`routePermissions` of the plugin result). The plugin result's `configProviders` lists `auth` and `logs`.

The Console plugins' settings (`console-plugins`) reach every copy of the server: the plugin's saves publish `config:changed` with the id of the copy (`origin`), and on one from another copy it reads the section again from the store (a system subscription titled "Reloads changed settings"; a failure keeps the old values and fails the health entry `config:reload` until a later reload works).

### Logs

| Method | Endpoint | Description |
|---|---|---|
| GET | `/logs` | Query log entries, oldest first, with optional `level` (one or several, comma-separated), `search` (message or source), `service` (source), `from`/`to` (ISO 8601, `from <= timestamp < to`), `limit`, `offset` params → `{ entries, total, store: "memory", persistent: false, limit, offset, hasMore, services }` (`services`: the distinct sources in the buffer) |
| GET | `/logs/histogram` | Entries per level (`DEBUG`, `INFO`, `WARN`, `ERROR`) in equal columns of `?from=&to=` (ISO 8601, default the last 24 hours), `buckets=` (1-200, default 24), with the filters of `/logs` → `{ from, to, bucketMs, buckets: [{ start, DEBUG, INFO, WARN, ERROR }], totals, store: "memory" }` |

The history comes from the **log store** when a plugin publishes one as the plugin service `logs.store` (the `logs-seq` plugin: Seq); it is looked up at each request, so the order the plugins load in does not matter. Then both routes answer from it: `store` is its name (`seq`), `persistent: true`, `total` is `null` when the store cannot count (use `hasMore`), `limit` is at most 500, an unknown `level` is 400, and a store that cannot be reached is 502 `{ error: "The log store (seq) is unavailable: ..." }`. Without one the buffer answers as above. `admin logs` reads through the same path; the live tail (`/ws/v1/qd/logs`) is always the buffer's.

The log buffer captures `console.log`/`warn`/`error` output. As a safety net, a value written after a `password`, `passwd`, `secret` or `token` label (`password: x`, `token=x`, `password for user "root": x`) is replaced with `[REDACTED]` before the entry is stored or broadcast.

### WebSocket Clients

| Method | Endpoint | Description |
|---|---|---|
| GET | `/ws/clients` | List connected WebSocket clients (needs `events:admin`) |

### Sign in with the host app's session

The full setup (adapter, middleware order, permissions) is in [Use with your app's sign-in](../../README.md#use-with-your-apps-sign-in).

When the users plugin delegates authentication to your application (`setAuthAdapter`), the Console runs in **external** mode. The users plugin sets the server's `serverOptions.externalAuthentication` when it is mounted (`mountPlugin(usersPlugin)` or `createQdServer({ auth })`), and the admin plugin reads it on every request, so the mounting order does not matter.

- `GET /api/v1/qd/auth/mode` answers `{ "mode": "external", "signInUrl": "<setSignInUrl>" }`. It is public, also on protected servers, so the Console can call it before anyone signs in. Otherwise it answers `"password"`.
- The Console hides its username/password form and shows "Sign in at `<signInUrl>`" with a Retry button (or tells users to sign in through the host application when no sign-in URL is set). Any 401 leads to that screen.
- The Console sends users back: it fills `{returnTo}` in the sign-in URL (`/sign-in?next={returnTo}`), or appends a `returnTo=` parameter, with the Console page they were on (e.g. a terminal link's approval page). After signing in, the host opens that URL with `#token=<bearer token>`.
- `POST /api/v1/qd/auth/login` signs no one in: it answers `501` with `code: "EXTERNAL_AUTH"`, a message pointing to the host's sign-in and `signInUrl`. The static admin credentials are never accepted in this mode.
- With `setAuthProvider(usersPlugin.serverAuth)`, admin routes authenticate the request through the users plugin (your adapter) and require `admin:access` (`isAdmin` grants it through the `admin` group).

The sign-in URL must be an absolute `http`/`https` URL or a root-relative path (`/sign-in`); anything else (for example `javascript:` or `//host`) makes `build()` throw.

**Handoff.** Send signed-in users to the Console with your bearer token in the URL fragment:

```
/qd/admin/#token=<host bearer token>
```

A fragment is never sent to servers or written to access logs. The Console reads it on startup, stores it as its admin token, removes it from the address bar (`history.replaceState`) and sends it as `Authorization: Bearer …` on every API call, where your external auth adapter validates it like any other request from your app.

```typescript
// Host app: the adapter accepts the app's own JWT (verified by your middleware, which sets req.user).
const usersPlugin = new QdUsersBuilder()
    .setAuthAdapter((req) => {
        const principal = (req as any).user;
        if (!principal) return null;
        return { user: { id: principal.sub, name: principal.name, email: principal.email ?? '', groups: [], createdAt: 0, updatedAt: 0 }, isAdmin: principal.roles?.includes('admin') };
    })
    .build((msg) => eventSocketManager.broadcastMessage(msg));

const adminPlugin = new QdAdminBuilder()
    .setAuthProvider(usersPlugin.serverAuth)
    .setSignInUrl('/sign-in?returnUrl=%2Fadmin%2Fconsole')
    .build({ registry, eventSocketManager, builder });

mountPlugin(adminPlugin);
mountPlugin(usersPlugin);
```

```ts
// Host front end: an "Open console" button for a signed-in admin.
window.location.href = `/qd/admin/#token=${encodeURIComponent(accessToken)}`;
```

When the token expires, the next API call answers 401 and the Console shows the sign-in screen; after signing in again, the host repeats the handoff.

## The Console

The plugin bundles the Qodalis Console (the admin SPA) and serves it at the built-in prefix (`/qd/admin`). Its build is found in this order: the directory given to `setConsoleDir()`, a sibling `qodalis-console/dist` build (development), the package's bundled `console/` directory (`npm run copy-console`), and the npm package `@qodalis/console` (else its old name `@qodalis/cli-server-dashboard`) if installed separately. The same order applies whether the plugin runs compiled or from source (`tsx`).


### Open the Console at the server's address

For an app that serves only the Console, the server's root address can redirect to it. The setting is in the Console beside the other Console settings (config provider `console`, section `address`, key `redirectRoot`, a boolean, off by default; label "Open the Console at the server's address", description "For a server that only serves the Console: its root address (/) redirects to the Console."). `setRedirectRoot(true)` on the builder sets the default for the run; a value stored from the Console wins over it.

While it is on, `GET` and `HEAD` of exactly `/` (with or without a query string) answer `302` with `Location: /qd/admin/`. Every other path and method is left alone, and while it is off the plugin does not handle `/` at all, so the request goes on to the host's own routes. A change applies at once, without a restart. The plugin mounts the handler at `/` when it is mounted (`mountPlugin(adminPlugin)`), ahead of routes the host registers afterwards.

## Console plugins from the plugin store

A *Console plugin* is an npm package whose bundle is a Console extension (`extension.js`, optional
`extension.css`, built with `@qodalis/console-kit`'s `defineExtension`), listed in the
[plugin plugin store](https://plugins.qodalis.com) with `kind: "dashboard"` (the wire value; `kind: "console"` is accepted too). The admin plugin lists them, installs,
updates and removes them at runtime, and serves them from the server's own origin. A plugin runs inside the Console
with the signed-in user's rights, so by default only verified publishers' plugins can be installed.

```ts
new QdAdminBuilder()
    .setAuthProvider(usersPlugin.serverAuth)
    .setMarketplace({
        url: 'https://plugins.qodalis.com', // default
        install: 'verified', // default; 'listed': any listed version; 'off': browse only
        dir: './qd-data/console-plugins', // default: <dataDir>/console-plugins
    })
    .build({ registry, eventSocketManager, builder });
```

| Option | Default | Description |
|---|---|---|
| `url` | `https://plugins.qodalis.com` | The plugin store (its public API at `/api/v1/qd/marketplace`) |
| `install` | `verified` | `verified`: listed versions of verified publishers only; `listed`: any listed version; `off`: browse only |
| `dir` | `<dataDir>/console-plugins` | Where installed plugins are kept: the server's `dataDir` (`createQdServer({ dataDir })`, else `QD_DATA_DIR`, else `./qd-data`), so one option moves every folder; an explicit `dir` wins and is used as given. An old `<dataDir>/dashboard-plugins` is renamed to `console-plugins` on the first start (logged once: `[qd-admin] moved the Console plugins folder <old> to <new>`); when both exist, `console-plugins` is used |
| `fetch` | global `fetch` | The HTTP client for the plugin store and the CDNs (tests pass a fake) |
| `cdns` | jsDelivr, unpkg | Where bundles are downloaded from, in order |
| `timeoutMs` | `15000` | Timeout of each request |

`setMarketplace(false)` serves none of the routes below and loads no installed plugin.

The folders must be writable. When one cannot be created or written (a container running as a non-root user with the
default `./qd-data` in a read-only app folder), the plugin logs one WARNING at startup naming it, and installing,
updating or removing a Console or server plugin answers 500 with the folder and what to set:
`{ "error": "cannot write the plugins folder /app/qd-data/console-plugins: permission denied (EACCES). Set dataDir (or QD_DATA_DIR) to a writable folder" }`
(with an explicit `dir`: `Set the plugin store's dir to a writable folder`). `admin console install` and `admin
plugins install` print it as `Error: ...`. Only the folder and the error code are named.

**Installing** resolves the version (the newest listed one this Console runs: Console API 1, read from the record's
`consoleApi`, unless one is given), checks the trust policy, downloads each file of the version record (`files: [{ path, integrity, size }]`) from
jsDelivr, then unpkg (5 MB at most each), and checks its bytes against the plugin store's `sha384-` integrity before
anything is written: a mismatch on every CDN is a 502 and stores nothing. The files are stored as
`<dir>/<name>/<version>/extension.js|css` (a scoped name `@scope/name` as the directory `@scope+name`; names and
versions are validated, so nothing leaves `dir`) and listed in `<dir>/installed.json`, written atomically (a temporary
file renamed over it):

```json
{
  "plugins": [
    {
      "name": "@qodalis/console-module-jobs",
      "version": "1.1.0",
      "id": "jobs",
      "title": "Jobs",
      "icon": "⏱️",
      "files": [
        { "file": "extension.js", "path": "dist/extension.js", "integrity": "sha384-…", "size": 48211 },
        { "file": "extension.css", "path": "dist/extension.css", "integrity": "sha384-…", "size": 5120 }
      ],
      "installedAt": "2026-11-25T10:04:05.123Z",
      "installedBy": "admin",
      "config": { "entries": [{ "key": "refreshSeconds", "type": "number", "default": 30, "validation": { "min": 5, "max": 3600 } }] }
    }
  ]
}
```

`config` (the installed version's settings, see [Settings of Console plugins](#settings-of-console-plugins)) is
absent for a plugin without settings.

The plugin is then registered as a Console extension at once (no restart): its page id is the package's suffix for
an official module (`@qodalis/console-module-<id>`), else the
extension's own id (the plugin store record's `extension.id`), else the package name without its scope and a
`console-module-`, `console-plugin-` prefix. An id another extension already has is a 409. Its files
are served at `/qd/modules/<id>/extension.js|css` (no sign-in, `Cache-Control: no-cache` with an ETag, the entry
carrying `?v=<hash>`), and `GET /console/extensions` lists it with `source: "marketplace"` and its npm `package`. An update keeps the page
id and deletes the previous version's files; a removal unregisters the page and deletes the files.

At startup the plugin registers what `installed.json` lists, without the plugin store; a plugin whose files are missing
or no longer match their integrity, or whose id another extension took, is skipped with a warning. Plugins mounted
after the admin plugin cannot take a plugin store page's id, so mount the admin plugin after the plugins with pages of
their own.

Every change is audited (`console.plugin.install`, `console.plugin.update`, `console.plugin.remove`: target the
package, `properties: { name, version, id, previousVersion?, config?, configDropped? }`, the keys of the settings given
and dropped) in the users plugin's audit log (or the store set with
`builder.setConfigAuditStore`) and published as `console:extensions-changed` (`{ action, name, version, id, previousVersion? }`, audience `admin:access`),
so open Consoles reload their pages.

### Settings of Console plugins

A Console plugin may declare settings with defaults, in the config providers' entry model: `qodalis.config.entries`
of its package.json, published by the plugin store as `config: { entries }` of the version record:

```json
{
  "entries": [
    { "key": "refreshSeconds", "label": "Refresh every", "type": "number", "default": 30, "validation": { "min": 5, "max": 3600 } },
    { "key": "columns", "type": "string[]", "default": ["name", "status"] },
    { "key": "mode", "type": "enum", "default": "compact", "validation": { "options": ["compact", "full"] } }
  ]
}
```

Types `string`, `number`, `boolean`, `string[]`, `enum`, `json`, `duration` and `url`, **never `secret`** (a Console
plugin runs in the browser: it cannot keep one). Keys match `^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$`, at most 50 entries, an
`enum` has `validation.options`, every default passes its own validation, at most 32 KB of JSON. The plugin store
rejects versions breaking these rules; the server checks them again (`parseConsolePluginConfig`), and a version
whose settings fail installs **without settings**, the response carrying
`"warnings": ["the settings of <name>@<version> are invalid and were ignored: <reason>"]`. Settings missing from the
details' versions are read from the version record.

The admin plugin registers the config provider **`console-plugins`** ("Console plugins", writable,
`ConsolePluginsConfigProvider`) with **one section per installed plugin with settings**: the section id is the page
id, its title the plugin's title, its entries the installed version's with their defaults. A plugin without settings
gets no section. Its store is resolved like every provider's: the host's store for `console-plugins` (`createQdServer({ config: { stores: { 'console-plugins': store } } })`, `builder.setConfigStore(store, 'console-plugins')`), else the default store, else memory. `GET /api/v1/qd/config/console-plugins`:

```json
{
  "id": "console-plugins",
  "title": "Console plugins",
  "description": "Settings of the Console plugins installed from the plugin store",
  "order": 85,
  "writable": true,
  "storage": { "kind": "store", "description": "Changes are saved to its config store", "sources": [] },
  "store": { "kind": "file", "title": "JSON file", "detail": "qd-config.json", "persistent": true },
  "sections": [
    {
      "id": "tickets",
      "title": "Tickets",
      "description": "@acme/console-plugin-tickets@1.0.0",
      "mutable": true,
      "version": "1",
      "allowCustomKeys": false,
      "entries": [
        { "key": "refreshSeconds", "label": "Refresh every", "description": "", "type": "number", "value": 60, "default": 30, "source": "file", "mutable": true, "requiresRestart": false, "sensitive": false, "validation": { "min": 5, "max": 3600 } },
        { "key": "columns", "label": "columns", "description": "", "type": "string[]", "value": ["name", "status"], "default": ["name", "status"], "source": "default", "origin": "default", "mutable": true, "requiresRestart": false, "sensitive": false },
        { "key": "mode", "label": "mode", "description": "", "type": "enum", "value": "compact", "default": "compact", "source": "default", "origin": "default", "mutable": true, "requiresRestart": false, "sensitive": false, "validation": { "options": ["compact", "full"] } }
      ]
    }
  ]
}
```

Settings are changed like any other: `PATCH /api/v1/qd/config/console-plugins/<id>` (`config:write`), `config set
console-plugins.<id>.<key> <value>`, MCP `config_set`; the same validation (400 with per-key errors), versions (409),
audit (`config.update`) and `config:changed` event.

- **Install**: `POST /installed` takes `config: { key: value }`, checked against the version's settings **before
  anything is downloaded or stored** (400 `{ "error": "validation failed", "errors": { "refreshSeconds": "must be at
  least 5", "nope": "unknown setting" } }`; `config must be an object` for anything else) and stored with the install
  (`null` keeps the default). Values left in the store for that page id by an earlier install are cleared.
  Install-time values need `console:install`, not `config:write`.
- **Update**: `PUT /installed/{name}` takes `config` too, checked against the new version's settings. Stored values
  whose key the new version still has and whose value it still accepts are kept, the others deleted and listed in the
  response as `configDropped` (`[]` when none); a value given for a key replaces it, `null` resets it. The same version
  with `config` applies the values. A version without settings removes the section.
- **Remove**: deletes the section and every value stored for it.
- **Restart**: the sections are re-created from `installed.json` (it keeps each installed version's `config`), so
  they come back offline with their stored values.
- Changing stored values publishes `config:changed` (`{ provider: "console-plugins", section, keys, version,
  requiresRestart: false, store, user }`, audience `config:read`).

The page reads its values from `GET /installed/{name}/config` (`admin:access`): the stored values over the defaults
and the section's version, `{ "values": {}, "version": null }` for a plugin without settings, 404 when not installed:

```json
{ "values": { "refreshSeconds": 60, "columns": ["name", "status"], "mode": "compact" }, "version": "1" }
```

### Plugin store API

Mounted at `/api/v1/qd/console/marketplace` with the
route permissions. Reading needs `admin:access`; `POST`, `PUT` and `DELETE` need `console:install` (core catalog,
group Server; the static admin of password sign-in holds every
permission). Errors
are `{ "error": "..." }` (with `errors`, per key, when settings are refused).

| Method | Endpoint | Description |
|---|---|---|
| GET | `/` | `{ "marketplaceUrl": "https://plugins.qodalis.com", "install": "verified", "consoleApi": 1 }` |
| GET | `/plugins?query=&page=&pageSize=` | The plugin store's Console plugins (asked as `kind=dashboard&dashboardApi=1`, which every plugin store answers; items of kind `dashboard` or `console`) (`{ items, total, page, pageSize }`), each item annotated (below); 502 `{ "error": "marketplace unreachable" }` |
| GET | `/plugins/{name}` | One plugin with its `versions`, annotated; each version also `allowed` and `blockedReason`; 404 when not listed |
| GET | `/installed` | The installed plugins (below); `updateAvailable` when the plugin store answers |
| GET | `/installed/{name}/config` | `{ values, version }`: the values of its settings (stored over defaults) and the section's version; `{ values: {}, version: null }` without settings |
| POST | `/installed` | `{ name, version?, config? }`: 201 with the installed plugin (`warnings` when its settings were ignored); 400 invalid name or version, `needs Console API 2`, `validation failed` with `errors`; 403 `publisher not verified`, `install disabled`; 404 unknown plugin or version; 409 already installed, id taken; 502 `marketplace unreachable`, `integrity mismatch: <path>`, `download failed: <path>` |
| PUT | `/installed/{name}` | `{ version?, config? }`: updates (default: the newest fitting version), same checks; the plugin with `configDropped`; 404 when not installed |
| DELETE | `/installed/{name}` | Removes the plugin and its settings; 404 when not installed |

Scoped names go in the path raw (`/installed/@acme/tickets`) or encoded (`/installed/%40acme%2Ftickets`).

A `GET /plugins` item is the plugin store's item plus:

```json
{
  "name": "@qodalis/console-module-jobs",
  "kind": "dashboard",
  "publisher": { "name": "@qodalis", "verified": true },
  "version": "1.1.0",
  "installed": { "version": "1.0.0" },
  "updateAvailable": true,
  "allowed": true,
  "requires": { "serverPackage": "@qodalis/server-plugin-jobs", "installed": true }
}
```

`installed` is null when not installed; `blockedReason` (only when `allowed` is false) is `install disabled`,
`unverified publisher` or `needs Console API <n>` (a version of the details may also be `version flagged`);
`requires` is null when the plugin names no Node server package (`serverPackages.node`), else whether the server has
it (`GET /plugins/installed`).

`GET /installed`:

```json
[
  {
    "name": "@qodalis/console-module-jobs",
    "version": "1.1.0",
    "title": "Jobs",
    "icon": "⏱️",
    "id": "jobs",
    "installedAt": "2026-11-25T10:04:05.123Z",
    "installedBy": "admin",
    "hasConfig": false,
    "updateAvailable": false
  }
]
```

`hasConfig`: the plugin has settings (the section `console-plugins.<id>`).

## Server plugins from the plugin store

The plugin store's server plugins (`kind=server`) have a package per server platform (Node, Python, .NET). This server
lists and installs only the **Node** package; the others show as `otherPlatforms`. Same `setMarketplace` options and
trust policy as Console plugins (`verified` by default), plus `npmRegistry` (default `https://registry.npmjs.org`),
`trustedDependencies` (below; default none) and `hostPackageVersion` (how the server's own packages are found; tests
pass one).

```ts
new QdAdminBuilder().setMarketplace({
    install: 'verified',
    // dependencies a plugin may bring when the marketplace pins none for its version: names, @scope/*, prefix*
    trustedDependencies: ['left-pad', '@acme/*', 'date-fns*'],
});
```

An install:

1. resolves the plugin and the version (the newest listed one whose `serverRange` this server's version satisfies, or
   the one asked for), refusing an unverified publisher (403), a plugin without a Node package, one whose npm record or
   package says `"autoInstall": false` (400 `needs setup in code: <reason>`), an incompatible range (400
   `incompatible: ... needs server <range> (this server has <version>)`) and a package the host installed in code (409);
2. reads the npm record (`<registry>/<package>/<version>`): its `dist.integrity` (sha512) must equal the plugin store's
   `integrity` when it has one;
3. downloads the tarball (50 MB at most) and checks its sha512 (502 `integrity mismatch: ...`, nothing stored), then its
   `package.json`: name and version, `qodalis.kind: "server"`, an `entry`, no `autoInstall: false`, and a range on
   `@qodalis/server-node` or `-abstractions` this server satisfies;
4. resolves its dependencies (`dependencies` and `optionalDependencies`, then theirs; peers are the server's):
   - **the server's own copy**: a `@qodalis/*` package or one the server already resolves is shared, never installed
     or shadowed (the loader resolves it to the server's copy); at a version outside the range the install is refused
     (400 `incompatible dependency: <id>@<range> (the server has <version>)`), as is a `@qodalis/*` package the host
     lacks;
   - **pinned by the plugin store**: when the version record has `dependencies: [{ id, version, integrity, range }]`
     (npm's sha512), exactly the pinned version (it must be in the range: else 400 `incompatible dependency`), its npm
     record agreeing with the pin and its tarball matching it (502 `integrity mismatch`); a dependency the server
     lacks and that has no pin is refused: 400 `untrusted dependency: <id> (not pinned by the plugin store)`;
   - **no pins**: only a dependency the host trusts (`trustedDependencies`: a name, `@scope/*` or `prefix*`), the
     newest version in the range from the registry's packument (`dist-tags.latest` when it is in the range), its
     tarball matching the registry's sha512; any other is refused: 400 `untrusted dependency: <id> (the plugin store
     pins none and the server does not trust it)`.

   An optional dependency that cannot be installed is left out. Every refusal happens before anything is stored.
5. unpacks the verified tarball into `<dataDir>/server-plugins/node_modules/<package>` and its dependencies into that
   package's own `node_modules` (staged, then swapped in), itself: npm is not run, nothing else is fetched and no
   install script ever runs (stronger than `--ignore-scripts`). The tarball stays in `tarballs/`;
6. records the plugin in `<dataDir>/server-plugins/installed.json` (with the `dependencies` it installed: `{ id,
   version, integrity, source: 'pinned' | 'trusted' }`) (written atomically) and marks a restart as required
   (`plugin:<name>`, source `plugins`, `Install <name> <version>`); audit `server.plugin.install`, event
   `server:plugins-changed` (audience `admin:access`).

The server loads it at the next start ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). An update
works the same way (the package folder replaced); a removal deletes the package's folder. Each marks the restart, or clears it when the installed list is back
to what the server runs (an install removed before a restart, an update back to the running version).

### Server plugin store API

Mounted at `/api/v1/qd/server/marketplace`. Reading needs `admin:access`; `POST`, `PUT` and `DELETE` need
**`plugins:install`** (core catalog, group Server; `console:install` is for Console plugins only).

| Method | Endpoint | Description |
|---|---|---|
| GET | `/` | `{ "marketplaceUrl": "https://plugins.qodalis.com", "install": "verified", "platform": "node", "serverVersion": "1.0.0-beta.31", "enabled": true }` (`enabled`: false with `createQdServer({ serverPlugins: false })`) |
| GET | `/plugins?query=&page=&pageSize=&platform=` | The plugin store's server plugins, annotated (below); 502 `plugin store unreachable`. `platform`: `this` (default: `kind=server&platform=node&serverVersion=<this>`), `all` (`kind=server`, every server plugin), `node`, `python` or `dotnet` (passed on as `platform=`); 400 for anything else. A plugin without a Node package is listed with `platform: null`, `allowed: false`, `blockedReason: "not available for node"`; outside `this` and `node`, whether a version fits this server is checked by the details and the install |
| GET | `/plugins/{name}` | One plugin: every platform's versions (`versions`, each with `platform`), the Node ones with `allowed` and `blockedReason`; `autoInstall` from the newest Node package's npm record |
| GET | `/installed` | The installed plugins and how they run (below), with their plugin dependencies (`requires`, `optional`, `requiresCapability`, `provides`, `dependencies`, `dependents`, `auto` for one installed as a dependency) |
| GET | `/plan?action=install\|update\|remove&name=&version=` | What the change does to the other plugins: `install`, `update`, `satisfied`, `optional`, `capabilities`, `conflicts`, `dependents`, `ok` ([plugin dependencies](../../README.md#plugin-dependencies)) |
| POST | `/installed` | `{ name, version?, dependencies? }`: **202** with the installed plugin, `restartRequired` and `installed` (the plugins it requires first, then it); `dependencies: false` installs it alone; 409 `{ code: "dependency-conflict", plan }` |
| PUT | `/installed/{name}` | `{ version?, force? }`: 202 (`changed`, `previousVersion`, `installed`), 200 with `changed: false` when it already is that version; 409 `{ code: "breaks-dependents", plan }` unless `force` |
| DELETE | `/installed/{name}?force=true` | 202; the plugin keeps running until the restart (`status: "removed"`); 409 `{ code: "has-dependents", dependents }` while installed plugins require it, unless `force` |

A `GET /plugins` item is the plugin store's item plus:

```json
{
  "name": "weather",
  "kind": "server",
  "title": "Weather",
  "publisher": { "id": "@qodalis", "name": "qodalis", "verified": true },
  "platforms": {
    "node": { "package": "@qodalis/server-plugin-weather", "registry": "npm", "latest": "1.1.0", "install": "npm install @qodalis/server-plugin-weather" },
    "python": { "package": "qodalis-server-plugin-weather", "registry": "pypi", "latest": "1.0.0b31", "install": "pip install qodalis-server-plugin-weather" }
  },
  "latest": "1.1.0",
  "compatible": true,
  "platform": { "package": "@qodalis/server-plugin-weather", "latest": "1.1.0", "installed": null, "compatible": true },
  "otherPlatforms": ["python", "dotnet"],
  "autoInstall": true,
  "updateAvailable": false,
  "allowed": true
}
```

`platform` is null without a Node package; `reason` (when not `compatible`) is the plugin store's, e.g. `needs server
^99.0.0 (this server has 1.0.0-beta.31)`. `blockedReason` (only when `allowed` is false): `server plugins disabled`,
`install disabled`, `unverified publisher`, `not available for node`, `needs setup in code` (with `autoInstallReason`),
or the range's reason.

`GET /installed` (and the body of `POST`, `PUT`, `DELETE` with `restartRequired`):

```json
[
  {
    "name": "weather",
    "package": "@qodalis/server-plugin-weather",
    "version": "1.1.0",
    "title": "Weather",
    "icon": "🌤️",
    "description": "The weather plugin",
    "installedAt": "2026-11-25T10:04:05.123Z",
    "installedBy": "admin",
    "status": "pending",
    "loadedVersion": "1.0.0",
    "updateAvailable": false
  },
  {
    "name": "users-postgres",
    "package": "@qodalis/server-plugin-users-postgres",
    "version": "1.0.0-beta.31",
    "title": "Users on PostgreSQL",
    "icon": "🐘",
    "description": null,
    "installedAt": "2026-11-25T10:06:00.000Z",
    "installedBy": "admin",
    "status": "needs-configuration",
    "loadedVersion": "1.0.0-beta.31",
    "missing": ["settings.connectionString"],
    "settings": "users-postgres"
  }
]
```

`status`: `loaded` (runs this version), `needs-configuration` (running, but its required settings have no value:
`missing` lists them as `<section>.<key>` or a reason; it registered nothing, save them on the Config page or with
`config set`, then restart), `pending` (installed or updated, runs after a restart), `failed` and `skipped` (the last
start could not load it, or the host installed the same package: `error`), `removed` (removed, running until a
restart). `settings`: the id of its config provider (`GET /api/v1/qd/config/<id>`), once it registered one.

`installed.json`:

```json
{
  "plugins": [
    {
      "name": "weather",
      "package": "@qodalis/server-plugin-weather",
      "version": "1.1.0",
      "integrity": "sha512-…",
      "title": "Weather",
      "icon": "🌤️",
      "installedAt": "2026-11-25T10:04:05.123Z",
      "installedBy": "admin",
      "settings": "weather"
    }
  ]
}
```

A plugin the last start found without a required setting keeps `"status": "needs-configuration"` and `"missing"` there
(cleared once it loads).

### Tools for the Plugin store plugins (`plugins_*`)

The plugin gives the MCP endpoint and the AI assistant tools to find, install and configure server plugins. They call the same services as the
`admin plugins` command and the routes above. Reading needs `admin:access`; every change also needs `plugins:install`, and the settings tools need
`config:read` or `config:write` besides.

| Tool | Class | Does |
|---|---|---|
| `plugins_search`, `plugins_info`, `plugins_installed` | read | Search the Plugin store's server plugins (`platform`: `this`, `all`, `node`, `python`, `dotnet`); one plugin with its versions; what is installed, with its status |
| `plugins_plan` | read | What installing, updating or removing a plugin would do (the plugins installed or updated with it, conflicts, dependents); changes nothing |
| `plugins_install`, `plugins_update` | change | Install or update a plugin (with what it requires unless `withDependencies` is false; `force` for an update that breaks a dependent). It runs after a restart. |
| `plugins_remove` | destructive | Remove an installed plugin (`force` to remove one that others require) |
| `plugins_settings_get` | read | A plugin's settings as `<section>.<key>`, with value, default and type. A secret shows only `{ secret: true, set }`. |
| `plugins_settings_set` | change | Change settings (`null` resets to the default). A secret setting takes only a `secret://` reference to a vault secret, never a value. |

`plugins_install`, `plugins_update` and `plugins_remove` have a **preview**: the dependency plan as blocks, shown to the person before the call. A preview
changes nothing. `plugins_settings_set` refuses the settings of the assistant's own plugins (`ai`, `ai-*`) with "The assistant cannot change its own
settings." Restarting stays the command `admin restart`, marked `destructive`. The AI assistant asks for approval for `plugins_install` and
`plugins_update` every time by default (its setting `alwaysAsk`).

## Color scheme

Match the Console to your own design with `setTheme()`:

```typescript
const adminPlugin = new QdAdminBuilder()
    .setCredentials('admin', 'my-secret-password')
    .setTheme({
        mode: 'system',
        light: {
            primary: '#2a6bba', primaryHover: '#1f5596', accent: '#2a6bba',
            background: '#f1f6fa', backgroundAccent: '#f1f6fa', surface: '#ffffff',
            border: '#d9e3ec', heading: '#142231', text: '#142231', muted: '#5d6f82',
        },
        dark: {
            primary: '#4f9be0', primaryHover: '#3f8ad3', onPrimary: '#0d1823', accent: '#4f9be0',
            background: '#0d1823', backgroundAccent: '#0d1823', surface: '#13212f', popover: '#13212f',
            border: '#22364a', text: '#e6eef6', muted: '#93a6b9',
        },
    })
    .build({ registry, eventSocketManager, builder, executor });
```

`setTheme()` throws on an invalid theme. The types (`AdminTheme`, `AdminThemeColors`, `AdminThemeMode`) and
`validateAdminTheme()` are exported.

`mode` is `dark` (default), `light`, or `system` to follow the browser's `prefers-color-scheme`. Each scheme takes any
subset of the tokens below; the ones you leave out keep their defaults.

Values must be plain CSS colors: hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), a color function with numeric arguments
(`rgb()`, `rgba()`, `hsl()`, `hsla()`, `hwb()`, `lab()`, `lch()`, `oklab()`, `oklch()`) or a named color. Anything else
(an unknown mode or token, `var()`, `url()`, `;` ...) is rejected at startup with an error naming the token, so a theme
cannot inject CSS.

The plugin serves the validated scheme at `GET /qd/admin/theme.json` (public, like the Console files, since the
sign-in page uses it), e.g. `{"mode":"system","dark":{"primary":"#4f9be0"},"light":{"primary":"#2a6bba"}}`. The
Console applies it before its first render.

The defaults match the Qodalis CLI panel: its grays, indigo accent with the violet glow, and status colors in dark; the same palette for light backgrounds in light.

| Token | CSS variable | Used for | Dark default | Light default |
| --- | --- | --- | --- | --- |
| `primary` | `--qd-primary` | Primary buttons, active navigation, toggles, focus rings | `#8a95f8` | `#4a41e0` |
| `primaryHover` | `--qd-primary-hover` | Primary buttons on hover | `#a5b4fc` | `#4338ca` |
| `onPrimary` | `--qd-on-primary` | Text and icons on `primary` | `#0f1524` | `#ffffff` |
| `accent` | `--qd-accent` | Highlighted text: links, command names, active items | `#a78bfa` | `#6d28d9` |
| `background` | `--qd-background` | Page background | `#0f1524` | `#e6e9f0` |
| `backgroundAccent` | `--qd-background-accent` | Start of the page background gradient (set it to `background` for a flat page) | `#141b2b` | `#eceef4` |
| `sidebar` | `--qd-sidebar` | Sidebar background | `#171f30` | `#f1f3f8` |
| `surface` | `--qd-surface` | Cards, panels and tables | `rgba(255, 255, 255, 0.05)` | `#f9fafc` |
| `popover` | `--qd-popover` | Dialogs and dropdown menus (opaque) | `#1a2233` | `#ffffff` |
| `control` | `--qd-control` | Inputs, secondary buttons, chips | `rgba(255, 255, 255, 0.09)` | `rgba(15, 23, 42, 0.08)` |
| `controlHover` | `--qd-control-hover` | Inputs and secondary buttons on hover | `rgba(255, 255, 255, 0.14)` | `rgba(15, 23, 42, 0.14)` |
| `field` | `--qd-field` | Background of text fields, selects and editors | `rgba(255, 255, 255, 0.05)` | `#ffffff` |
| `fieldBorder` | `--qd-field-border` | Border of text fields, selects and editors (keep it at 3:1 against the field and the page) | `#7a8393` | `#767f8d` |
| `border` | `--qd-border` | Borders and dividers | `#2c3648` | `#ced4de` |
| `overlay` | `--qd-overlay` | Backdrop behind dialogs | `rgba(0, 0, 0, 0.6)` | `rgba(17, 24, 39, 0.5)` |
| `heading` | `--qd-heading` | Headings and values | `#ffffff` | `#0b1220` |
| `text` | `--qd-text` | Body text | `rgba(255, 255, 255, 0.87)` | `#172033` |
| `muted` | `--qd-muted` | Secondary text and labels | `rgba(255, 255, 255, 0.66)` | `#3b4658` |
| `subtle` | `--qd-subtle` | Hints, placeholders, timestamps | `rgba(255, 255, 255, 0.54)` | `#515b6b` |
| `success` | `--qd-success` | Success states | `#42ba53` | `#15682d` |
| `warning` | `--qd-warning` | Warning states | `#f08a42` | `#993d00` |
| `error` | `--qd-error` | Errors and destructive actions | `#fa7d77` | `#ab1c26` |
| `info` | `--qd-info` | Informational states | `#5ea9ff` | `#0856b4` |

## Command modules

The Plugins page also lists the command modules, each with its commands and a switch that disables them
(`/api/v1/qd/plugins`). A module added with `builder.addModule(...)` is listed with its name, version, description and
`icon` (one emoji or an image URL). Commands registered on their own (`builder.addProcessor(...)`) are listed under the
module their `module` property names (case-insensitive). To describe such a group, add a module of the same name with
no processors of its own:

```typescript
class ShopModule extends CliModule {
    name = 'shop';
    version = '1.0.0';
    description = 'Shop administration';
    icon = '🛒';
    processors = []; // StatsCommand etc. set module = 'shop'
}

builder.addModule(new ShopModule())
    .addProcessor(new StatsCommand())
    .addProcessor(new OrdersCommand());
```

A group without such a module takes its version and author from its first command and has no description or icon.

## Name and icon

By default the Console is "Qodalis Cli Admin" with the Qodalis Solutions logo. An application that ships it
under its own name sets `setBranding()`:

```ts
new QdAdminBuilder().setBranding({
    name: 'RateBell',          // browser tab, sidebar, sign-in page
    iconUrl: '/favicon.svg',   // http(s) URL, root-relative path or base64 data:image URL
    qdName: 'RateBell CLI',   // the terminal's welcome banner
});
```

Anything left unset keeps the Qodalis default. The terminal's copyright line, docs link and `version` stay Qodalis
CLI's. The values are served with the color scheme at `/qd/admin/theme.json`; `setBranding()` throws on an
invalid value.

## Terminal commands

The plugin brings the `admin` command (registered by `mountPlugin`). It reads the same services as the admin routes.
On a protected server every sub-command needs `admin:access`; `admin logs` also needs `logs:read`, `admin console
install|update|remove` also `console:install`, `admin plugins install|update|remove` `plugins:install`, `admin restart` (but not `admin restart status`) `server:restart`. Server settings are
the core [`config`](../../README.md#terminal-commands) command; a Console plugin's settings are changed after its install with
`config set console-plugins.<id>.<key> <value>` (`config:write`). Lists take `--json` (the payload of the matching route). Every sub-command
writes output v2: typed tables and key-values (statuses, dates, durations, numbers), callouts, progress for installs
and checks, and follow-up actions (a row opens its detail command); an older web CLI or MCP gets the same information
as text and tables. Commands that remove or stop something ask first (`--yes` / `-y` answers; where the command
cannot ask, MCP or a script, it ends with exit code 1 and asks for `--yes`). `admin updates` needs `updates:read` or
`plugins:install`, like `GET /updates`.

Everything the Console's plugin pages do has a command: the module list and toggle (`admin plugins`, `show`,
`enable`, `disable`), a plugin's page (`admin plugins show`), the dependency graph (`deps`), the plugin store's server
plugins (`search`, `info`, the plan before `install`/`update`/`remove`, `installed`), its Console plugins (`admin
console ...`, `config` for their settings), and the Updates tab (`admin updates [check]`).

| Command | Permission | Does |
|---|---|---|
| `admin`, `admin status [--json]` | `admin:access` | Server package and version, platform, uptime, memory, CPU, connections, commands, jobs, features (`GET /status`) |
| `admin status --history [--minutes 60] [--json]` | `admin:access` | Summary of the status samples of the last minutes (1-1440): count, min/avg/max memory and CPU, peak connections (`GET /status/history`) |
| `admin plugins`, `admin plugins list [--json]` | `admin:access` | Command modules: id, name, version, enabled or disabled, commands; each row opens `admin plugins show <id>` (`GET /plugins`) |
| `admin plugins show <id> [--json]` | `admin:access` | One plugin as its Console page shows it: version, status (with a callout when it needs configuration, other plugins or a restart, or failed), source, package, module state and commands, settings provider, requires, required by, install record; actions Configure (`config get <provider>`), Enable/Disable, Dependencies, Restart, Remove (`GET /plugins/{id}`, `/plugins/installed`, `/server/marketplace/installed`) |
| `admin plugins enable <id> [--json]`, `admin plugins disable <id> [--yes] [--json]` | `admin:access` | Turns a module's commands on or off, like `POST /plugins/{id}/toggle` but idempotent (`... is already enabled.`); disabling asks first; the `admin` module itself cannot be disabled from the terminal |
| `admin plugins search [<query>] [--platform this\|all\|node\|python\|dotnet] [--json]` | `admin:access` | The plugin store's server plugins: plugin, this server's package, version, platforms, publisher, verified, status (installed, update available, installable, blocked, in code) and why; each row opens `admin plugins info <name>` (`GET /server/marketplace/plugins`) |
| `admin plugins info <name> [--json]` | `admin:access` | One server plugin of the plugin store: package, latest, installed, status, publisher, platforms, and this server's versions with the server range each needs, what it requires, whether it may be installed (`GET /server/marketplace/plugins/{name}`) |
| `admin plugins installed [--json]` | `admin:access` | The server plugins installed from the plugin store: package, version, update available, status (loaded, pending restart, needs configuration, failed with its error, removed), when and by whom; callouts for the ones needing settings or a restart |
| `admin plugins deps [<id>] [--json]` | `admin:access` | Plugin dependencies: what a plugin requires (a status per line) and what requires it; without an id, every plugin with dependencies and the problems (`GET /plugins/dependencies`) |
| `admin plugins install <name>[@version] [--no-deps] [--dry-run] [--yes] [--json]` | `admin:access`, `plugins:install` | Shows the plan when other plugins come with it (`GET /server/marketplace/plan`), asks (default yes), then installs this server's package with the API's checks, and the plugins it requires first (`--no-deps`: alone); it runs after a restart (`POST /server/marketplace/installed`). `--dry-run`: the plan only (exit 1 when it cannot be done) |
| `admin plugins update <name>[@version] [--force] [--dry-run] [--yes] [--json]` | `admin:access`, `plugins:install` | The plan, a confirm (default yes), then the newest compatible version or the one given, with what it requires; refused when installed plugins need the current version, unless `--force` (`PUT /server/marketplace/installed/{name}`) |
| `admin plugins remove <name> [--force] [--dry-run] [--yes] [--json]` | `admin:access`, `plugins:install` | The plugins that require it, then asks; refused while installed plugins require it, unless `--force` (which also answers the confirm); it runs until a restart (`DELETE /server/marketplace/installed/{name}`) |
| `admin updates [--json]` | `admin:access`, `updates:read` or `plugins:install` | The last update check: server and Console plugins from the plugin store, plugins added in code, the server package, each with the command (or the install line) that updates it (`GET /updates`) |
| `admin updates check [--json]` | `admin:access`, `updates:read` or `plugins:install` | Checks the plugin store and npm now, then lists the updates (`POST /updates/check`) |
| `admin clients [--json]` | `events:admin` | Connected WebSocket clients: id, type, connected since, address (`GET /ws/clients`) |
| `admin logs [--level warn,error] [--search <text>] [--service <source>] [--since 5m\|1h\|7d\|<ISO date>] [-n 50] [--json]` | `admin:access`, `logs:read` | The newest matching log entries (1-1000), oldest first, as a table time, level, source, message (`GET /logs`) |
| `admin console`, `admin console list [--json]` | `admin:access` | The Console plugins installed from the plugin store: page id, package, version, update available, when and by whom (`GET /console/marketplace/installed`) |
| `admin console search [<query>] [--json]` | `admin:access` | The plugin store's Console plugins: package, version, publisher, verified, status and why, a missing server plugin (`GET /console/marketplace/plugins`) |
| `admin console info <name> [--store] [--json]` | `admin:access` | An installed plugin: page, files, and its settings with their values, defaults and rules; `--store`: the plugin store's entry and versions, installed or not (`GET /console/marketplace/plugins/{name}`) |
| `admin console config <name> [--json]` | `admin:access` | Its settings and values, where they live (provider `console-plugins`, section `<id>`) and the `config set` that changes one (`GET /console/marketplace/installed/{name}/config`) |
| `admin console install <name>[@version] [--config '<json>'] [--json]` | `admin:access`, `console:install` | Installs the newest version this Console runs, or the one given, with values for its settings, with the API's checks (`POST /console/marketplace/installed`) |
| `admin console update <name> [--config '<json>'] [--json]` | `admin:access`, `console:install` | Updates to the newest version, reporting the settings it drops (`PUT /console/marketplace/installed/{name}`) |
| `admin console remove <name> [--yes] [--json]` | `admin:access`, `console:install` | Asks, then removes the page, its files and its settings (`DELETE /console/marketplace/installed/{name}`) |
| `admin restart [--yes] [--reason <text>]` | `admin:access`, `server:restart` | The changes waiting for a restart and the mode, then asks `Restart the server now?` (`--yes` / `-y` answers it; where the command cannot ask, MCP or a script, it ends with exit code 1 and asks for `--yes`); restarts the server like `POST /server/restart` (audited with `via: command`) |
| `admin restart status [--json]` | `admin:access` | Start time, restart mode and supervisor (or why it cannot restart), the pending changes (`GET /server/restart`) |

The last update check is kept in the server's cache (`admin:updates`, twice the check interval) as well as in `<dataDir>/updates.json`: with a shared cache one copy checks (a scheduled check is skipped when a copy checked less than 0.9 intervals ago) and the others read its result, which every copy turns into its own notifications; the file is the cold start. With the memory cache each copy checks for itself.

On a server without the users plugin, `/execute` is open, and so are these commands. To follow the log live, use
`server logs` of the web CLI plugin `@qodalis/cli-server-logs` (the `/ws/v1/qd/logs` socket, `logs:read`).

```text
$ admin status
Server       @qodalis/server-node 1.0.0-beta.31
Platform     node v22.12.0 (linux)
Uptime       2h 5m
Started      2 hours ago
Memory       84.2 MB (process) · machine 9.8 GB of 16 GB used (61%)
CPU          1.3%
Connections  2 WebSocket, 0 shell
Commands     41
Jobs         1
Features     [filesystem] [jobs] [audit]
1 History · 2 Logs

$ admin status --history --minutes 15
Last 15 min
Samples   60
Interval  15 s
From      15 min ago
To        just now
Memory    min 80.1 MB  avg 82.4 MB  max 85.3 MB
CPU       min 0.2%  avg 1.1%  max 5.4%
Peak      3 WebSocket, 1 shell

$ admin plugins
ID         Name       Version  Status      Commands
weather    weather    1.0.0    ● enabled          1
databases  databases  1.0.0    ● enabled          1
admin      admin      1.0.0    ● enabled          1

$ admin plugins show weather
🔌 weather 1.0.0
Source    code
Module    ● enabled
Commands  [weather]
Settings  none
Required by  none
1 Disable

$ admin plugins disable weather
? Disable weather? Its 1 command is refused until it is enabled again. (y/N) y
Disabled weather (1 command).

$ admin logs --level warn,error -n 2
Last 2 of 7 entries
Time                 Level    Source  Message
2026-11-25 10:01:12  ● WARN   jobs    cleanup took 12 s
2026-11-25 10:03:40  ● ERROR  db      connection timeout

$ admin console search
Package                       Version  Publisher  Verified  Status         Detail
@qodalis/console-module-jobs  1.1.0    @qodalis   ✓         ● installable
@acme/console-plugin-tickets   2.0.0    @acme      ✗         ● blocked      unverified publisher

$ admin console install @qodalis/console-module-jobs@1.0.0
✓ Installed @qodalis/console-module-jobs@1.0.0: the Console page "Jobs" (/x/jobs).
1 Info

$ admin console
1 Console plugin(s) from https://plugins.qodalis.com (install: verified)
ID    Package                       Version  Update  Installed      By
jobs  @qodalis/console-module-jobs  1.0.0    ✓       2 minutes ago  admin
1 Update @qodalis/console-module-jobs

$ admin console update @qodalis/console-module-jobs
✓ Updated @qodalis/console-module-jobs from 1.0.0 to 1.1.0.

$ admin console install @acme/console-plugin-tickets --config '{"refreshSeconds":1,"mode":"huge"}'
Error: validation failed
  refreshSeconds: must be at least 5
  mode: must be one of: compact, full

$ admin console install @acme/console-plugin-tickets --config '{"refreshSeconds":60}'
✓ Installed @acme/console-plugin-tickets@1.0.0: the Console page "Tickets" (/x/tickets).
1 Settings · 2 Info

$ admin console config @acme/console-plugin-tickets
🔑 @acme/console-plugin-tickets settings
Key             Value              Type      Default            Rule                  Changed
refreshSeconds  60                 number    30                 min 5; max 3600       ✓
columns         ["name","status"]  string[]  ["name","status"]                        ✗
mode            compact            enum      compact            one of compact, full  ✗
ℹ Changing them
  They live in the config provider console-plugins, section tickets (version 1): config set
  console-plugins.tickets.<key> <value> changes one, config reset console-plugins.tickets.<key> restores its default.
1 Show in config · 2 Change

$ config set console-plugins.tickets.mode full
Updated console-plugins.tickets.mode = full (version 2)

$ admin console update @acme/console-plugin-tickets --config '{"theme":"dark"}'
Updated @acme/console-plugin-tickets from 1.0.0 to 2.0.0.
⚠ Settings dropped (the new version no longer accepts them): refreshSeconds, mode
1 Settings

$ admin console remove @qodalis/console-module-jobs
? Remove the Console plugin @qodalis/console-module-jobs@1.1.0 (the page jobs) and its settings? (y/N) y
Removed @qodalis/console-module-jobs@1.1.0 (the page jobs).

$ admin console install @acme/console-plugin-tickets
Error: publisher not verified

$ admin restart
1 change(s) take effect after a restart
Change              Source  Since
CORS: Mode changed  config  2 min ago
Mode  self (starts itself again)
? Restart the server now? (y/N)

$ admin restart --yes --reason "apply CORS"
⚠ Restarting the server to apply 1 pending change(s) (self mode)
  The connection drops and comes back once it runs again.

$ admin restart status
Running since  5 min ago
Mode           exit (exits for docker to start it again)
Supported      ✓
No changes are waiting for a restart.
```

Server plugins (the restart between the two `admin plugins installed`):

```text
$ admin plugins search
Plugin   Package                             Version        Platforms             Publisher  Verified  Status         Detail
weather  @qodalis/server-plugin-weather  1.0.0-beta.31  node, python, dotnet  qodalis    ✓         ● installable
users    @qodalis/server-plugin-users    1.0.0-beta.31  node, python, dotnet  qodalis    ✓         ● installable
kanban   @acme/server-plugin-kanban      0.1.0          node                  acme       ✗         ● blocked      unverified publisher

$ admin plugins install store --dry-run
Plugin    Action      Version  From  Detail
store     ● install   2.0.0
contacts  ● install   1.3.0          required by store (>=1.2)
ℹ The plan can be carried out
  Nothing was changed (--dry-run).

$ admin plugins install weather@1.0.0-beta.30
? Install weather 1.0.0-beta.30? (Y/n)
✓ Installed weather: @qodalis/server-plugin-weather@1.0.0-beta.30.
⚠ Restart required
  Restart the server to apply it: admin restart (or the Console).
1 Restart

$ admin plugins install admin
✗ Error: needs setup in code: hosts the Console and the plugin store itself: mount it in code (QdAdminBuilder)

$ admin plugins installed
1 server plugin(s) from https://plugins.qodalis.com (install: verified)
Plugin   Package                             Version        Update  Status     Error  Installed      By
weather  @qodalis/server-plugin-weather  1.0.0-beta.30  ✓       ● pending         1 minute ago   anonymous
⚠ Restart required
  weather: Restart the server to apply it: admin restart (or the Console).
1 Update weather · 2 Restart

$ admin plugins update weather
? Update weather from 1.0.0-beta.30 to 1.0.0-beta.31? (Y/n)
✓ Updated weather from 1.0.0-beta.30 to 1.0.0-beta.31.
⚠ Restart required
  Restart the server to apply it: admin restart (or the Console).
1 Restart

$ admin plugins remove weather
? Remove the server plugin weather 1.0.0-beta.31? (y/N) y
Removed weather (@qodalis/server-plugin-weather@1.0.0-beta.31).
⚠ Restart required
  Restart the server to apply it: admin restart (or the Console).
1 Restart

$ admin updates
Last checked  10 minutes ago
Updates       1
Kind           Name     Package                             Current        Latest         Update with
server plugin  weather  @qodalis/server-plugin-weather  1.0.0-beta.30  1.0.0-beta.31  admin plugins update weather
1 Check now
```

The list does not know yet that a plugin needs setup in code (the plugin store does not index `autoInstall`): the
install reads it from the package's npm record before anything is downloaded, and `GET /plugins/{name}` shows it.

## Install from the Console

Not installable at runtime: its package declares `"autoInstall": false` (it hosts the Console and the plugin store itself: mount it in code with `QdAdminBuilder`), so the plugin store and the
Console list it with "needs setup in code" and `admin plugins install admin` refuses it. Set it up in code as shown
above.

## License

MIT

`npm run copy-console` embeds the Console from `QODALIS_CONSOLE_DIST` (a folder with `index.html`, e.g. a Console worktree's `dist`), the sibling `qodalis-console` checkout, or the npm package `@qodalis/console`.

## Health

The update check is also the check of what it reads: `plugin-store` (the Plugin store, description its URL) and `npm-registry` (the npm registry) are listed in the server's health list at start, `unknown` until the first check, `ok` after a check that read them, `failing` after one that could not (the error is the entry's `lastError`).

## Error pages

The server answers an unmatched `GET`/`HEAD` that accepts `text/html` (an `Accept` header naming `text/html` or `application/xhtml+xml`; `*/*` or none does not count) with its own page, outside `/api` and `/ws`; those and every other request keep the framework's answers. Kinds 404, 403 (the host-not-allowed refusal), 500 (an error no handler took, never its message or stack; 4xx errors keep their own answer) and 503 (Maintenance). Headers: `Content-Type: text/html; charset=utf-8`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'`, `Referrer-Policy: no-referrer`, `Vary: Accept, Accept-Language`, 503 also `Retry-After: 120`; `HEAD` has no body. The built-in page is chosen by `Accept-Language` (quality, then order; region tags by their base) among `en de es fr it ja ko pt ro ru zh`, English otherwise.

Settings, section `errorPages` of the `console` provider (written with the config permission `config:write`, like every setting; the spec's `admin:settings` is not a permission of this server): `notFound`, `noAccess`, `serverError`, `maintenancePage` (string, `editor: 'html'`, empty or `null` = built-in page) and `maintenance` (boolean, default false). Tokens `{{path}}`, `{{status}}`, `{{serverName}}`, `{{homeUrl}}` are filled in **one pass**, HTML-escaped (`& < > " ' \``), so a value is never read as a token. `{{path}}` is the decoded path without the query, at most 500 characters. `serverName` is the branding name, else the app name (`QdAppOptions.name`), else `Qodalis Server`. `homeUrl` is `/` while a site or the Console redirect answers `/`, else `/qd/admin/`. A page is refused on save (400, field `<key>`) when it is not text, is longer than 256 KB (UTF-8 bytes), contains `<script`, `<iframe`, `<object`, `<embed` or `<base` (case-insensitive, also a closing tag), contains `http-equiv`, or has an attribute `on...=` inside a start tag (quote-aware). `GET /api/v1/qd/console/error-pages/defaults?language=` (auth) answers `{ items: [{ status, setting, html }], total: 4 }`, the built-in pages with their tokens, for the editor. Builder: `setErrorPage(status, html | undefined)` sets the default of a kind (a stored value wins; the same refusals, thrown by `build()`).
