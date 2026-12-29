# @qodalis/server-plugin-portal

Portal plugin for [Qodalis server (Node.js)](https://github.com/qodalis-solutions/server-node): your documentation site at one mount. It serves the prebuilt portal site (`@qodalis/server-portal`), which shows the guides of the [docs plugin](../docs/README.md) and the API reference (code samples, "try it") of the [public-api plugin](../public-api/README.md), in one navigation; each section also works alone. Implements the same contract as the .NET (`Qodalis.Server.Plugin.Portal`) and Python servers.

## Install

```bash
npm install @qodalis/server-plugin-portal
```

## Usage

```typescript
import { QdDocsBuilder } from '@qodalis/server-plugin-docs';
import { QdPublicApiBuilder } from '@qodalis/server-plugin-public-api';
import { QdPortalBuilder } from '@qodalis/server-plugin-portal';

const docs = new QdDocsBuilder().addFolder('docs').build();
const publicApi = new QdPublicApiBuilder().setUsers(users).setOpenApi('openapi.json').build();
const portal = new QdPortalBuilder()
    .setName('RateBell API')
    .setLogoUrl('/logo.svg')
    .setTheme({ mode: 'system', light: { primary: '#0a7' } })
    .addFooterLink({ label: 'Terms', url: 'https://example.com/terms' })
    .addSection(docs)
    .addSection(publicApi)
    .build();

cli.mountPlugin(docs);
cli.mountPlugin(publicApi);
cli.mountPlugin(portal); // http://host/qd/portal
```

## Routes

The portal answers these paths under its mount (GET and HEAD). Away from `/` it also answers every other path under `assets/`, `guides/` and `reference/` with its own 404 `{ "error": "not found" }`; anything else under the mount falls through to your routes. At a root mount (`setPath('/')`) only the paths below are the portal's, and an unknown or missing one falls through, so `GET /v1/rates` or `GET /health` are never shadowed, whatever the order they are registered in.

| Path | Answer |
|---|---|
| the mount, `/`, `/guides/<slug>`, `/reference`, `/reference/<tag>` | The site's `index.html` (`Cache-Control: no-cache`), its `<base href="/" />` rewritten to the mount |
| `/portal.json` | Which sections exist, with the name, logo, theme and footer links (below) |
| `/assets/<file>`, `/favicon.svg` | The site's files (`/assets/` cached for a year: their names change with each build). A missing asset: the portal's 404 `{ "error": "not found" }` away from `/`, falls through to your routes at a root mount; a missing `favicon.svg` always falls through |

```json
{
  "name": "Documentation",
  "logo": null,
  "theme": { "mode": "system", "dark": {}, "light": {} },
  "footerLinks": [{ "label": "Terms", "url": "https://example.com/terms" }],
  "docs": { "title": "Guides", "pages": "/qd/docs/pages" },
  "api": { "title": "API reference", "openapi": "/qd/api/openapi.json", "swagger": "/qd/api/swagger" }
}
```

`docs` and `api` are `null` when that plugin's section was not added (with neither, the site shows "Nothing published yet"). No sign-in is needed, on a protected server too, under `/api` as well: the portal declares its pages, `portal.json`, `/assets/*`, `/guides/*` and `/reference/*` as public routes. The server hands such requests to the portal alone, never to one of your routes or a CLI route, and every path under those prefixes the portal does not serve is its own 404 `{ "error": "not found" }` (at a root mount, unknown paths still fall through to your routes).

On a protected server, a request to a public route of the portal, docs or public-api plugin under `/api` is answered inside the server's auth gate, which runs first. Middleware you add to the app after `createQdServer` (a rate limiter, request logging, compression) does not run for it; add such middleware before the CLI server's app, for example on a parent app (`outer.use(limiter); outer.use(cli.app)`).

**The mount must be a path your app does not use for its own routes.** A mount holding the CLI's routes or inside them (`/api`, `/ws`, `/api/v1`, `/api/v1/qd/...`) is refused with `invalid portal path: <path>`.

When your app is mounted under a path (a parent Express app's `app.use('/prefix', cli.app)`), that prefix is added to the `portal.json` URLs and to `<base href>`. A prefix starting with `//` or `/\`, or holding whitespace or control characters (it would point them at another host) answers 400 `{ "error": "invalid path base" }` on the pages and `portal.json`.

## The site

The site is found as on the .NET server: `setSiteDir(dir)` alone when given (no other location is tried); otherwise the installed `@qodalis/server-portal` package, then the sibling `qodalis-console/portal/dist`, then the copy bundled into this package (`site/`, made by `npm run build`; `prepublishOnly` fails when there is no site to bundle). Without one, `[qd] portal site not found; the portal is not served` is logged once and nothing is served, `portal.json` included.

## Builder

| Method | Default | Description |
|---|---|---|
| `setPath(path)` | `/qd/portal` | The mount: `/` or `/segment[/segment]` (`invalid portal path: <path>`) |
| `setName(name)` | `Documentation` | 1-80 characters without control characters |
| `setLogoUrl(url)` | none | An http(s) URL, a root-relative path or a base64 `data:image/…` URL (up to 200 000 characters) |
| `setTheme({ mode, dark, light })` | `system`, no colours | The Qodalis Console's 23 colour tokens (`primary`, `background`, `text`, …), as the admin theme accepts them |
| `addFooterLink({ label, url })` | | At most 20; `label` 1-80 characters, `url` http(s) or root-relative |
| `addSection(plugin)` | | The docs or public-api plugin (its `portalSection`); one of each kind (`portal section already registered: <kind>`) |
| `setSiteDir(dir)` | resolved | The site's directory |
| `build()` | | `{ prefix, router, qdRoutes: false, publicRoutes, installedPlugin, configProviders, module, status() }`; throws on invalid options |

## Terminal commands

`portal`, registered by `mountPlugin`. It needs `config:read` on a protected server: it shows the portal's settings, as
`config get portal` does (the portal itself stays public). The site's content comes from the
[docs plugin](../docs/README.md#terminal-commands) (`docs list`, `docs read`) and the
[public-api plugin](../public-api/README.md#terminal-commands) (`api usage`).

| Command | Permission | Does |
|---|---|---|
| `portal`, `portal status [--json]` | `config:read` | The mount, whether the site was found and where from, the sections (docs with its page count, the API's title and OpenAPI URL) and the current branding |

The web terminal shows the portal and site as key-value (Site as a found / not found status), a Sections table
(Section, Title, Pages, URL), the Branding key-value, the hint as a callout and the action Branding (`config get
portal.branding`). As plain text (MCP, older clients):

```text
$ portal
Portal: /qd/portal
Site: found
Source: @qodalis/server-portal
Directory: /app/node_modules/@qodalis/server-portal/dist
Sections
Section | Title | Pages | URL
docs | Guides | 12 | /qd/docs/pages
api | API reference |  | /qd/api/openapi.json
Branding
name: RateBell API
logoUrl: /logo.svg
themeMode: system
footerLinks: Terms (https://example.com/terms)
Change the branding with config set portal.branding.<key> <value> (name, logoUrl, themeMode, footerLinks).
Branding: config get portal.branding
```

Where the site came from (Source): `setSiteDir`, `@qodalis/server-portal`, `qodalis-console/portal/dist` or `bundled with the plugin`; without one, `Site: not found` and the warning
`The portal is not served: install @qodalis/server-portal or call setSiteDir.` Without sections:
`No sections: the site shows "Nothing published yet".`

`--json` prints `portal.json` (with the current branding; `docs` adds `pageCount`) and the site:

```json
{
  "name": "RateBell API",
  "logo": "/logo.svg",
  "theme": { "mode": "system", "dark": {}, "light": {} },
  "footerLinks": [{ "label": "Terms", "url": "https://example.com/terms" }],
  "docs": { "title": "Guides", "pages": "/qd/docs/pages", "pageCount": 12 },
  "api": { "title": "API reference", "openapi": "/qd/api/openapi.json", "swagger": "/qd/api/swagger" },
  "site": { "path": "/qd/portal", "found": true, "source": "package", "dir": "/app/node_modules/@qodalis/server-portal/dist" }
}
```

`site.source` is `siteDir`, `package`, `checkout`, `bundled`, or `null` when the site was not found.

## Configuration

The plugin brings the `portal` config provider (the server's [config providers](../../README.md)): the branding
changes at runtime, through `config set`, the Console's Settings page or `PATCH /api/v1/qd/config/portal/branding`
(`config:write`). The builder's values are the defaults, stored values override them, and every change is in the next
`/portal.json`, no restart. `null` (`config reset`) brings the builder's value back. Changes are kept in the server's
default config store, or in the provider's own with `setConfigStore(store)` on the builder.

| Setting | Type | Rules |
|---|---|---|
| `portal.branding.name` | string | 1-80 characters without control characters |
| `portal.branding.logoUrl` | string | An http(s) URL, a root-relative path or a base64 `data:image/…` URL (up to 200 000 characters), as `setLogoUrl` checks it; `''` for no logo. A `string` rather than a `url`: a `url` setting must be absolute |
| `portal.branding.themeMode` | enum | `system`, `light` or `dark` |
| `portal.branding.footerLinks` | json | A list of at most 20 `{ "label", "url" }` links, as `addFooterLink` checks them |
| `portal.site.path`, `.siteFound`, `.sections` | read-only | The mount, whether the site was found, the sections added (`docs`, `api`) |

```text
$ config set portal.branding.name "RateBell API"
$ config set portal.branding.themeMode dark
$ config set portal.branding.footerLinks '[{"label":"Terms","url":"https://example.com/terms"}]'
$ config reset portal.branding.logoUrl
```

The theme's colour tokens (`setTheme({ dark, light })`) stay in code: 23 tokens per scheme would make a long settings
page, and a wrong colour is easier to catch in review.

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install portal`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into
`<dataDir>/server-plugins` and loads it at the next start ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)).
Its entry (`qodalis.entry`, `dist/plugin.js`) brings the developer portal at its path. Its setup is the `portal-plugin` provider; branding and colours stay the `portal` provider's. Load order: 60 (`DEFAULT + 10`): after the docs and public-api plugins it shows (the `portal.section.docs` and `portal.section.api` services).

| Setting | Type | Default | | |
|---|---|---|---|---|
| `path` | string | `/qd/portal` | required | Where the portal is served (/ for the root) |
| `name` | string | `Documentation` | required |  |
| `logoUrl` | string | — |  | An http(s) URL or a root-relative path; empty: none |

Every setting needs a restart. Set them on the Config page or with `config set portal-plugin.settings.<key> <value>`, then
restart. Without a docs or public-api plugin it is `needs-configuration`. A plugin waiting for a required setting is `needs-configuration`: it registers nothing, is listed
with that status and its `missing` settings (installed.json, `GET /api/v1/qd/server/marketplace/installed`, the
installed plugins), and runs once they are saved and the server restarts. Secrets are kept by the config store
(`<dataDir>/plugin-settings.json` while the server keeps its settings in memory), never returned (`isSet` only).
The plugin store reads these settings from `qodalis.config` of the package.json (`npm run sync:plugin-config`).

## Install in code

The same entry and settings: `builder.addPlugin(entry, options)` runs it with the plugins installed at runtime, in
load order. Options of a setting's key are its defaults (origin `code` on the Config page and in `config get`); a
saved setting overrides them at the next start. Read from code only: `theme`, `footerLinks`, `sections`, `siteDir`.

```ts
import { portalPluginEntry } from '@qodalis/server-plugin-portal';

const cli = createQdServer({
    configure: (builder) => builder.addPlugin(portalPluginEntry, { name: 'RateBell API', path: '/qd/portal' }),
});
await cli.serverPlugins.ready(); // before listening
```

The builder API above (`mountPlugin`) keeps working; it does not expose the settings.

