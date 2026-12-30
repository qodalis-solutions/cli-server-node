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
6. **Form rate limit**: the count of the last hour and the save of the submission run inside one lock per `form:<formId>:<ipHash>` (in a SQL store of several processes, any equivalent atomic step), so a burst cannot all pass the count.
7. **CSV export** has the `_consent` column only when the form has a consent label.
