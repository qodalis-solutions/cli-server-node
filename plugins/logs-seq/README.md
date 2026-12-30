# @qodalis/server-plugin-logs-seq

Keeps the server's logs in [Seq](https://datalust.co/seq): every console entry is sent there, tagged with the service that wrote it, and the Qodalis
Console's **Logs** page reads its history from there. Without this plugin the history is the admin plugin's in-memory buffer: the latest 1000 entries of
one process, gone when it stops. With it the history survives restarts and outages, and several services (an API and its jobs worker, say) share one
log, filtered by service, level, text and time. The live tail is unchanged.

## Install

```bash
npm install @qodalis/server-plugin-logs-seq
```

## Quick Start

```ts
import { createQdServer } from '@qodalis/server-node';
import { logsSeqPluginEntry } from '@qodalis/server-plugin-logs-seq';

createQdServer({
    configure: (builder) => {
        builder.addPlugin(logsSeqPluginEntry, {
            serverUrl: 'http://seq:5341',
            apiKey: process.env.SEQ_API_KEY,
            serviceName: 'ratebell-api',
        });
    },
});
```

Without the admin plugin or in a service that only writes (a worker), turn the history off, or use the options object directly, which needs no server:

```ts
import { startSeqLogs } from '@qodalis/server-plugin-logs-seq';

const seq = startSeqLogs({
    serverUrl: 'http://seq:5341',
    apiKey: process.env.SEQ_API_KEY,
    serviceName: 'ratebell-jobs',
    readHistory: false,
});
// ... on shutdown: sends what is queued, waiting at most 5 seconds
await seq.stop();
```

`startSeqLogs` wraps `console.log`, `console.warn` and `console.error` (passing every call on to whatever was installed) and works without the admin plugin.
`seq.store` is the log store (`undefined` with `readHistory: false`); the plugin publishes it as the plugin service `logs.store`.

## Options

| Option | Default | Meaning |
|---|---|---|
| `serverUrl` | (required) | The Seq server, an absolute http(s) URL |
| `apiKey` | none | Sent as `X-Seq-ApiKey`; needs Ingest, and Read when `readHistory` is on |
| `serviceName` | the host's package name | The `Service` property of every entry, and the Console's service filter. The default is the `name` of the nearest package.json above the process's main module (else above the working directory), `qodalis-server` when there is none |
| `minimumLevel` | `INFO` | The lowest level sent: `DEBUG`, `INFO`, `WARN` or `ERROR` (Node has no Trace or Critical) |
| `readHistory` | `true` | Whether the Logs page reads its history from Seq |
| `queueLimit` | 10000 | Entries kept while Seq is slow or down; the oldest are dropped beyond it |
| `batchSize` | 500 | Entries per request |
| `flushIntervalMs` | 2000 | How long entries wait to go together (milliseconds) |
| `requestTimeoutMs` | 10000 | Timeout of a request to Seq (milliseconds) |

## What is sent

Each entry is a CLEF event: `@t`, the message `@m`, the level `@l` (`Debug`, `Information`, `Warning`, `Error`), the stack `@x` when an `Error` was among the
arguments, `SourceContext` (`console`, or `node` for the process warnings Node prints itself, as WARN) and `Service`. `console.log` is INFO, `console.warn` WARN
and `console.error` ERROR, the rules of the admin plugin's log buffer. Messages and stacks are redacted like the buffer's (`password: ...`, `token=...` and the
values of the secrets vault). Entries another copy of the server forwards to the admin buffer (`logs.remote`) are not sent: each copy ships its own.

Logging never waits for Seq and never fails because of it: entries are sent from a background loop, a failed batch is retried with a growing delay (up to a
minute), a batch Seq rejects (400) is dropped, and problems are written to the original standard error, at most once a minute, as
`[qodalis] Could not send logs to Seq at <url>: <message>`. Timers do not keep the process alive. On a graceful shutdown the queued entries are sent, waiting at most 5 seconds.

## Reading

`GET /api/v1/qd/logs` (admin plugin, `logs:read`) takes `level` (one or a comma list of `DEBUG`, `INFO`, `WARN`, `ERROR`), `search` (in the message or the source,
ignoring case), `service`, `from` and `to` (ISO 8601), `limit` (at most 500) and `offset`. With Seq it answers `store: "seq"`, `persistent: true`, the `services` in Seq,
and `total: null` with `hasMore`, because Seq does not count matches; paging reaches 10000 entries back (narrow the filters or the time range to look further).
When Seq cannot be reached the endpoint answers 502 with `{ error }`.

`GET /api/v1/qd/logs/histogram` (the Console's log chart) takes the same filters, `from`/`to` and `buckets`, and asks Seq to count (`/api/data`:
`select count(*) ... group by @Level, <column>`) instead of reading the events, so it covers the whole range however many entries it holds. It answers `store: "seq"`,
and 502 when Seq cannot be reached.

The admin plugin looks the store up in the plugin services (`logs.store`) at each request, so the order the plugins load in does not matter.

## Running Seq

```yaml
services:
  seq:
    image: datalust/seq:2026.1
    environment:
      ACCEPT_EULA: "Y"
      SEQ_FIRSTRUN_ADMINPASSWORDHASH: ${SEQ_ADMIN_PASSWORD_HASH}
    volumes:
      - seq-data:/data
    mem_limit: 1g
volumes:
  seq-data:
```

Create an API key with Ingest and Read in Seq (Settings > API keys) for the services. Set a retention policy (Settings > Retention) so the disk does not fill up.

## Terminal commands

No command of its own. With this plugin installed, `admin logs` of the [admin plugin](../admin/README.md) (`admin:access` and `logs:read`) reads the history from Seq,
and `server logs` (web CLI plugin [`@qodalis/cli-server-logs`](https://www.npmjs.com/package/@qodalis/cli-server-logs)) follows the live log (`/ws/v1/qd/logs`, `logs:read`).

## Install from the Console or in code

The package declares an entry point (plugin id `logs-seq`), so it can be installed from the Console's plugin store (the admin plugin's server plugins, loaded at the next
start) or added in code through the same entry:

```ts
builder.addPlugin(logsSeqPluginEntry, { serverUrl: 'http://seq:5341' });
```

Its settings (config provider `logs-seq`; code options are their defaults, saved settings override them): `serverUrl` (required), `apiKey` (secret), `serviceName`,
`minimumLevel`, `readHistory`; read at start. Without a `serverUrl` the plugin is listed as `needs-configuration` with `missing` and does nothing (nothing is intercepted);
see [Server plugins](../../README.md#server-plugins-from-code-or-the-console).
