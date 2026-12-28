# @qodalis/cli-server-plugin-messaging

Messaging for the Qodalis CLI server: send email, SMS, push and chat messages through provider plugins with queued,
retried delivery and provider failover, templates per type and language, a delivery log, a suppression list fed by
bounces and complaints, provider webhooks and per-recipient rate limits. Managed from the Qodalis Console (a Messaging
page), the web terminal (`messaging`), MCP and the admin API. The contract shared with the Python and .NET servers is
`web-cli/docs/superpowers/specs/2026-12-14-messaging-plugin-design.md`; the template renderer is pinned by
`2026-12-14-messaging-template-vectors.json` (every server runs the same vectors).

```bash
npm install @qodalis/cli-server-plugin-messaging
npm install @qodalis/cli-server-plugin-messaging-smtp   # and/or -resend, -fcm, -telegram
```

## Use

```ts
import { CliMessagingBuilder } from '@qodalis/cli-server-plugin-messaging';
import { resendProviderType } from '@qodalis/cli-server-plugin-messaging-resend';

const messaging = new CliMessagingBuilder()
    .useDatabase(databases, 'main') // the databases plugin; without it: in memory
    .secret(process.env.MESSAGING_SECRET!) // encrypts stored provider secrets, signs unsubscribe links
    .publicUrl('https://api.example.com') // the unsubscribe links of marketing email
    .registerProviderType(resendProviderType) // providers of this type can be created in the Console
    .addTemplate({ key: 'order.shipped', channel: 'email', subject: 'Order {{ id }} shipped', text: 'Hi {{ name }}, it is on its way.', html: '<p>Hi <b>{{ name }}</b></p>' })
    .setRecipientResolver((userId, channel) => lookupAddresses(userId, channel)) // when a message names a user, not addresses
    .useJobs(jobsPlugin.scheduler) // the daily cleanup runs as the job messaging-cleanup
    .setAudit((entry) => usersPlugin.auditStore.log({ timestamp: Date.now(), ...entry }))
    .build();
mountPlugin(messaging);

// any plugin or the host
await messaging.service.send({ channel: 'email', to: ['ana@example.com'], template: 'order.shipped', data: { id: 42, name: 'Ana' }, idempotencyKey: 'order-42-shipped' });
```

or from the plugin loader, next to the databases and jobs plugins and the provider packages (every other plugin then reads
the service with `context.services.get<ICliMessaging>('messaging')`):

```ts
builder.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'app.db', name: 'main' });
builder.addPlugin(jobsEntry);
builder.addPlugin(messagingEntry, { database: 'main', secret: '...', publicUrl: 'https://api.example.com', devProvider: 'capture' });
builder.addPlugin(smtpEntry); // registers the provider type smtp (likewise resendEntry, fcmEntry, telegramEntry)
```

| Setting (`messaging.settings.<key>`) | Default | Meaning |
|---|---|---|
| `database` | empty | A SQL connection (see the connections of the server, kind `sql`); empty: the default SQL connection, also on a fresh install; `none`: in memory (tables `QcliMessage*`, migration source `qcli-messaging`) |
| `secret` | empty | Encrypts the secrets of stored providers (AES-256-GCM) and signs unsubscribe links; keep it across restarts. Without it, secrets are stored as given and links stop working after a restart |
| `publicUrl` | empty | The server's public URL: marketing email carries `List-Unsubscribe` and `List-Unsubscribe-Post` with a signed link under it |
| `perRecipientPerHour` | 20 | Per channel and address; transactional `high` priority is exempt; 0 turns it off |
| `retentionDays` | 90 | The daily cleanup deletes delivered, sent, failed (and other finished) messages older than this |
| `maxAttachmentBytes` | 10485760 | The most decoded bytes of attachments one message takes (10 MB); a send over it is a 400 `attachments_too_large` |
| `devProvider` | empty | `console` (log every message) or `capture` (the capture inbox): a code provider of last resort |

## Sending

`send(message)` validates, renders the template (when given), drops suppressed recipients, applies the rate limit, stores
the message as `queued` and returns `{ id, status }`. `suppressed` and `rate_limited` are final: nothing is sent. The same
`idempotencyKey` within 24 hours returns the first message. `sendAt` holds the message until then (a past time sends now).

```
Message { channel: email|sms|push|chat, to: [address | device token | chat id], userId?, subject?, text?, html?,
          template?, data?, language?, category: transactional|marketing, tags[], priority: normal|high, sendAt?,
          idempotencyKey?, provider?, attachments? }
Status  queued → sending → sent → delivered | bounced | complained | failed;  suppressed, rate_limited, cancelled
```

A message needs `text` or `html` (or a template); email needs a subject. Addresses of email are lowercased; up to 50
recipients, 20 tags (64 characters), 1 MB of content. Every status change adds an event `{ status, at, detail }` to the
message's timeline.

### Attachments

