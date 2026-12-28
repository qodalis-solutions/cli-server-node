# @qodalis/cli-server-plugin-content

Content for the Qodalis CLI server: articles and news links, categories, tags and custom taxonomies, feed importers
(RSS 2.0 and Atom 1.0), comments with moderation, and a public read API (JSON, RSS and Atom feeds, sitemap). Managed
from the Qodalis Console (a Content page), the web terminal (`content`), MCP and the admin API. The contract shared with
the Python and .NET servers is `web-cli/docs/superpowers/specs/2026-12-14-content-plugin-design.md`.

```bash
npm install @qodalis/cli-server-plugin-content
```

## Use

```ts
import { createCliServer } from '@qodalis/cli-server-node';
import { CliContentBuilder } from '@qodalis/cli-server-plugin-content';

const { mountPlugin } = createCliServer();
mountPlugin(
    new CliContentBuilder()
        .useDatabase(databases, 'main') // the databases plugin's result or its CliDatabases; without it: in memory
        .publicBaseUrl('https://example.com/blog')
        .addSource({ id: 'ecb', name: 'ECB', feedUrl: 'https://example.org/feed.xml', requireApproval: true, terms: { currencies: ['EUR'] } })
        .useJobs(jobsPlugin.scheduler) // scheduled publishing and the importers run as jobs
        .setAudit((entry) => usersPlugin.auditStore.log({ timestamp: Date.now(), ...entry }))
        .setNotifications(() => builder.notifications) // moderators are told about comments awaiting moderation
        .build(),
);
```

or from the plugin loader, next to the databases and jobs plugins (it picks the database, the scheduler, the
notifications and the audit log from the server):

```ts
builder.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'app.db', name: 'main' });
builder.addPlugin(jobsEntry);
builder.addPlugin(contentEntry, { database: 'main', publicBaseUrl: 'https://example.com/blog', sources: [{ id: 'ecb', feedUrl: '...' }] });
```

| Setting (`content.settings.<key>`) | Default | Meaning |
|---|---|---|
| `database` | empty | A SQL connection (see the connections of the server, kind `sql`); empty: the default SQL connection, also on a fresh install; `none`: in memory (lost on a restart). A server without the connections service reads it as the name of a database of the databases plugin, empty: in memory |
| `publicBaseUrl` | empty | `https://example.com/blog`: an article's link in the feeds and the sitemap is this + `/` + slug (without it: the request's origin) |
| `feedTitle`, `feedDescription` | `Articles`, empty | The feeds' title and description |
| `cacheSeconds` | 60 | `Cache-Control: public, max-age` of the public API |

Sources added in code are saved at startup (the fields the code sets win over the stored ones; the last fetch and its
error are kept); sources made in the Console live only in the database.

## Data

