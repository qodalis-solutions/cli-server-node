# Choices of the Node implementation where the spec is silent

For the Python and .NET ports: these are what the Node plugin does, pinned by the tests named in brackets. The spec
(`web-cli/docs/superpowers/specs/2026-12-30-site-builder-design.md`) says nothing, or something that can be read two ways.

## Data and shapes

- **`parentId`** is `null` at the root in the API and `''` in the column; `''` and `null` are both accepted on input. [site-contract]
- **`GET /sites/{id}/pages`** answers every page of the site in tree order (depth first, siblings by position); `?parent=root`
  or `?parent=<id>` limits it to the children of that parent, `?state=` (`draft|published|changed`, else 400) and `?q=` (a text in
  the title or the path, case-insensitive) filter it. [site-pages]
- **`Site.url`** is `baseUrl`, else `pathPrefix`, else `/` for a site without a prefix. [site-sites]
- **`baseUrl`** is the full public address *including* the prefix (`https://example.com/blog`): the engine bundle takes it
  as it is. A trailing slash is 400. [site-sites]
- **`PUT /pages/{id}`** needs `revision` (400 field `revision` when missing), as `PUT /sites/{id}` accepts it optionally.
  [site-pages, site-contract]
- A `PUT /sites/{id}` field sent with its **current value is not a change** and needs no permission; nothing changed means no
  write and no new revision. [site-permissions]
- A page `path` is at most **400 characters** (the width of the key column) and so is a build file path (400 `path_too_long`
  on a page, `invalid_build` on a file). [site-pages]
- **Submission `Data`** omits empty optional text fields; a checkbox is always a boolean; `_consent: true` is added when the
  form has a consent label and it was given. The IP hash is never in the API. [site-forms]
- **Form posts are hashed** with SHA-256 of `qd-site:` + the address (first 32 hex characters); another server can use any
  one-way hash, nothing else reads it.
- **Menu items** whose page link is not in the bundle (not published) are dropped when the bundle is made; the stamp covers the
  result. [site-media]
- Menu and form items are validated when saved: link `type` is `page` or `url` (`invalid_link`), a `page` link needs a page
  of the site (`unknown_page`), 50 items with the children counted (`too_many_items`), one level of children.

## Publishing

- `POST /publish`, `/versions` and `POST /pages/{id}/duplicate`, uploads and redirects answer **201**; bundle, activate, move and
  restore **200**; deletes **204**. [site-contract]
- Errors beyond the spec's: `home_not_published` (409, the home page is not in the published set), `path_conflict` (409, two
  pages would have one path), `unknown_page` (400, a name in `publish` or `unpublish` is not a page of the site), `too_many_pages`,
  `reserved_slug`, `slug_taken`, `home_page`, `invalid_parent`, `too_deep`, `path_too_long`, `has_children`, `published`,
  `in_use`, `active_version`, `render_on_client`, `stale` (field `stamp`), `invalid_build`, `unknown_media`, `invalid_link`,
  `invalid_theme` (with `errors`), `address_taken`, `too_large` (413), `unsupported_type` (415), `too_many_requests` (429),
  `required` (a form field), `conflict` (stale revision, a duplicate redirect, a concurrent publish). [site-contract]
- **Automatic redirects**: a redirect whose target is a path that moved again is retargeted (one hop, never a chain); a manual
  redirect is never overwritten or removed except when its path becomes a live page; **activating** an older version leaves the
  redirects as they are. [site-publish]
- Pruning to `keepVersions` happens in the publish transaction, after the new version is written, so the active one (the
  newest) is never among the pruned. [site-publish]
- An engine failure while rendering on the server is 400 `invalid_build`. [site-publish]
- The export finds the uploads a version used by scanning its files for `/api/qd/site/public/media/<ULID>/<name>`.
- The routing table is read from the store (a SQL query for the active versions) and cached 5 seconds per process; version
  files are read from the store on every request (no file cache). [site-serve]

