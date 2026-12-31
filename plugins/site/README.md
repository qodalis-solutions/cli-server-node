# @qodalis/server-plugin-site

A site builder for the Qodalis server: several sites, each a tree of pages made of blocks, with drafts and publishing,
revisions, site versions with rollback, automatic redirects, menus, forms, uploads, a sitemap and a `robots.txt`, a zip
export, and the published sites themselves, served by the server at its root by host name or path. Managed from the
Qodalis Console (a Site page, the module `@qodalis/console-module-site`), the web terminal (`site`), MCP and the admin
API. Pages are rendered by `@qodalis/site-engine` (the same engine builds in the Console and with `site-engine publish`).
The contract shared with the Python and .NET servers is `web-cli/docs/superpowers/specs/2026-12-30-site-builder-design.md`,
pinned by `src/__tests__/site-contract.test.ts`.

```bash
npm install @qodalis/server-plugin-site
```

## Use

```ts
import { createQdServer } from '@qodalis/server-node';
import { QdSiteBuilder } from '@qodalis/server-plugin-site';

const { mountPlugin } = createQdServer();
mountPlugin(
    new QdSiteBuilder()
        .useDatabase(databases, 'main') // the databases plugin's result or its QdDatabases; without it: in memory
        .useServices(builder.pluginServices) // the media are files of Files: `filesystem.files` is found there (the filesystem plugin is required)
        .useJobs(jobsPlugin.scheduler) // the job site-purge-submissions (hourly); without it a timer runs it
        .setAudit((entry) => usersPlugin.auditStore.log({ timestamp: Date.now(), ...entry }))
        .setNotifications(() => builder.notifications) // holders of site:forms are told about new form submissions
        .build(),
);
```

or from the plugin loader, next to the databases and jobs plugins (load order 60):

```ts
builder.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'app.db', name: 'main' });
builder.addPlugin(jobsEntry);
builder.addPlugin(siteEntry, { database: 'main' });
```

| Setting (`site.settings.<key>`) | Default | Meaning |
|---|---|---|
| `database` | empty | A SQL connection (kind `sql`); empty: the default SQL connection; `none`: in memory (lost on a restart). A server without the connections service reads it as the name of a database of the databases plugin |
| `maxUploadMb` | 10 | The largest upload |
| `cacheSeconds` | 60 | `Cache-Control: public, max-age` of the served pages |
| `submissionsPerHour` | 10 | Form posts from one address to one form per hour (exact within one process; with several workers on one SQL store approximate: at most workers × the limit) |
| `keepVersions` | 20 | Versions kept per site, newest first (the live one is never deleted) |

Code options of the same names (`.maxUploadMb(...)`, `.cacheSeconds(...)`, ...) are the defaults of the settings. Two builder
options have no setting: `.render('client')` (this server does not render: the Console builds and uploads, see Publishing)
and `.background(false)` (no purge job or timer in this process).

A server **without sign-in** refuses host names it does not know before any plugin sees the request, so the hosts of
your sites must be in the server's allowed hosts (`allowedHosts` or `QD_ALLOWED_HOSTS`). The admin plugin's
`redirectRoot` should be off when a site is served at `/`.

## What a site is

- **Address.** `pathPrefix` is empty or one to three segments like `/blog` (`[a-z0-9-]`, up to 63 characters each; never
  `api`, `ws` or `qd` first), `hosts` are up to 20 lowercase host names. Two sites conflict (409 `address_taken`) when their
  prefixes are equal and either has no hosts or they share a host. `baseUrl` is empty or the full public address
  (`https://example.com/blog`, no trailing slash); it only feeds absolute links (canonical, sitemap).
- **Pages.** A site has a home page (empty slug, made with the site; it cannot be deleted, moved or be a parent) and
  pages in a tree up to four levels deep, 2000 at most. A slug is `[a-z0-9-]{1,100}`, made from the title when not given
  (`-2`, `-3` on a collision); `api`, `ws`, `qd`, `assets` and `404` are refused at the root. A page's `path` is its
  parent's path + `/` + slug.
- **Saving.** Every save writes a revision (the last 50 and the published one are kept); the body carries the `revision` it
  read and a stale one is 409 `conflict`. The document is normalized and validated by the engine with the references of
  the site (media, forms and pages); errors are 400 `invalid_document` with `errors: [{ path, blockId?, code, message }]`.
- **State.** `draft` (never published), `published`, or `changed` (saved after its last publish).
- **Menus, forms, uploads, redirects.** Menus hold up to 50 items with one level of children; forms 1 to 30 typed fields;
  uploads are PNG, JPEG, GIF, WebP, AVIF or PDF recognised by their first bytes (the declared type and extension are
  ignored; SVG is accepted when it passes the engine's `svgProblem` check, see "Media rules: SVG" in CHOICES), images need an alt text; a file, form or menu in use cannot be deleted (409 `in_use` with
  `usage: { pages: [{ id, title, path }], siteFields: [...] }`).

## Publishing

Publishing always builds the whole site and makes the result the active version. A request names the page ids to
`publish` and to `unpublish` (both may be empty to publish the site again after a menu or theme change); the pages named in
`publish` are taken at their current revision, the others at their published revision.