Tables `QcliContentArticles`, `QcliContentSlugs` (old slugs), `QcliContentCategories`, `QcliContentArticleCategories`,
`QcliContentTags`, `QcliContentTerms`, `QcliContentRevisions`, `QcliContentSources`, `QcliContentComments`,
`QcliContentReports` and `QcliContentSettings`, created by the migration source `qcli-content` (a `code` source of the
databases plugin, applied when the plugin starts and listed with that database's migrations). `MetaDescription` holds 1000 characters, a source's `FeedUrl` 2000, `AuthorEmail` 320, `CreatedBy`/`UpdatedBy` 200 (a longer name is cut). Slugs, links, tags and taxonomy terms compare case-sensitively in every dialect (`utf8mb4_bin` on MySQL, `Latin1_General_100_CS_AS` on SQL Server); tags and terms that differ only in case are one value (the first spelling stays). Updates are guarded by the article's revision in the database, so two writers never both win. `QcliContentReports` also has `ReporterKey` and `Ip` (the hashed address). The `tablePrefix`, `schema`
and per-table names of the database follow the usual plugin table rule. Dates are ISO 8601 UTC text (`varchar(30)` /
`TEXT`), which sorts and compares like dates in every dialect. PostgreSQL, MySQL, SQL Server and SQLite are supported.

- **Slugs** are lowercase `[a-z0-9-]` (1 to 200), made from the title when not given (`ț` gives `t`, `ä` gives `a`) and
  suffixed `-2`, `-3` on a collision. Changing a slug keeps the old one: the public API answers `301` to the current
  one, the admin API returns the article with `redirectedFrom`.
- **Statuses**: `draft`, `scheduled` (needs `publishAt`; the job `content-publish-scheduled` runs every minute, without the
  jobs plugin a timer does), `published` (`PublishedAt` is set to now when empty), `hidden` (a tombstone for the
  importers, never public), `archived`. Only `published` articles with `PublishedAt <= now` are public.
- **Revisions**: every create and update stores a snapshot and bumps `revision` (50 kept); `PUT` with a stale `revision`
  is `409`; restoring a revision is itself a new revision, brings back the content, categories, tags and terms, and keeps the article's current status and schedule. Every id is an uppercase ULID.
- Deleting an article removes its rows (and its comments); an importer may then import it again. Prefer `hidden`.

## Importer

A source is the job `content-import:<id>` (paused while the source is disabled, resumed when it is enabled, removed with the source) (interval `intervalMinutes`, default 60) on the jobs plugin, and
`POST /sources/{id}/fetch` runs it at once (inline, also without the jobs plugin or when the source is disabled) and
answers `{ fetched, added, skipped, error? }`. It reads RSS 2.0, RSS 1.0 and Atom 1.0 with a small built-in XML parser
(DOCTYPE entities are never expanded), fetches with a 20 s timeout and `User-Agent: QodalisCLI-Content/<version>` and
refuses non-http(s) URLs. A feed host is checked against server-side request forgery: the name is resolved and every address must be public (loopback, private, link-local, carrier-grade NAT, unique-local, multicast, unspecified and documentation addresses are refused, in IPv4 and IPv6, also IPv4-mapped), redirects are followed by hand (at most 5) and checked at every hop, and the body is read as a stream with an 8 MB cap. `new CliContentBuilder().allowPrivateFeedHosts()` (plugin option `allowPrivateFeedHosts`) lifts the address check for development. A response that is not a feed is reported as `not a valid RSS/Atom feed (HTTP <status>, content-type <type>)`, never echoed. Each item is skipped when an article with its link exists (any status, so hidden articles stay
away). A new item becomes a `link` article: `excerpt` is the summary without HTML, cut to `summaryLength` (default 300) at
a word boundary with `…`, `coverUrl` only with `allowImages`, `language`, `terms` and `categories` from the source,
`PublishedAt` the item's date (or now), status `draft` with `requireApproval` (the default for a source made without it),
else `published`, `createdBy` `importer:<id>`.

## Comments

Signed-in users comment when the article's `commentsMode` is `open`; guests only with the setting `allowGuests` (then
`authorName` is required). A comment is approved at once when its author has `comments:moderate`, or is signed in with
`autoApproveUsers`; otherwise it waits (`pending`). A word of `wordFilter` or more than `maxLinks` links (`http://`,
`https://`, `www.`) always holds a comment. A filled honeypot field `website` answers 201 but stores spam. Guests are
limited to `guestRateLimitPerHour` comments per hashed address (429 beyond it). **Behind a proxy set `trustProxy`** on the server (`createCliServer({ trustProxy: n })`, the number of proxies): the limits use `req.ip`, which without it is the proxy's address, so every guest would share one limit. The author edits or deletes within
`editWindowMinutes`; deleting keeps the row. Anyone can report a visible comment, once: a report counts per reporter (the user, or the hashed address of an anonymous one), a repeat is accepted and changes nothing, and reports are limited per address like guest comments (429); `reportThreshold` distinct reporters send it back to
moderation. One level of replies. `commentCount` of an article counts approved comments. Each new pending comment notifies
the holders of `comments:moderate` (notification kind `content.comment.pending`, when the server has notifications).