## Serving

- A trailing slash is a 301 for every site, also for `/<prefix>/`: the home page of a prefixed site is `/<prefix>` (the engine
  links to it without a slash). A site with no prefix and no hosts redirects `/x/` to `/x` too, before passing unknown paths on.
  [site-serve]
- A redirect's `toPath` that starts with `/` is answered as prefix + path; an absolute http(s) URL as it is. [site-serve]
- A request whose `Host` is not allowed is refused by the server's own gate before the site handler, as the spec says.

## Permissions

- The route gate (`routePermissions`) is `site:read` for every method on `/api/v1/qd/site`; the finer permission is checked in the
  service (the table in the README). A role with only `site:forms` therefore also needs `site:read`. [site-permissions]
- Editing a menu that is the site's header or footer also needs `site:design`. [site-permissions]
- `bundle { draft: true }` needs `site:read`; any other bundle needs `site:publish`.

## Core change outside the plugin

- `src/create-qd-server.ts`: `POST /api/v1/qd/site/sites/{id}/versions` reads its own body (26 MB, after authentication), as the
  messaging send does; the server's global JSON parser (1 MB) would refuse a build of up to 20 MB.

## Review rules (every server must have them; pinned by `site-contract.test.ts` tests 9a-9e)

1. **Redirects stay on this server.** A request path is *unsafe* when, raw or after one URL decode (an undecodable path is unsafe), it starts with `//` or `/\`, or contains a backslash
   or a control character (U+0000-U+001F, U+007F). An unsafe path is never redirected and never matches a file or a stored redirect: the site answers its own 404 (a site with no prefix and
   no hosts passes the request on, as for any unknown path). Every `Location` the plugin emits for an internal target (the trailing-slash 301, a stored redirect, the form 303) must be `/` or
   one `/` followed by a character that is not `/`, `\` or a control character; otherwise it is not sent (404 / the form goes to `/`). A stored redirect to an external address is sent only
   when it starts with `http://` or `https://`.
2. **A publish records what it built.** The bundle is made from one read of the pages and returns the revision each page was bundled at; the commit writes exactly those as `publishedRevision`
   and never reads the pages again. A page saved while a publish runs ends `changed` (published at the bundled revision, current revision higher) and the live page is the bundled one.