`attachments: [{ name, contentType, content }]` sends files with a message (`MessageAttachment` is `{ name, contentType,
content, size }`). `content` is base64 text, or (calling `send` from code) a `Buffer`/`Uint8Array`; the service keeps it as
base64 and sets `size` from the decoded bytes: a `size` you pass is ignored. Rules, each a 400 with `{ error, code, field:
'attachments' }`: at most 10 attachments (`too_many_attachments`); together at most `maxAttachmentBytes` decoded
(`attachments_too_large`); `name` 1 to 200 characters without `/`, `\` or control characters, `contentType` a media type
(default `application/octet-stream`), `content` valid base64 (`invalid_attachment`).

Only providers with `attachments: true` get them: `console`, `capture`, `webhook`, `smtp`, `resend` and `telegram`; `fcm`
does not. A message with attachments goes through the failover chain of the capable providers only. When providers exist
for the channel and none supports attachments (or the named `provider` does not), the send fails with `attachments_unsupported`
(400); the caller decides what to do instead (the reports plugin sends links). Check first with
`service.supportsAttachments(channel, provider?)`; `GET /providers` reports `attachments` per provider.

A message record and the log keep `attachments: [{ name, contentType, size }]` only. The content is stored apart (the
`QcliMessageAttachments` table, or memory), with the message's retention, so every retry, also after a restart, sends the
files again; for push and chat, which split a send into one message per recipient, each message keeps its own copy. `POST /send`
reads its request body up to 16 MB, inside the messaging router and so only after the server's authentication let the request
through (an anonymous request is a 401 before any body is read); the server's other JSON routes stop at 1 MB. Base64
adds a third, so a `maxAttachmentBytes` above about 11 MB cannot be reached through the API.

## Delivery

A worker in the server process ticks every 2 seconds (and at once after a send) and takes the queued messages that are due,
oldest first, 50 at a time, claiming each one (`UPDATE ... WHERE Status = 'queued'` inside a transaction) so two servers
never send the same message; a message left `sending` for 5 minutes (a crash) is queued again at startup.

* Providers of the channel in order of `priority` (lower first; code providers default to 100), enabled ones only; `provider`
  forces one.
* A temporary error (network, HTTP 408/429/5xx, SMTP 4xx, anything unexpected) retries the same provider after 30 s, 2 m,
  10 m, 30 m and 2 h (a provider's `Retry-After` replaces the delay): the first try and five retries per provider. Then the
  next provider is tried from the start, at once. After the last provider the message is `failed` (a dead letter; the Console
  lists them and can retry them: `POST /messages/{id}/retry`).
* A permanent error (a 4xx that is the message's fault) fails the message at once. Addresses a provider names as invalid
  (a mailbox that does not exist, an unregistered device token, a blocked chat) are suppressed with the reason `invalid`.
* Provider webhooks move `sent` to `delivered`, `bounced`, `complained` or `failed` (a late event never moves a message
  backwards); a hard bounce and a complaint suppress the address.

## Providers

A provider has an `id` (its instance name), a `type`, channels, a priority and settings; secrets are masked in every
answer (`••••` and the last four characters; sending the masked value back keeps the secret). Providers made in code
(`addProvider`) are read-only in the Console; stored ones are created, edited, tested and deleted there. Built in:

* `console`: logs the message (attachments by name and size only), `delivered`. `capture`: keeps it in the capture inbox
  (`GET /capture`, a Console tab) with its attachments (`attachments: [{ name, contentType, size }]` in the list; the bytes
  at `GET /capture/{id}/attachments/{index}`, `messaging:manage`), `delivered` (development and tests). `webhook` (chat):
  POSTs `{ id, channel, to, subject, text, html, data, attachments? }` (each attachment `{ name, contentType, size, content
  }`, base64, inside the signed body) with the header `X-Qcli-Signature: sha256=<hex HMAC of the body with the secret>`.
* Packages: [`smtp`](../messaging-smtp/README.md), [`resend`](../messaging-resend/README.md), [`fcm`](../messaging-fcm/README.md),
  [`telegram`](../messaging-telegram/README.md). A provider package registers its type with `registerProviderType` (or its
  plugin entry does, on the shared service).

A provider type is `{ type, title, channels, settings[], create(id, settings, deps) }`; the provider it creates implements
`ICliMessageProvider { id, type, channels, attachments?, send(message), parseWebhook?(request), test?() }` (`attachments: true`
says `send` handles `message.attachments`). Its HTTP calls go through
`deps.fetch`, which tests replace with recorded responses. Throw `ProviderError(message, permanent, code, retryAfterSeconds?,
invalidAddresses?)`.

## Templates

`{{ name }}` and `{{ a.b }}` (HTML-escaped in `html`, raw in `text` and `subject`), `{{{ name }}}` (raw in `html`),
`{{#if name}}...{{else}}...{{/if}}`, `{{#each items}}...{{ this.x }}...{{/each}}` (`this` is the item; other names resolve
on the item first, then the outer data), and filters `{{ amount | number:2 }}` (half away from zero, `.` separator),
`{{ at | date:'yyyy-MM-dd HH:mm' }}` (UTC; tokens `yyyy MM dd HH mm ss`), `| upper`, `| lower`. Unknown variables render
empty; only own properties are read; a syntax error fails the save with `400 { error, position, line, column }` (the position is
the 0-based index of the `{{` of the offending tag; line and column are 1-based).

A template is `(key, channel, language)` with a subject, text and html. Plugins register defaults in code (`addTemplate`,
`service.registerTemplate`); an admin override (stored) wins; its `version` counts the saves; `DELETE` resets to the
default. Lookup: the exact language, then its base (`pt-BR` to `pt`), then `en`; an override wins over a default at each step.

## Suppression and unsubscribe

`(channel, address)` is unique (email lowercased) with the reason `bounce`, `complaint`, `invalid`, `manual` or `unsubscribe`
and a detail. All reasons block every message except `unsubscribe`, which blocks `marketing` only. Marketing email to one
recipient carries `List-Unsubscribe: <https://.../api/qcli/messaging/unsubscribe?t=...>` and `List-Unsubscribe-Post:
List-Unsubscribe=One-Click`; the link (an HMAC of channel and address under `secret`) answers `GET` with a page and `POST`
with `{ "ok": true }`.

## API (`/api/v1/qcli/messaging`)

```
POST /send                                     messaging:send    (202 { id, status }); `attachments` accepted
GET  /messages?status=&channel=&to=&template=&tag=&since=&until=&page=&size=   messaging:read   { items, total }
GET  /messages/{id}                            messaging:read    message + events
POST /messages/{id}/retry   /cancel            messaging:manage
GET  /stats?since=                             messaging:read    { since, byStatus, byProvider[] }
GET  /templates  GET|PUT|DELETE /templates/{key}/{channel}/{language}   messaging:manage
POST /templates/preview  /templates/test       messaging:manage
GET|POST /providers  PUT|DELETE /providers/{id}  POST /providers/{id}/test   messaging:admin
GET|POST /suppressions  DELETE /suppressions/{channel}/{address}             messaging:admin
GET /capture                                   messaging:read    DELETE /capture   messaging:manage
GET /capture/{id}/attachments/{index}          messaging:manage  the attachment's bytes
POST /api/qcli/messaging/webhooks/{providerId}      anonymous, signature-checked by the provider (401 bad signature, 404 unknown provider)
GET|POST /api/qcli/messaging/unsubscribe?t=         anonymous
```

Without `messaging:manage` addresses are masked (`j***@example.com`) and subject, text, html, data and `rendered` are `null`; event
details are hidden too. `to` filters by a recipient substring. A `PUT /providers/{id}` keeps a secret that is omitted, empty or masked. A provider created, changed or deleted is announced with the internal event `messaging:providers-changed` (a system subscription, "Reloads the stored providers"), so every copy that shares the database reads the providers again at once; the one-minute reload stays as the safety net. Errors are `{ error, code?, field?, position? }`. The anonymous endpoints are the plugin's `assetRoutes`
under `/api/qcli/messaging` (open on a protected server; the server keeps the raw body of JSON requests in `req.rawBody`
for signatures). The event `messaging:status` `{ id, channel, status }` goes to holders of `messaging:read` (the
Console's live updates). Audit events: `messaging.send` (the id only, never an address), `messaging.template.save|reset`,
`messaging.provider.create|update|delete`, `messaging.suppression.add|remove`, `messaging.retry`, `messaging.cancel`.

## Terminal commands and MCP

`messaging send --channel email --to x@y [--template k --data '{...}' | --subject --text]`, `messaging log [--status failed]
[--json]`, `messaging show <id>`, `messaging retry <id>`, `messaging providers list|test <id>`, `messaging templates
list|preview <key> --channel --language --data`, `messaging suppress list|add|rm`. MCP: `messaging_send` (changes data),
`messaging_log`, `messaging_message`, `messaging_providers` (read-only).

## Tables

`QcliMessages`, `QcliMessageEvents`, `QcliMessageRecipients` (address per message: the rate limit and the `to` filter),
`QcliMessageTemplates`, `QcliMessageSuppressions`, `QcliMessageProviders` (settings as JSON, secrets encrypted with
`secret`), `QcliMessageCapture`, `QcliMessageAttachments` (the content of attachments, by message or capture id), created by the migration source `qcli-messaging` (PostgreSQL, MySQL, SQL Server, SQLite;
device tokens, template keys and provider message ids compare case-sensitively in every dialect). Set `MESSAGING_TEST_PG` and
`MESSAGING_TEST_MYSQL` to connection strings to run this repo's messaging tests on PostgreSQL and MySQL too.

## Flow step

With the flows plugin the messaging plugin adds the step `messaging.send` (config `channel`, `to`, `subject`, `body`, `template`, `data`; output `{ messageId }`; the flow must grant `messaging:send`). It sends with the step's idempotency key, so a retried step sends once. See the flows plugin's README, "Add your own step".

## Health

Every provider that reaches outside the process (every type but `console` and `capture`) is listed in the server's health list at start as `messaging:<provider id>` (name `Messaging: <id>`, description `<type> provider`): `unknown` until its first send, `ok` after a send the provider accepted, `failing` after a temporary error (a permanent one is about the message, not the provider). The entry leaves the list when the provider is deleted or the plugin stops.