**Author pictures.** A comment stores the author's id and name, not a picture (it changes when the user changes it). The
host resolves it when comments are listed: `builder.authorAvatars(async (userIds) => new Map([['u1', 'https://.../a.png']]))`
(a `Map` or a plain object of user id to URL, absolute or relative to the API host; null or missing: none). The hook runs once
per list (the public comments of an article, the admin comment list) with the page's distinct author ids, never per comment and
not when the page has no author ids. The public and admin comment answers (also the one comment a post or edit answers) carry
`authorAvatarUrl`: the URL, or null for guests, without a hook, or when the hook has no answer. A throwing hook is logged and the
comments are answered without pictures (unlike the `commenter` hook: pictures are decoration).

Settings (`GET/PUT /api/v1/qcli/content/settings`, `content:admin`): `allowGuests` (false), `autoApproveUsers` (false),
`wordFilter` ([]), `maxLinks` (2), `guestRateLimitPerHour` (5), `editWindowMinutes` (15), `reportThreshold` (3),
`defaultCommentsMode` (`open`).

## Permissions

| Permission | Allows |
|---|---|
| `content:read` | every article of every status, categories, taxonomies, stats |
| `content:write` | create, edit, hide, bulk and category changes |
| `content:publish` | setting `published` or `scheduled`, restoring revisions |
| `content:sources` | sources and fetching them |
| `comments:moderate` | the queue, status changes, reports |
| `content:admin` | settings, deleting articles and sources |

The plugin declares route permissions (`content:read` GET and `content:write` changes under `/api/v1/qcli/content`,
`/sources` `content:sources`, `/comments` `comments:moderate`, `/settings` `content:admin`); publishing, restoring and
deleting are checked again inside. Every change is audited: `content.article.create|update|publish|hide|restore|delete`,
`content.source.create|update|delete|fetch`, `content.comment.approve|spam|delete|pending|reported`, `content.category.create|update|delete`, `content.settings.update`.

## Admin API (`/api/v1/qcli/content`)

```
GET    /articles?status=&kind=&language=&category=&tag=&source=&q=&taxonomy.<key>=<value>&page=1&size=20&sort=-publishedAt
POST   /articles    GET|PUT|DELETE /articles/{id|slug}    POST /articles/bulk { ids, action: publish|hide|archive|draft|delete }
GET    /articles/{id}/revisions    GET /articles/{id}/revisions/{rev}    POST /articles/{id}/revisions/{rev}/restore
GET|POST /categories    PUT|DELETE /categories/{id}    GET /taxonomies
GET|POST /sources    GET|PUT|DELETE /sources/{id}    POST /sources/{id}/fetch
GET    /comments?status=&articleId=&sort=newest|reported&page=&size=    POST /comments/bulk { ids, action: approve|spam|delete|pending }
GET|PUT /settings    GET /stats
```

Errors are `{ "error": "...", "field": "slug" }`: 400 invalid input, 401/403 permissions, 404, 409 (taken slug, taken
`sourceUrl`, stale revision), 429 (guest rate limit).

## Public API (`/api/qcli/content/public`)