3. **Build checks of an upload** (`POST /versions`, and also what the server builds; the engine's own output passes them, tested against every valid engine validation vector), all 400 `invalid_build`:
   (a) the content type, with parameters removed and lower-cased, is the one the path implies: a path whose last segment has no `.` (pages, `/`, `/404`) is `text/html`, `.css` is `text/css`,
   `.xml` is `application/xml`, `.txt` is `text/plain`; any other extension is refused; (b) the HTML of a page (`text/html`) contains, case-insensitively, no `<script` tag, no `<meta ... http-equiv`,
   no `<base` tag, no attribute value starting with `javascript:` (`name=javascript:`, quoted or not, spaces allowed), and every `<iframe` has a `src` that starts with
   `https://www.youtube-nocookie.com/` or `https://player.vimeo.com/` (no `src` is refused). Text that merely mentions these words is escaped by the engine and does not match (`&lt;script&gt;`, `javascript:` not in an attribute value).
4. **Redirect `toPath`**: an internal one starts with `/` and has no `//`, no `\`, no whitespace and no control character (so `/\evil.com`, `//evil.com` and `/a//b` are 400 field `toPath`); otherwise an absolute `http(s)` URL.
5. **`POST /sites/{id}/versions` checks `site:publish` before the body is read** (a reader gets 403 for a 28 MB body, never 413 or a parse). Pinned in `site-permissions.test.ts` (it needs a protected server).
6. **Form rate limit**: the count of the last hour and the save of the submission run inside one lock per `form:<formId>:<ipHash>` **in one process**, so a burst on one process cannot all pass the count. There is no distributed lock: with several workers on one SQL store the limit is exact within a process and approximate across processes (at most workers × `submissionsPerHour`). It is an abuse brake, not a guarantee.
7. **CSV export** has the `_consent` column only when the form has a consent label.

## Porter findings (pinned by `site-contract.test.ts` tests 10a-10h)

- **Move audit**: `properties.position` of `site.page.move` is the index the page really got among its new siblings (the home page is a root page and counts), never -1.
- **Path length after a move or a rename**: the paths of the moved or renamed page and of all its descendants are recomputed; any over 400 characters is 400 `path_too_long` (field `parentId` for a move, `slug` for a rename), nothing changes.
- **Restore** goes through the same validation as a save: a revision whose document names a media or form that no longer exists is refused with 400 `invalid_document` and the `errors` list (`unknown_media`, `unknown_form`); the page stays as it is. (A restored `seo.ogImageMediaId` that no longer exists is refused as a save would: 400 `unknown_media`, field `seo.ogImageMediaId`.)
- **Publish, bundle and versions upload of a site that does not exist** are 404 `not_found`.
- **Upload routes** with the same `pageId` twice or the same `path` twice: 400 `invalid_build`, field `routes`.
- **Store**: creating a site, page, menu, form or media record with an id that exists is a StoreConflictError (SQL stores map the unique violation, never leaking the database error); the HTTP layer answers it 409 `conflict`.
- **Form post**: a JSON `null` for a non-checkbox field is the same as absent/empty (`required` applies, an optional field is left out of the data); an array or object is 400 on the field.
- **Date field**: the value must be a real calendar date `YYYY-MM-DD` (4-digit year, month 01-12, day valid for the month and leap years): `2026-02-31` is 400 on the field.

## Dynamic data (phase 3; pinned by `site-dynamic.test.ts`, contract part 9)

**Sources and collections**
- A source is any service named `site.sources:<id>` (`SiteDataSource` of the abstractions), looked up **on every use** (a source can load after the site plugin). Source ids `[a-z][a-z0-9-]{0,31}`; `datasets` and `forms` belong to the site plugin, an external source with one of these ids is ignored. A source object without `collections()` or `rows()` is ignored. Collection ids `[a-z0-9][a-z0-9-]{0,63}`, field names `[A-Za-z][A-Za-z0-9_]{0,63}`; a collection with an invalid id, and a field with an invalid name, are dropped (at most 64 fields kept); a `keyField` that is not a field is dropped. A source whose `collections()` throws offers none (logged as a warning).
- The id of a collection for a site is `<source>/<collection>`. Offered = data sets (only when the `data-explorer` service exists) + external sources + the forms **of that site** that have public fields. Allowed = in the site's `dataCollections`, or a form collection of the site itself.
- `dataCollections` is a list of `<source>/<collection>` (`^[a-z][a-z0-9-]{0,31}/[a-z0-9][a-z0-9-]{0,63}$`), at most 100, duplicates removed, changed with **`site:admin`** (it is in the admin fields of `PUT /sites/{id}`). Names that nothing offers (yet) are kept: 200.
- Rows: fetched with `limit = dataMaxRows` (default 1000, 1..5000) and cached per process under `<source>/<collection>` for `dataCacheSeconds` (default 30, 0 = no cache; the source list is cached the same time). The cache is dropped on `site:data-changed { source, collection? }` (no source: everything) and by this plugin's own writes (dataset create/update/delete, approve/unapprove/delete of an approved submission, form create/update/delete with public fields), which also publish the event for the other copies. **`site:data-changed` is declared `publishable`** so other plugins (content) may publish it: without that the bus refuses an event of another owner.
- **Coercion**: only the declared fields are kept; `text/longtext/markdown/url/image/date` take a string, `number` a finite number, `boolean` a boolean, `list` an array of strings; anything else is `null`. NUL characters are removed from text. A source's own `get(collection, key)` result is coerced the same way. For **data sets only**, SQL values are first converted: bigint → number, Date → ISO string, a numeric string in a number field → number, 0/1 in a boolean field → boolean, `true`/`false` text → boolean, number/boolean in a text field → text, text in a list field → split at commas. (Columns of a data set are mapped by name; rows may be objects or arrays matching `columns`.)
- A source that throws or a collection that is gone = **unavailable** (never an error to the visitor): a list region shows its `unavailable` text; an item page answers 503.

**Built-in sources**
- `datasets` (needs the data explorer, otherwise every dataset route is 409 `no_data_explorer` and no data set is offered): collection id = the data set id (`[a-z0-9][a-z0-9-]{0,63}`), shown as `datasets/<id>`. Rows come from `execute({ source, query, maxRows: limit, origin: 'site' })` with **no caller** (trusted: the explorer's own limits, masking and allowed objects still apply, and it only reads). A failed query = unavailable. Data set validation (400, field named): `id`, `name` 1-100, `source` must be a source of the explorer (code `unknown_source`), `query` 1-20000 (trimmed), 1-64 `fields` with unique valid names and a type of the list, `keyField` null or one of the fields (`label` defaults to the name). Create with an existing id 409 `conflict`; update (`PUT`) keeps what is not sent; delete is allowed even when a site uses it (the collection becomes unavailable). `POST /datasets/test { source, query }` → `{ columns, rows }` (first 20, values made JSON safe: bigint → number, Date → ISO text, objects → JSON text); a refused or failed query is 400 `query_failed`. All dataset routes need `site:admin` (permission is checked before the explorer is).
- `forms`: a form with `publicFields` (names of its fields, at most 30, all must exist: 400 `publicFields`; fields that are removed from the form are dropped from the list) is the collection `forms/<form id in lower case>` (ids are uppercase ULIDs but collection ids are lower case; the server upper-cases it back). Fields = the public fields (types: text/email/tel/select → text, textarea → longtext, url → url, number → number, date → date, checkbox → boolean) + `id` (text, the key; omitted when the form has a field `id`, then there is no key) + `createdAt` (date). Rows = `approved` submissions, newest first. An item row = the approved submission with that id of that form.
- Submission status `approved` is set with the existing `PATCH /submissions/{id}` (`site:forms`); changing to or from `approved` audits `site.submission.approve` / `site.submission.unapprove`. **Approved submissions are never purged** by the retention job (spam, new and read ones are).

**Pages**
- **An item page is addressed under its parent**: its file and route are `<parent path>/[key]` (`/[key]` at the root) and its `path` in API answers is that (`/blog/post` is shown as `/blog/[key]`), while the bundle keeps the page's own path in the tree (`/blog/post`) because the engine derives the parent from it and builds `<parent>/[key]`; its own slug is only the page's name (unique among siblings as for any page) and appears in no address. At most one item page per parent: 409 `item_page_exists` on create, move and kind change (field `kind` or `parentId`). An item page may be a child of an ordinary page or root-level, never the home page's child, and has no children. A static child page of the same parent wins over a key (files are matched first). Automatic redirects are not made for item pages.
- `kind` `page` (default) or `item`, `itemCollection` `<source>/<collection>` (null in JSON when none; ignored and reset for an ordinary page). Rules: the home page cannot be an item page (400 `home_page`), a page with child pages cannot become one (409 `has_children`), an item page has no children (create or move under it: 400 `invalid_parent`); the collection must be one the site may use and have a key field (engine errors in `invalid_document`: `unknown_collection`, `not_an_item_collection`, `required`). Changing `kind` or `itemCollection` validates the stored document again against the new page.
- The document is validated with `refs.collections` (the allowed collections with their public fields), `refs.itemPages` and the page context. A later change to the allow-list does not touch stored documents; the next save, publish or bundle reports `unknown_collection` for a page that names a collection that is no longer allowed.

**Bundle, publish, build checks**
- The bundle always has `collections` (`{}` when none) and every page `kind` and `itemCollection` (null for an ordinary page); the stamp covers them (canonical JSON of the bundle).
- The last path segment of a file or route may be exactly `[key]` (the item page's file `<parent path>/[key]`, content type `text/html`); brackets anywhere else are `invalid_build`. The route of an item page is its `path`, `<parent path>/[key]`; every route needs its file. Automatic redirects are not made for item routes.
- A built file may hold regions (`<!--qs:...-->` comments pass `unsafeHtml`). A region for a collection the site may not use is accepted at upload and filled as unavailable at request time.

**Serving**
- Order for a GET/HEAD under a site: a file of the active version (a file whose path ends in `/[key]` is never sent as it is; a static child page is a file) → stored redirect → item page (`<parent path>/<key>` where the key matches `[A-Za-z0-9._~-]{1,200}` and the version has the file `<parent>/[key]`) → the site's 404. The unsafe-path and `Location` rules of the review apply to all of it.
- "Has regions" = the file's text contains `<!--qs:`, worked out once per etag and kept (cache of at most 2000 entries). A file without regions is served as before (its own ETag, 304, `max-age=cacheSeconds`, `immutable` under `/assets/`).
- A file with regions: each collection named in a `<!--qs:list {json}-->` or `<!--qs:item {json}-->` is fetched before `fillTemplate` (which is synchronous); a collection the site may not use, or whose source is down, is `null` (unavailable). `?p=` is the page number (digits 1-999999999 else 1; the engine limits it to the last page); `url` is the request path and query. Response: 200, `Cache-Control: public, max-age=<min(cacheSeconds, dataCacheSeconds)>`, `ETag` = `"<first 32 hex of the SHA-256 of the filled body>"`, 304 on a matching `If-None-Match`, HEAD without body, the site's CSP and other headers.
- Item file: the row is the source's `get(collection, key)` when it has one, else the row of the cached rows whose key field equals the key; no source `get` and no keyField → no row. **No row = 404** (the site's `/404` file, `public, max-age=cacheSeconds`). **Source down, collection not allowed or gone = 503** with `Retry-After: 30`, `Cache-Control: no-store` and the `/404` design body. The parent's own path is the parent page (or a 404 if there is none); a trailing slash redirects (301) as for any page.
- The old address of a renamed article (the content plugin's `redirect`) is not a row: `get` answers null (404).

**Commands, MCP, settings**
- `site data collections <site>`, `site data sets`; tools `site_data_collections` (`site:read`) and `site_datasets_list` (`site:admin`), both read-only. Settings `dataMaxRows` and `dataCacheSeconds` (read at start, like `cacheSeconds`); builder `dataMaxRows()`, `dataCacheSeconds()`, `useServices(services)` (where `site.sources:*` and `data-explorer` are looked up).
- Migration step 2 of source `qd-site`: `SiteSites.DataCollections` (JSON text), `SitePages.Kind` and `.ItemCollection`, `SiteForms.PublicFields`, table `SiteDatasets`; existing rows read as ordinary pages with no collections. Up only adds; down drops the data set table (the added columns stay, as the other plugins do).

## Dynamic data: review rules (pinned by `site-dynamic.test.ts` 12a-12k)

- **12a Data sets and the right to query.** Creating a data set, updating it and the test endpoint check `explorer.canQuery(<the caller as the data explorer knows them>, source)` after the source is known (unknown: 400 `unknown_source`, field `source`; known but not allowed to this caller: **403 `source_forbidden`**, field `source`, the code of the reports plugin). The caller is the signed-in account (`userId`, `userName`, `hasPermission`, the address); without sign-in (a server without users) it is the system and may do everything. Requests by **visitors keep running as the system** (no caller, `origin: 'site'`): the right was checked when the data set was saved, and an update that does not change the source still re-checks it.
- **12b Serving order is file → static child page (it is a file) → stored redirect → item page → the site's 404.** A redirect wins over a row with the same key (`/blog/old` redirects even when `/blog` has an item page and a row `old`). A renamed article's old slug is **not** redirected by itself: the content source answers no row for an old slug (404) and nothing creates a redirect; a manual redirect from the old address works.
- **12c Single flight.** One fetch per collection at a time; a request that finds the entry missing or expired while a fetch is running waits for that fetch (same promise, same result, same failure). Works with `dataCacheSeconds` 0 too (the waiting requests share the fetch; the next one after it starts a new fetch). Twenty simultaneous requests: one call to the source's `rows`.
- **12d What a site may use is worked out once.** `allowed(site)` (the allow-list intersected with what is offered, plus the site's own form collections) is computed once per request, passed on to every collection and item lookup, and kept `dataCacheSeconds` per site. Its key is the site's allow-list and whether the data explorer is there; it is dropped by every drop of the data cache (which every change of a data set, a form with public fields or an approved submission causes) and by a changed allow-list (part of the key). With `dataCacheSeconds` 0 it is not kept.
- **12e A drop during a fetch is not lost.** Each cache key has a generation, bumped by every drop (all, by source, by collection); a fetch stores its rows only when the generation is the same as when it started, and a drop also removes the fetch from the single-flight map so later requests start a new one.
- **12f Data set ids are 1 to 32 characters** (`[a-z0-9][a-z0-9-]{0,31}`; 400 on field `id`): the column is 32 wide on every database. Collection ids (`datasets/<id>`, `<source>/<collection>`) may be longer in an allow-list.
- **12g Item lookups.** `source.get` results are kept like rows (`dataCacheSeconds`, the same drops, a miss too, at most 2000 entries, the oldest out first; nothing is kept with the cache time 0). A key that is not `[A-Za-z0-9._~-]{1,200}`, or is made only of dots (`.`, `..`), is 404 without reaching a source. The 404 of a missing row has `Cache-Control: public, max-age=min(cacheSeconds, dataCacheSeconds)` like a filled page (and 503 `no-store`). Only ASCII keys work (a percent sign is never in a key).
- **12i A data set query is one statement.** The text is trimmed, one trailing `;` (with whitespace around it) is cut, then any `;` left is 400 on field `query`, also inside a string literal (the rule is textual so the servers agree); an empty query after the cut is 400 too. The same on the test endpoint.
- **12j Failures are logged, not shown.** A source or data set that fails is logged at warn level (`site: the collection <id> is unavailable: <message>`), at most once a minute for each collection (the site's clock); visitors only see the unavailable text/503 and never the message.
- **12k Migration step 2 is safe to run again.** Every column is added only when the table does not have it (a failure part-way on a database that commits DDL at once leaves some added), the data set table only when it is missing; `down` drops the data set table and the four added columns that are there.
- **`site:data-changed` stays publishable** (the content plugin and external apps need to publish it). Anyone holding `events:publish` can drop the caches; with single flight (12c) a flood costs one refetch per collection at a time, not one per request.
- **Item resolution is by the engine's rule, and `allowed` is the same map** used for every region of the request, so one request never sees two different allow-lists.

## Last review rules (pinned by `site-contract-13.test.ts` 13a-13g, `site-dynamic.test.ts` 13h, `site-permissions.test.ts`)

- **13a Too many form parameters.** The public form post reads at most 200 urlencoded parameters and 64 KB; more is **413 `too_large`** in the site's error shape (`{ error, code }`), like a body that is too large. The error handler of the plugin maps every body-parser limit error (`entity.too.large`, `parameters.too.many`) to 413 `too_large`; none may fall to the host's default handler.
- **13b Moves are checked by the store.** `movePages` throws `StoreConflictError('page slug')` when, after the moves, two pages of one site and parent have the same slug, and nothing is moved (the SQL store by its unique index inside the transaction, the memory store by checking the result before applying). The service also checks first, so the API answers 409 `slug_taken` (field `slug`).
- **13c Column widths.** Identifiers (ids, hashes) are 32 wide. Content types, ETags (`"` + 32 hex + `"`, 34 characters) and the language tag (up to 35) are **100 wide** on PostgreSQL, MySQL and SQL Server (the first migration creates them so; nothing was released with the old width). File names are at most 100, paths 400, texts 200/500/700 as validated; data set ids are limited to 32 (12f). A port checks each validation limit against its column.
- **13d A conflict names what failed.** The store throws `StoreConflictError(what)` with `page slug` (a second page with the same slug under a parent), `page` (an id that exists), `version number` (the number is taken: another publish at the same moment), `version file` (a duplicate file path or version id inside one commit). The service answers 409 `slug_taken` for `page slug`; 409 `conflict` with the message "another publish was made at the same moment; try again" for `version number`, and 409 `conflict` with "the version could not be saved: a <what> exists already" / "the page could not be saved: a <what> exists already" for the others. A SQL store tells them apart after the rollback by looking the record up.
- **13e Page lists.** `listPages(siteId)` has no `LIMIT`: the page limit of a site (`LIMITS.maxPagesPerSite`, 2000, answered 409 `too_many_pages` when creating or duplicating) bounds it. The interface comment says so.
- **13f The `site:changed` event.** Audit names are `site.<kind>.<action>` (`site.page.update`: kind `page`, action `update`) or `site.<action>` (`site.publish`: kind `site`, action `publish`); the event is `{ kind, action, siteId }` with `siteId` always a string (empty when the change has none). Every audit name the service writes: `site.site.create|update|delete`, `site.page.create|update|move|delete` (+ restore, duplicate, publish-related names follow the same shape), `site.publish`, `site.version.activate|delete`, `site.menu.create|update|delete`, `site.form.create|update|delete`, `site.submission.update|delete|approve`..., `site.media.upload|update|delete`, `site.redirect.create|delete`, `site.dataset.create|update|delete`. A name that does not start with `site.` or has one part: kind `site`, the whole name as the action.
- **13g Public fields of a form.** `id` and `createdAt` are the submission's own columns: a form field named `id` may exist but **cannot be a public field** (and `createdAt` cannot be one either): 400, field `publicFields`. So a form's collection is always the public fields, then `id` (text, the key) and `createdAt` (date), and item pages work for every form collection. A stored public field with one of these names (from before the rule) is ignored when the collection is built.
- **13h Test gaps closed** (`site-dynamic.test.ts`): data set queries run with `origin: 'site'`, no caller and `maxRows` = `dataMaxRows` (1000 by default); an item page of a form collection answers only an **approved** submission of **its own form**: `new`, `read`, `spam` submissions, another form's submission and an unknown id are 404.
- **13i Upload routes check the permission before the body is read.** The build upload checks `site:publish`, the media upload `site:edit`, in a middleware before the body parser or multipart parser; a caller without it gets 403 even for a body far over the limit (an authorized caller gets 413). In a framework that cannot do this, say so in the port's CHOICES.

## Batch 14 rules (pinned by `site-contract-13.test.ts` 14a-14f)

- **14a Publish state is written only by publish.** An ordinary save of a site never writes the active version, and an ordinary save of a page never writes `status`, the published revision or the published time (create writes them). Publish, unpublish and activate write only theirs (`commitPublish`, `setActiveVersion`). So a save that read the record before a publish and finishes after it cannot bring back an old active version or make a published page a draft. The revision pruning of a page keeps the published revision **as stored**, not the one in the saved record. SQL: the update statement leaves those columns out; memory: the stored values are kept.
- **14b Activate is serialised with publish.** `activateVersion` runs inside the per-site lock `publish:<siteId>` (the one publish uses), re-reading the version inside it; two activations or an activation and a publish never interleave, and the last one to take the lock is the active version.
- **14c The content type of a build file is decided by its path**, never by the upload: stored and served as `<type of the path>; charset=utf-8` (`text/html`, `text/css`, `application/xml`, `text/plain`), with every parameter of the claimed type ignored. The check still refuses a claimed base type that is not the path's (`the content type of <path> must be <type>`), but `text/html; charset=utf-16le` is accepted and stored as `text/html; charset=utf-8`, because content is text read as UTF-8 by the checks and by the server.
- **14d The iframe check reads whole attribute names.** In an `<iframe ...>` tag (up to the first `>`), attributes are read one by one: a name runs to whitespace, `=`, `/` or `>`; a value is `"..."`, `'...'` or a run without whitespace; names are compared case-insensitively and whole, so `data-src` and `xsrc` are not `src`; **the first attribute named `src` counts** (a later one is ignored, as a browser does), and its value (trimmed, lower-cased) must start with one of the two video hosts; a tag without `src` is refused. The scan is one pass over the tag (the quote search stops at the end of the tag), so it stays linear: 2 MB of unclosed quotes or repeated `<iframe` is judged in well under a second (11a and 14d).
- **14e Duplicating an item page is refused**: 409 `item_page_exists` (field `kind`), because the copy lands under the same parent. Duplicating copies one page only, never a subtree.
- **14f Public form posts take JSON and urlencoded bodies**, both at most 64 KB: a declared `Content-Length` over the limit is 413 `too_large` before any parser reads the body (also when the host mounted a body parser before the plugin), and the plugin's own parsers (`json`, `urlencoded`, 200 parameters) apply the same limit when no earlier parser ran. Only the form's declared fields are read (at most 30), anything else in the body is ignored, so the field count of a JSON body is bounded by the 64 KB and by the form. A chunked body with no length is bounded by the host's parser when one ran first; a port that cannot check this says so.

## Build checks are linear (pinned by `site-contract.test.ts` 11a)

`unsafeHtml(html)` (run on every HTML file of a build, uploaded or rendered on the server) must take time in proportion to the size of the page: a 2 MB page of `a-a-a-...`, of `<meta ` or of `<iframe ` repeated must be judged in well under a second (the test asserts 1500 ms). The verdicts, in this order (the first that applies is the answer), are exactly those of the first implementation (regular expressions, case-insensitive):

1. `<script` followed by whitespace, `>`, `/` or the end of the page: `<script>`.
2. a `<meta` + word boundary whose tag (up to the next `>`, or the end of the page when there is none) holds `http-equiv` at a word boundary: `http-equiv`.
3. `<base` followed by whitespace, `>` or `/`: `<base>`.
4. an attribute value that starts with `javascript:`: the text `javascript:` preceded by optional whitespace, an optional `"` or `'`, optional whitespace, `=`, optional whitespace, and a run of `[A-Za-z0-9_:-]` characters that holds at least one `[A-Za-z0-9_]` character: `a javascript: address`.
5. every `<iframe` + word boundary up to the next `>` (none: no more iframes are checked), then the next search starts after that `>`: the value of the **first attribute named `src`** of the tag (whole attribute names, see 14d: `data-src` is not `src`; names compared case-insensitively; a value is `"..."`, `'...'` or a run without whitespace; trimmed; lower-cased; none: empty) must start with `https://www.youtube-nocookie.com/` or `https://player.vimeo.com/`, else `an <iframe> outside the video hosts`.

How to keep it linear (any way is fine; the ports must not search again from every candidate): search the fixed patterns once over the whole page; find the end of a tag with one forward `indexOf('>')` per `>` (cache the last one found while the candidates only move forward); for rule 2 collect the positions of `http-equiv` once and look the first one at or after the end of `<meta` up against the next `>`; for rule 4 find each `javascript:` and look **backwards** from it (whitespace, one optional quote, whitespace, `=`, whitespace, then the name run, stopping at the first word character) — the runs of different occurrences never overlap, so the total is linear. Never use a pattern of the form `\b[\w:-]+\s*=` over the whole page: it starts again inside every name (`a-a-a-...` is quadratic). The same function runs for the server-render path and the upload path (`checkBuild`).