- **On the server** (default): `POST /sites/{id}/publish` makes the bundle, builds it with the engine and stores the
  version. A bundle the engine cannot build is 400 `invalid_build`.
- **On the client** (`.render('client')`, or the Console's choice): `POST /sites/{id}/bundle` answers `{ bundle, stamp }`
  (the stamp is the SHA-256 of the canonical JSON of the bundle), the client builds with `buildSite`, and
  `POST /sites/{id}/versions { stamp, publish, unpublish, note?, files, routes }` makes the bundle again; a different stamp is
  409 `stale`. The server path and the client path run the same code after the bundle: one transaction writes the pages'
  status and published revision, the version and its files, the site's active version and the redirects, then prunes old versions.
- An uploaded build is checked (400 `invalid_build`): at most 2500 files and 20 MB, paths `^/[A-Za-z0-9._~/-]*$` without
  `//` or `..`, content types `text/html`, `text/css`, `application/xml`, `text/plain`, `status` only 404 and only on `/404`,
  every route's page in the bundle with a file.
- **Redirects.** A page whose path changed between the previous and the new active version gets an automatic redirect
  old -> new (older redirects to it are retargeted); a redirect whose path is a live page again is removed; manual
  redirects (a path or an absolute http(s) URL) are never overwritten.
- **Rollback.** `POST /versions/{id}/activate` switches the live version; it does not change the pages in the editor.
- `POST /sites/{id}/bundle { draft: true }` (permission `site:read`) returns every page at its current revision, without a
  stamp: the Console's preview.
- **Export.** `GET /versions/{id}/export` is a zip of the version (`/` -> `index.html`, `/about` -> `about/index.html`,
  `/404` -> `404.html`, assets, and the uploads the pages use at `api/qd/site/public/media/<id>/<name>`), written by a
  small store-only zip writer (`zip.ts`, with a reader for tests).

## Serving

One handler at the server's root (the plugin's `rootHandler`), for `GET` and `HEAD`, never for `/api/`, `/ws/` or `/qd/`.
Among the sites with a live version whose prefix matches, a site listing the request's host wins over one with no hosts,
then the longest prefix; no site: the request goes on to the host application. Inside the site: a trailing slash is a 301 to
the path without it; a file of the live version is 200 (`ETag`, 304 on `If-None-Match`); else a redirect is a 301 (to the
site's prefix + target, or the external URL); else the version's `/404` file with status 404 (except for a site with no prefix
and no hosts, where the request goes on). Every response has the site's `Content-Security-Policy`
(`default-src 'none'; img-src 'self' data: https:; style-src 'self'; frame-src https://www.youtube-nocookie.com
https://player.vimeo.com; form-action 'self'; base-uri 'none'; frame-ancestors 'self'`), `X-Content-Type-Options: nosniff`
and `Referrer-Policy: strict-origin-when-cross-origin`; `Cache-Control` is `public, max-age=<cacheSeconds>` for pages and
`public, max-age=31536000, immutable` under `/assets/`. The routing table (sites, prefixes, hosts, live version) is kept for
5 seconds and dropped on every write and on the internal event `site:changed`, so other copies of the server follow.

## Public routes (`/api/qd/site/public`, no sign-in)

- `GET /media/{id}/{fileName}`: the linked file, read from Files by id (`ETag`, `Accept-Ranges`, one range; `immutable` only when `?v=` is the first 8 letters and digits of the file's etag, else `max-age=300`; `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`).
- `POST /forms/{formId}` (`application/x-www-form-urlencoded`, at most 64 KB): a filled `website` field is stored as `spam` and
  answered as a success; more than `submissionsPerHour` from one hashed address is 429; values are validated against the form;
  unknown fields are dropped. The answer is `303` to the site's prefix + `_page` (when it is a path of the live version, else the
  site's root) + `#<_block>-sent` or `-error`; with `Accept: application/json` it is `201 { ok: true }` or
  `{ error, code, field? }` with 400 / 429. A stored submission publishes `site:form-submitted` and, when the form has `notify`,
  a notification `site.form.submission` for the holders of `site:forms`.

## Media are files of Files

The site plugin **requires the filesystem plugin** (`requires: { filesystem: '*' }`; a file storage set in code counts). A site's media are
**links** to files of Files, never copies: `{ id, siteId, path, name, mime, size, width?, height?, alt, etag, status }`. The site setting
`mediaFolder` (an absolute path in Files; empty: `<first writable root>/site-media/<slug of the site name>`, made on the first upload) is
where uploads from the site editor go (`GET /sites/{id}` also answers the read-only `mediaFolderResolved`: the folder uploads go to now, `null` when there is none); `POST /sites/{id}/media` with `{ path, alt? }` links an existing file (201, or 200 and the same
id when the file is linked already). `status` is computed when media are listed, read or validated: `missing` (gone, a folder, no longer
an accepted type), `changed` (overwritten outside Files' API: the link was refreshed, shown once) or `ok`. A page or the theme that
uses a missing file fails validation as an unknown media. Moves, renames and overwrites made through Files' API are followed (the
plugin registers a usage provider: where a file is used, `Site <name>: <n> pages`), and Files asks before deleting a linked file.
Unlinking (`DELETE /media/{id}`) never deletes the file; deleting a site removes only its links. Linking needs `site:edit` and
`files:read`; an upload `site:edit`. **Linking a file from Files to a site publishes it at the site's public media address at once** (anyone with the address can read it; decision: kept, the Console says so when linking); a person without `site:read` sees only "Used by a site" for a linked file in Files. The Python and .NET rules are in `CHOICES.md`, "Media on Files rules".

## Security, in plain words

- Pages are **generated by the engine**: text is escaped, links are limited to http(s), mailto, tel, `/` and `#`, videos to
  YouTube (no-cookie) and Vimeo, and the site's CSP forbids every script and inline style, so a page cannot run code even if a
  value slipped through.
- **Uploads** are typed by their first bytes, never by name or declared type; an SVG is accepted only when the engine's `svgProblem` finds nothing (400 `unsafe_svg` otherwise) and is always served sandboxed (`Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'`); they are
  served with `nosniff` and a `sandbox` CSP, under a file name reduced to `[A-Za-z0-9._-]`; the bytes stay in Files (the filesystem
  plugin's storage), are reachable only by the id of a link, and are never executed.
- **Form posts** are anonymous by design, so they are small (64 KB), validated field by field, rate limited per hashed address
  (a salted SHA-256: the address itself is not kept), caught by a honeypot, and never echoed. CSV exports neutralise cells that
  start with `=`, `+`, `-`, `@`, tab or carriage return.
- The admin API is behind the server's sign-in: every route needs `site:read`, and each action its own permission (below).
  Changing a site's address needs `site:admin`: whoever sets it decides what the server serves at that address.
- Public pages are served without sign-in; they only carry what was published, never drafts.

## Permissions

| Permission | Allows |
|---|---|
| `site:read` | read everything except submissions; the Console page. Every admin route needs it |
| `site:edit` | pages (create, save, move, delete, restore), menus, forms' definitions, uploads |
| `site:publish` | publish and unpublish, activate versions, redirects, a bundle for publishing |
| `site:design` | a site's name, texts, logo, theme, and menus in use |
| `site:forms` | submissions (read, mark, delete, export), with `site:read` |
| `site:admin` | create and delete sites, addresses (`pathPrefix`, `hosts`, `baseUrl`, `indexable`), delete versions, export |
| `site:themes` | install, replace, download and remove theme packages, and export a site as one (with `site:design`). Reading themes needs only `site:read` |

`PUT /sites/{id}` checks the permission per changed field (a field sent with its current value is not a change).

## Admin API (`/api/v1/qd/site`)

Every list takes `page` (>= 1) and `size` (1..100, default 20; anything else is 400) and answers `{ items, total }`; errors are
`{ error, code, field? }`. Creates answer 201 (so do publish and `/versions`), deletes 204.

```
GET    /info   /catalog   /stats
GET|POST /sites                      GET|PUT|DELETE /sites/{id}
GET|POST /sites/{id}/pages           GET|PUT|DELETE /pages/{id}          POST /pages/{id}/move|duplicate
GET    /pages/{id}/revisions[/{rev}] POST /pages/{id}/revisions/{rev}/restore
POST   /sites/{id}/bundle|publish|versions   GET /sites/{id}/versions   GET|DELETE /versions/{id}
POST   /versions/{id}/activate       GET /versions/{id}/export
GET|POST /sites/{id}/menus           GET|PUT|DELETE /menus/{id}
GET|POST /sites/{id}/parts           GET|PUT|DELETE /parts/{id}          POST /parts/{id}/duplicate   GET /parts/{id}/usage
GET|POST /sites/{id}/forms           GET|PUT|DELETE /forms/{id}
GET    /forms/{id}/submissions[/export]    PATCH|DELETE /submissions/{id}
GET|POST /sites/{id}/media (JSON { path, alt?, width?, height? } links a file of Files; multipart: file, alt, width?, height? uploads into the site's mediaFolder and links)     GET|PUT|DELETE /media/{id}     GET /media/{id}/usage
GET|POST /sites/{id}/redirects       DELETE /redirects/{id}
GET    /sites/{id}/data/collections  POST /sites/{id}/data/rows       (dynamic data)
GET    /themes/store[?q]  POST /themes/store/install  /themes/{id}/update  /themes/{id}/trust {trusted, version, integrity}   (themes of the Plugin store, see CHOICES; the store's review of scripts counts only over an https store, even `localhost` is not trusted over http)
GET    /themes[?q]  /themes/{id}  /themes/{id}/files/{path}  /themes/{id}/download     POST /themes/check|upload     DELETE /themes/{id}
POST   /sites/{id}/theme  /sites/{id}/theme/export  /sites/{id}/preview     GET /catalog?site={id}     (themes, see below)
GET|POST /datasets   POST /datasets/test   GET|PUT|DELETE /datasets/{id}   (site:admin, need the data explorer)
```

Events: `site:changed` and `site:data-changed` (internal; `{ source, collection? }`, other plugins may publish it), `site:published` (`{ siteId, versionId, number }`), `site:form-submitted` (`{ siteId, formId,
submissionId }`), the last two usable as flow triggers. Audit events: `site.site.*`, `site.page.*`, `site.publish`,
`site.version.*`, `site.menu.*`, `site.part.*`, `site.form.*`, `site.submission.delete`, `site.media.*`, `site.redirect.*`.

## Terminal commands

Everything the Console does to a site, the `site` command does too, with the same permissions, validation and errors as the routes (a command calls the
service with the calling user, never the store). `site` alone lists the groups, `help site <group>` the commands (each has its parameters and one example).

Conventions: every list is paged (`--page`/`--size` of 1 to 100, or `--skip`/`--take`, default 20) and prints the total; `--json` prints the route's JSON.
A site is named by its id, its name or its address (path prefix, host or base URL), a page as `<site>:<path>` (or its id), a part, menu or form as
`<site>:<name>` (or its id), a file as `<site>:<path in Files>`, a version as `<site>:<number>`; a name that fits several is an error that lists the
candidates. Simple values are `key=value` words (`site sites set shop name="Shop" language=de`; an unknown key says the allowed ones). Structured values
(a page document, menu items, form fields, a theme) come as `--json '<text>'` or `--file <path in Files>` (read with the caller's `files:read`), and
`show --json` prints what `set --json` accepts, so a round trip changes nothing. A command that deletes or replaces live content asks for `--yes`;
without it, it prints what it would do and ends with 1. `--revision <n>` makes a change fail when the item changed meanwhile (without it the last writer
wins). On a server that does not render, the publishing commands end with 1 and say to publish from the Console or with `site-engine publish`.

| Command | What it does | Permission |
|---|---|---|
| `site info`, `site stats` | the engine and render mode; the counts | `site:read` |
| `site sites list [--q]` / `show <site>` | sites; one site (its `--json` is what `set` takes) | `site:read` |
| `site sites create <name> [key=value] [--json/--file]` | creates a site with its home page | `site:admin` |
| `site sites set <site> key=value... [--json/--file] [--revision]` | name, title, description, language, `path=`, `hosts=`, `base-url=`, `indexable=`, `logo=`, `favicon=`, `header=`, `footer=`, `header-menu=`, `footer-menu=`, `footer-text=`, `media-folder=`, `data-collections=`; moving a live site needs `--yes` and says whether it was rebuilt | `site:design`, `site:admin` (by field) |
| `site sites rm <site> --yes`, `site sites check-address path= hosts= [site=]` | deletes a site; checks an address | `site:admin`; `site:read` |
| `site pages list <site> [--state] [--q]` / `show <page>` | pages in tree order; one page | `site:read` |
| `site pages create <site> <title> [key=value] [--json/--file]`, `set`, `mv <page> parent= position=`, `cp`, `rm --yes` | creates, changes (title, slug, layout, kind, collection, in-sitemap, header, footer, seo-*), moves, duplicates, deletes pages | `site:edit` |
| `site pages publish <page>... [--note]`, `unpublish <page>... --yes` | publishes or takes pages off (a new version) | `site:publish` |
| `site pages revisions <page> [<n>]`, `restore <page> <n>`, `doc get <page>`, `doc set <page> --json/--file` | revisions; the document of a page | `site:read`; `site:edit` |
| `site parts list <site> [--kind] [--q]`, `show`, `usage` | parts and where they are used | `site:read` |
| `site parts create <site> <kind> <name> [--json/--file]`, `set`, `cp`, `rm --yes`, `doc get`, `doc set` | headers and footers need `site:design` | `site:edit` |
| `site menus list <site>`, `show <menu>` | menus | `site:read` |
| `site menus create <site> <name> [--json/--file]`, `set`, `rm --yes`, `items get`, `items set --json/--file` | a menu of the site's design needs `site:design` | `site:edit` |
| `site media list <site> [--q]`, `show`, `usage` | files of Files linked to the site | `site:read` |
| `site media link <site> <path in Files> alt=`, `set <file> alt=`, `rm <file>... --yes` | a terminal cannot upload: put the file in Files, then link it | `site:edit` (+ `files:read` to link) |
| `site forms list <site>`, `show <form>` | forms | `site:read` |
| `site forms create <site> <name> --json/--file`, `set <form> key=value`, `rm --yes` | `submit-label=`, `success-message=`, `error-message=`, `consent-label=`, `notify=`, `retention-days=`, `public-fields=`, fields by `--json` | `site:edit` |
| `site forms submissions <form> [--status]`, `submission show <form> <id>`, `submission mark <status> <id>...`, `submission rm <id>... --yes`, `export <form>` | submissions and their CSV | `site:forms` |
| `site data collections <site>`, `site data rows <site> <collection> [--limit]` | what a site may show; sample rows | `site:read` |
| `site data sets list`, `show <id>`, `create <id> name= source= query= key= --json fields`, `set`, `rm --yes`, `test source= query=` | data sets (need the data explorer) | `site:admin` |
| `site theme show <site>`, `presets` | the theme as JSON; the ready-made themes | `site:read` |
| `site theme set <site> --json/--file`, `apply-preset <site> <preset>` | replaces the theme | `site:design` |
| `site publish <site> [--pages] [--unpublish --yes] [--all] [--note]` | a new version (the pages named, every draft with `--all`) | `site:publish` |
| `site versions list <site>`, `show <version>` | versions, newest first | `site:read` |
| `site versions activate <version> --yes`, `site redirects add <site> <from> <to>`, `site redirects rm <id> --yes` | rollback; redirects | `site:publish` |
| `site redirects list <site>` | redirects | `site:read` |
| `site versions rm <version> --yes`, `site versions export <version>`, `site export <site>` | deletes a version; prints the address of the zip | `site:admin` |
| `site maintenance <site> [on\|off] [--message text] [--retry-after seconds]` | shows the maintenance state of a site, or turns it on (every address answers 503 with the message and Retry-After; public form posts and button presses are refused too) or off | `site:read` to look, `site:admin` to turn |
| `site actions list\|recipes\|add\|set\|enable\|disable\|remove\|stats\|test\|usage <site> …`, `site automations list\|set\|remove\|test <site> …` | buttons that start a flow (`usage`: the buttons that use an action) and everything a site does by itself (`automations list [kind=action\|form\|event\|schedule] [form=<id>] [action=<id>]`, `set <id> param-<field>=…`, `remove <id> --yes`, `test <form> <flow> [<field>=<value>…]`) | `site:read` to look, `site:edit` to change or test |
| `site themes list [--q]`, `show <theme>` | installed themes; one theme (what it brings, who uses it) | `site:read` |
| `site themes install <file in Files> [--replace] [--downgrade]`, `download <theme>`, `rm <theme> --yes` | installs a zip (needs `files:read`); prints the address of the zip; removes | `site:themes` |
| `site themes store [q]`, `install <name>[@version] --store`, `update <theme>` | Plugin store themes: list, install, update | `site:themes` |
| `site themes trust <theme> on\|off` | scripts of a theme without the sandbox | `site:admin` |
| `site themes apply <site> <theme> [--scheme] [--keep-tokens] [--keep-chrome]` | puts a theme on a site (nothing is published) | `site:design` |
| `site themes add <site> <theme> [--pages a,b] [--sections a,b]`, `apply ... --pages --sections` | adds ready pages and sections of a theme (drafts) | `site:edit` |
| `site themes preview <site> <page> [<theme>] [--scheme]` | the page rendered with a theme, nothing changed | `site:read` |
| `site themes export <site> <id> --name [--version --author --description --pages --sections --replace]` | saves a site as a theme | `site:design` + `site:themes` |
| `site flows list <site>` | the flows scoped to the site (only with the flows plugin) | `site:read` (+ `flows:read`) |

## MCP tools

Read-only (`site:read` unless noted): `site_sites_list`, `site_pages_list`, `site_page_get`, `site_parts_list`, `site_part_get`, `site_blocks_catalog`, `site_block_packs_list`,
`site_actions_list`, `site_automations_list`, `site_scripts_list`, `site_script_presets_list` (the script presets with their values, as `GET /script-presets`), `site_themes_list`, `site_data_collections`,
`site_datasets_list`; `site_form_submissions_list` (`site:forms`) and `site_themes_store_list` (`site:themes`).
Writing (not on a read-only server): `site_theme_apply`, `site_page_create`, `site_page_update`, `site_publish` (an error where the server does not render), `site_script_set`
(`site:scripts`) and `site_maintenance_set` (`site:admin`).

## Themes

A theme is a **package** (a zip, one version per server) that gives a site a look: colours and fonts, a header and footer, pages and shared sections to start
from, own blocks, styles and scripts. The built-in look is the theme `base` (no files, cannot be removed; stored as `themeId` null, shown as `"base"`). The
format and the checks belong to `@qodalis/site-engine` (`readThemePackage`); the plugin stores, serves and applies packages. Spec:
`web-cli/docs/superpowers/specs/2026-12-30-site-themes-design.md`. Every rule the plugin chose is in `CHOICES.md`, "Themes rules".

| Route | What it does | Permission |
|---|---|---|
| `GET /themes?q&page&size` | `{ items, total }`: `id, name, version, author, description, source, builtin, hasScripts, scriptsActive, cover, usedBy, size, installedAt` | `site:read` |
| `GET /themes` items also carry `schemes: [{ id, name, primary, background }]` and `cover`; `GET /themes/{id}` also `pagesList: [{ id, title, slug }]` and `sectionsList: [{ id, title, description? }]` |  |
| `GET /themes/{id}` | the item plus `license, homepage, demo, engine, integrity, contents { pages, sections, parts, blocks, schemes }, screenshots, manifest, files, sites` | `site:read` |
| `GET /themes/{id}/files/{path}` | a file of the package that a browser may be sent: `screenshots/`, `assets/`, `fonts/`, `css/`, `js/`; any other path is 404 | `site:read` |
| `GET /themes/{id}/download` | the zip as installed (the same bytes) | `site:themes` |
| `POST /themes/check` (multipart `file`) | `{ ok, manifest, errors[], warnings[], replaces? }`; installs nothing; a bad package is an answer, not an error | `site:themes` |
| `POST /themes/upload?replace=1&downgrade=1` (multipart `file`) | installs: 201 new, 200 replaced. 400 `invalid_package` (with `errors`), 409 `theme_exists`, `theme_newer`, `theme_builtin` | `site:themes` |
| `DELETE /themes/{id}` | 204; 409 `theme_builtin` (bundled), `theme_in_use` (with the sites) | `site:themes` |
| `POST /sites/{id}/theme` `{ themeId, scheme?, tokens: theme\|keep, chrome: theme\|keep, revision? }` or `{ restore, revision? }` | applies a theme (never publishes): `{ site, changes { theme, tokens, chrome }, addedParts, warnings, unpublished: true, undo }`; send `undo` back as `restore` to undo | `site:design` |
| `POST /sites/{id}/preview` `{ pageId, themeId?, scheme? }` | `{ html, csp, sandbox, scripts: run\|off\|none, notes[] }` for an opaque-origin iframe: fonts, pictures and styles inline, the theme's script at `<origin>/api/qd/site/public/theme-scripts/{theme}/{sha256}/{file}` (public, immutable, `nosniff`, sandbox CSP; the `csp` names it; only where `themeScripts` lets the theme run); at most 8 MB (413 `preview_too_large`) | `site:read` |
| `POST /sites/{id}/theme/export` `{ id, name, version, author, description?, licence?, pages[], sections[], replace? }` | the site as a package (its own fonts and shared blocks travel with it), installed with source `export`; the answer is the theme item plus `warnings` | `site:design` + `site:themes` |
| `PUT /submissions/{id}/values` `{ values }` | sets fields a form declares `setByFlow` | `site:forms` |
| `GET /sites/{id}/theme/suggest` | `{ suggested: { headerMenuId, footerMenuId } }`: the menus a theme's header and footer menu blocks would show (apply and the site preview answer carry the same as `suggested`); apply takes `headerMenuId` / `footerMenuId` (menus of the site, else 400 `unknown_menu`); the command has `--header-menu` and `--footer-menu` | `site:read` |
| `POST /themes/{id}/preview` `{ page, scheme?, mode? }` | a ready page of an installed theme with no site, in the shape of the site preview (`html, csp, sandbox, scripts: 'none', notes`); pictures of the package are inline; `mode` is `light`, `dark` or `auto` and is forced in the document; the site preview takes `mode` too | `site:read` |
| `POST /sites/{id}/theme/add` `{ themeId?, pages?: [theme page id], sections?: [theme section id] }` | adds ready pages (top-level drafts, free address) and sections (shared parts `<Theme>: <Section>`) of an installed theme to a site; 201 `{ pages, parts, warnings }`; 400 `unknown_theme_page`, `unknown_theme_section`, `required` | `site:edit` |
| `POST /sites` with `{ themeId, scheme?, pages: [theme page ids] }` | a new site from a theme (home page, chosen pages as drafts, chrome parts, pictures in `theme/<id>/`); the answer has `warnings` | `site:admin` |
| `GET /catalog?site={id}` | the block catalogue of the site's theme (the theme's own blocks and variants) | `site:read` |

Limits: 20 MB packed, 40 MB unpacked, 400 files, 5 MB a file, a path of at most 160 characters, at most 8 stylesheets and 8 scripts. Bundled themes: the ten
(harbor, lumen, quill, atlas, ember, folio, market, summit, verde, manual) are packed from `site-engine` at build (`scripts/pack-themes.js`, into
`bundled-themes/`, git-ignored) and installed at start when missing or older (`source: bundled`; `setBundledThemesDir(dir|false)`). The setting
`themeScripts` (`allow` default, `official`, `deny`) decides whether theme scripts run: when not, pages are built without them.

Serving: a built page references `/assets/theme.<hash>.<ext>` and `/assets/pack.<id>.<hash>.<ext>` (stylesheets, scripts, fonts, pictures of a theme and its
own blocks). They are served with `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'`, `X-Content-Type-Options: nosniff` and
`Cache-Control: public, max-age=31536000, immutable`. Publishing a site on a theme runs `checkBuiltScripts` on every page: a finding is 400 `invalid_build`.
Events: `site:theme-applied` (`{ siteId, siteName, themeId, themeVersion, scheme, change: apply|restore|create|tokens }`), `site:theme-installed`,
`site:theme-removed`. Audit: `site.theme.install|update|remove|apply|export`. Flow step `site.theme.apply`.

## Data

Tables (step 2 of the migration adds `SiteDatasets`, step 4 `SiteParts`) `QdSiteSites`, `QdSitePages`, `QdSiteRevisions`, `QdSiteMenus`, `QdSiteForms`, `QdSiteSubmissions`, `QdSiteMedia`,
`QdSiteVersions`, `QdSiteVersionFiles`, `QdSiteRedirects` (the `tablePrefix` option applies), migration source `qd-site`,
created when the plugin starts; SQLite, PostgreSQL, MySQL and SQL Server through the databases plugin. Ids are uppercase
ULIDs, times UTC ISO text. A page's `ParentId` is `''` at the root in the table and `null` in the API. Slug and path columns
are case-sensitive.

## Parts (headers, footers, shared sections, library)

A site's **parts** are documents made of the same blocks as pages: `header` and `footer` (the site's `header`/`footer` fields choose the default; a page's `header`/`footer` is `default`, `none` or a part id), `shared` (a block `shared` shows it in pages; edit it once, every page changes at the next publish), and the library items `snippet` (a saved block) and `template` (a saved page). A part that is in use (site header/footer, a page's choice or `shared` block in a draft or published revision, a block in another part) cannot be deleted (409 `in_use` with the usage). Names are unique per site and kind. Up to 100 parts a site. Part writes take the per-site lock, like page writes. The rules are in `CHOICES.md` ("Phase 4 rules").

Fonts: a theme may use up to four `font/woff2` uploads (`fonts.custom`); pages are served with `font-src 'self'` in their Content-Security-Policy (always: `default-src 'none'; img-src 'self' data: https:; font-src 'self'; style-src 'self'; frame-src https://www.youtube-nocookie.com https://player.vimeo.com; form-action 'self'; base-uri 'none'; frame-ancestors 'self'`; a site exported to another host needs the same policy there). A publish answers `warnings` (what the engine skipped or replaced) and the version keeps them.

## Dynamic data

A page can show rows of **collections**: articles of the content plugin, data sets (a query of the data explorer, made in
`POST /datasets`), the approved submissions of the site's own forms, or anything another plugin shares as a service named
`site.sources:<id>` (`SiteDataSource` in `@qodalis/server-abstractions`). The site names the collections it may use in
`dataCollections` (`site:admin`), blocks `data-list`, `data-text` and `data-image` show them, and an **item page**
(`kind: "item"`, one collection with a key field) serves `<parent path>/<key>` under its parent page, for example `/blog/<slug>`. The build writes
regions into the files; the server fills them on every request, with the rows cached for `dataCacheSeconds` per process
and dropped on `site:data-changed`. A source that is down shows "unavailable" in a list and 503 (`Retry-After: 30`) on an
item page. Settings `dataMaxRows` (1000) and `dataCacheSeconds` (30). Every rule is in `CHOICES.md`, "Dynamic data".

```ts
builder.useServices(services); // the plugin entry does this; sources are looked up on every use
services.set('site.sources:inventory', { id: 'inventory', label: 'Inventory', collections: () => [...], rows: async (collection, { limit }) => [...] });
```

## Testing against real databases

The site tests run on memory and SQLite. With these variables set they also run, unchanged, on a real PostgreSQL, MySQL or SQL Server (each test gets its own table prefix and drops its tables; without the variables nothing changes):

```bash
docker run -d --name qd-site-verify-pg    -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=site -p 127.0.0.1:55432:5432 postgres:17
docker run -d --name qd-site-verify-mysql -e MYSQL_ROOT_PASSWORD=pw -e MYSQL_DATABASE=site -p 127.0.0.1:53306:3306 mysql:8.4
docker run -d --name qd-site-verify-mssql -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD='Verify_Pass1' -p 127.0.0.1:51433:1433 mcr.microsoft.com/mssql/server:2022-latest
# SQL Server: create the database once (`docker exec qd-site-verify-mssql /opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P Verify_Pass1 -C -Q "CREATE DATABASE site"`)

export QD_TEST_POSTGRES='postgres://postgres:pw@127.0.0.1:55432/site'
export QD_TEST_MYSQL='mysql://root:pw@127.0.0.1:53306/site'
export QD_TEST_MSSQL='Server=127.0.0.1,51433;Database=site;User Id=sa;Password=Verify_Pass1;TrustServerCertificate=true;Encrypt=false'
npx vitest run --no-file-parallelism src/__tests__/site-*.test.ts     # the contract suites on every store whose variable is set
QD_TEST_REPORT=/tmp/step3.txt npx vitest run src/__tests__/site-real-databases.test.ts   # migrations, widths, case, key lengths, limits (the SQL Server step 3 before/after list goes to the file)
docker rm -f qd-site-verify-pg qd-site-verify-mysql qd-site-verify-mssql
```

`site-real-databases.test.ts` also upgrades a database of the released schema (steps 1 to 6, rows in it) to step 7 on every engine, and `flows-migration-real.test.ts` does the same for flows step 13. The flows store suite (`flows-store.test.ts`) runs on the same variables.

Run the files one after the other (`--no-file-parallelism`) against SQL Server in a container that is emulated (an arm64 host runs the amd64 image): many files at once overload it and fail with timeouts or `socket hang up`, not with a wrong result.

## Site scripts

A site holds the owner's own scripts (analytics presets such as Google Analytics 4, an external `https` script, or code up to 64 KB) and the texts of the consent banner. They are saved in `PUT /sites/{id}` (`scripts`, `consent`) and need the permission `site:scripts`; `GET /sites/{id}/scripts` reads them and `GET /script-presets` lists the engine's presets. Each script is built to a file `/assets/site.<hash>.js` and linked from the pages; nothing is inline. The Content-Security-Policy of a page is decided when it is served: a page with owner scripts lists their exact addresses and the outside hosts of the version (`scriptHosts`) and is never sandboxed; an untrusted theme's script (a theme that is neither bundled nor from the Plugin store) does not run on such a page (`themeScripts.reason: "site_scripts"` in `GET /sites/{id}`). Commands: `site scripts list|presets|add|set|enable|disable|remove`; MCP: `site_scripts_list`, `site_script_set`. See `CHOICES.md`, "Site scripts rules", for the rules a port must copy.

## Buttons that start a flow

A button can start a flow ("Request a callback", "Notify me"): the site owns **actions** (`site.actions`, at most 50) that name a flow; a button's link is `{ type: 'action', actionId }`, and the engine writes it as a small form that posts to `/api/qd/site/public/sites/{siteId}/actions/{actionId}`. A visitor never names a flow. The press is checked (origin, honeypot, time, fields, limits per visitor and per site), counted, and published as the event `site:action-pressed`; the flow starts from it like from any event and never answers the visitor. Nobody has to know what that means: `GET /action-recipes` and `POST /sites/{id}/actions/from-recipe` make the action and its flow in one step (recipes `email-me`, `notify-me`, `create-task`, `call-url`, `run-flow`), `GET /sites/{id}/automations` lists everything the site does as sentences, and `site actions …` does the same from a terminal. Needs the flows plugin. See `CHOICES.md`, "Site actions rules".

> **MIGRATION STEP 7 IS FROZEN AT THE FIRST RELEASE.** It was edited in place while unreleased (themes, texts, scripts, actions and their tables); after release any change to the tables is a new step. See `CHOICES.md`.

## Blocks from other plugins

Any server plugin can add blocks to the builder, and those blocks may run JavaScript for visitors. The site plugin shares the service `site.blocks` and nothing else (`services.get('site.blocks')`; a plugin that finds none goes on without blocks). A plugin the server loaded gets it bound to its own identity: `register(pack)` takes the owner from the server, never from the pack or an argument, and the plugin must declare `site-blocks` (and `visitor-scripts` for a pack with scripts) in its entry:

```ts
const result = context.services.get<{ register(pack: BlockPack): { ok: boolean; errors: unknown[] }; unregister(id: string): boolean }>('site.blocks')?.register({
    id: 'weather', name: 'Weather',
    blocks: [{ type: 'weather:forecast', name: 'Weather forecast', category: 'content', template: 'blocks/forecast.html', fields: [{ name: 'city', label: 'City', type: 'string' }] }],
    css: ['css/weather.css'], js: ['js/weather.js'],
    files: [{ path: 'blocks/forecast.html', content: '<div class="weather-forecast" data-city="{{city}}"></div>' } /* , css and js files */],
    publicRoutes: ['/api/qd/weather/public/'], // the only routes of its own the script may call
});
```

The pack is checked with the engine (`checkBlockPack`); a bad pack is refused (`ok: false`, the errors and one line in the log) and never throws. Packs live in memory and die with their plugin (`unregister`, or the server stopping). The Console reads them with `GET /block-packs` (paged), `GET /block-packs/{id}` and `GET /block-packs/{id}/files/{path}`; `GET /catalog?site=` has their blocks, each with `pack: { id, name }`. A pack's script runs while its plugin is registered, whatever the `themeScripts` setting says; the page policy rules for every mix of scripts (pack, uploaded theme, trusted theme, the owner's) are the table in CHOICES.md. The weather plugin is the example (`weather:forecast`, with the public route `GET /api/qd/weather/public/forecast`). `site blocks list` and the MCP tool `site_block_packs_list` show what is registered.

## Console

The Site page (`@qodalis/console-module-site`) is copied into the package at build time (`npm run copy-console`, looking in
the sibling `qodalis-console/modules/site/dist` first and then in the npm package) and served at `/qd/modules/site`; without
it the plugin works the same, only without the page.

## Notes for the Python and .NET ports

See `src/__tests__/site-contract.test.ts` for what must be identical, and the notes in the final report of the Node
implementation: choices where the spec was silent are listed in `CHOICES.md` next to this file.

### Warnings of apply, add, create from a theme and export

Every warning is `{ code, message, params }` (English message, `params` the values it names, for a client that translates). Codes: `media_skipped` (count, files), `form_created` (form), `form_reused` (form), `part_missing` (kind[, name]), `menu_missing` (kind, count: the site has no menu at all), `palette_kept` (colours), `blocks_unavailable` (count, from, to), `menu_left_out` (count), `shared_inlined` (count), `shared_left_out` (count), `picture_left_out` (count), `font_not_exported` (font), `font_included` (font). Menu binding rule: the header menu block shows the menu asked for, else the one the site's current header uses, else the site's header menu setting, else its first menu; the footer one the menu asked for, else the current footer's, else the site's footer menu setting, else the header's.

## Behind a reverse proxy

The public limits (button presses, the weather forecast route) count the visitor's address as Express reports it (`req.ip`). Behind a proxy that address is the proxy's unless the host application sets `trust proxy` (`app.set('trust proxy', ...)`, or the option of `createQdServer`): configure it, or every visitor shares one bucket and a few visitors use it up. An IPv6 address counts by its /56.