Served without sign-in, also on a protected server, for every method: it is the plugin's `publicRoutes` entry
`GET /api/qcli/content/public/*` under its asset routes, which the server accepts and treats as **optional sign-in**. A
request with a valid session or API token is identified (the comment's author is that user, `GET .../comments` then also
lists the reader's own pending comments and answers `Cache-Control: private, no-store`); any other request, also one with
an invalid token, is a guest. Guests comment and report only with the setting `allowGuests` (reports are open to
everyone); only a signed-in author edits or deletes their comment (a guest gets 401). The server refuses to mount a public
prefix that lies in the CLI's own routes (`/api/v1/qcli`, `/api/qcli/fs`, `/api/qcli/data-explorer`, MCP, ...) or covers
another plugin's mount.

```
GET  /articles?category=&tag=&taxonomy.<key>=&language=&kind=&q=&from=&to=&page=1&size=20 (max 100)
GET  /articles/{slug}            301 to the current slug for an old one
GET  /articles/{slug}/comments   approved comments (404 when the article hides comments)
POST /articles/{slug}/comments   { body, parentId?, authorName?, authorEmail?, website? }
PATCH|DELETE /comments/{id}      the author, within the edit window
POST /comments/{id}/report       { reason }
GET  /feed.xml?language=&category=    GET /atom.xml    GET /sitemap.xml
```

Responses carry an `ETag` and `Cache-Control: public, max-age=<cacheSeconds>`; `If-None-Match` answers 304. The shapes are
camelCase JSON; `PublicArticle` is the article without its internals (status, publishAt, sourceId, updatedAt, revision,
authors of the change) plus `body`, the SEO fields and `commentsMode`.

## Terminal commands

`content articles list [--status s] [--source id] [--q text] [--json] [--skip n] [--take n]` (`content:read`),
`content articles show <id|slug>` (`content:read`), `content articles publish <id|slug>...` (`content:publish`),
`content articles hide <id|slug>...` (`content:write`), `content articles rm <id|slug>...` (`content:admin`),
`content sources list|fetch <id>` (`content:sources`), `content comments queue [--json]`, `content comments
approve|spam|rm <id>...` (`comments:moderate`), `content stats` (`content:read`; also `content` alone).

## MCP tools

`content_articles_list`, `content_article_get`, `content_comments_queue` (read-only), and `content_articles_update_status`,
`content_comments_moderate`, `content_sources_fetch` (changes, left out of a read-only server).

## Console

The Content page (`@qodalis/console-module-content`, at `/qcli/content`) is copied into `console/` by `npm run
copy-console` and served by the plugin; `new CliContentBuilder().setConsoleDir(false)` leaves it out.

## Parity rules (shared with the .NET server)

Tags are lowercased, term values keep their first spelling, and the `tag` and `taxonomy.<key>` filters ignore case. An
excerpt is at most 2000 characters and a source's `summaryLength` is 20 to 2000; NUL characters are dropped from text. The
comment list's `total` includes the caller's own pending comments when they are listed; public `POST`, `PATCH` and `DELETE`
answer `Cache-Control: no-store` and a 301 for an old slug carries the article's cache header. Feeds: the `rel="self"` link
is the feed endpoint's absolute URL (`publicApiBaseUrl`, plugin setting of the same name, else built from the request), the
channel link and the Atom id are `publicBaseUrl`, empty descriptions and summaries are left out, the RSS channel description
is `feedDescription` (default the feed title), and characters XML does not allow are dropped. Importer: the whole download
(headers and body) is bounded by the timeout (`importTimeoutMs`), no proxy from the environment is used, IPv6 addresses that
carry an IPv4 address (NAT64 `64:ff9b::/96` and `64:ff9b:1::/48`, 6to4, `::a.b.c.d`, `::ffff:a.b.c.d`, `::ffff:0:a.b.c.d`,
Teredo) are judged by it, `100::/64` and `2001:db8::/32` are refused, a feed is decoded by its XML encoding declaration (or
BOM), a DOCTYPE is ignored, and an item that cannot be stored (a link over 700 characters, any error) is skipped without
failing the run; an image address over 700 characters is left out and a title is cut to 500. Report counts, the move of a
reported comment to moderation (only while it is still approved) and an article's comment count are single statements, and a
unique or primary key lost to a concurrent writer is a 409, never a 500.

## Import options, source display and language fallback

Sources take optional `excludeUrlPatterns` (links containing one, case-insensitive, are skipped; max 20), `maxAgeDays` (1-3650; older items are skipped), `shortName`, `color` (`#rrggbb`), `website` and `group` (sources of one group are language variants of one publication). The importer never dates an item after now, falls back to the first `<img>` of the item's HTML when `allowImages` is on, and runs one host callback per new item:

```ts
builder
    .onImport(async (ctx) => {
        if (/sport/i.test(ctx.title)) ctx.skip = true;
        else (ctx.terms.currencies as string[]).push('USD');
    })
    .background(false); // another process with the same store runs the jobs; "fetch now" still imports inline
    // .importOnStart(): the background process imports each enabled source once right after start (default: wait one interval)
```

Public API: articles carry `source` (`id, name, shortName, color, website`); `GET articles` accepts `taxonomy.currency=MDL,EUR` (OR), `match=any|all` across keys, and `languageFallback=<lang>` together with `language` (per source group: sources of the language, else of the fallback, else the group's first).
