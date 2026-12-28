# @qodalis/cli-server-plugin-events-rabbitmq

The server's events over RabbitMQ: every copy of the server sees the others' events (broadcast), and a **group** of copies acts once
on each event, with retry queues and dead letters kept in the broker. Messages are CloudEvents 1.0 documents **signed** with an
HMAC, so a copy never acts on a message it did not get from a copy of the server. Without the broker url and a secret of at least 32
characters the plugin reports `needs-configuration` and the server stays on the memory transport.

```ts
builder.addPlugin(eventsRabbitmqPluginEntry, { url: 'amqp://user:password@host:5672', secret: process.env.QCLI_EVENTS_SECRET });
// QCLI_EVENTS_TRANSPORT=rabbitmq makes the server fail the start without the plugin
```

| Setting | Default | |
|---|---|---|
| `connection` | `QCLI_RABBITMQ_URL` | a RabbitMQ connection (kind `rabbitmq`). Order: the connection named here; else the environment variable (`amqp://` or `amqps://`); else the default RabbitMQ connection. The old setting `url` is moved into a connection named `events-rabbitmq` the first time the plugin starts; a server without the connections service keeps reading `url`. The plugin registers the tester of RabbitMQ connections (connect and close) |
| `secret` (secret) | `QCLI_EVENTS_SECRET` | signs every message (HMAC-SHA256); at least 32 characters, the same on every copy |
| `exchange` | `qcli.events.<id>` (the deployment id is `default` when not set) | the topic exchange, and the prefix of the queues |
| `scheduleDatabase` | empty | a SQL connection where delayed events wait (`QcliScheduledEvents`); empty: the default SQL connection; `none`: a delayed publish is 409 `delay_needs_database` (there is no broker-side delay) |
| `prefetch` | 10 | deliveries of a group one copy handles at once when the group sets no `parallel` |

Pause, resume, purge and the rate limit of a group (`ratePerSecond`) work as the server README says: a paused group's consumer is cancelled and what it
held unstarted goes back to the queue without counting an attempt; a pause is a durable marker queue in the broker, `<exchange>.paused.<group>` (it exists: paused; deleted: running), read by every copy with a passive declare on a channel of its own at start, when a group is added, on the `events:group-changed` announcement and every 60 s (`durable: true`; a copy never consumes for a group whose state it could not read; no settings file or config store is involved, so two pauses cannot overwrite each other); purge empties the group queue and its four retry queues; under a rate limit
the prefetch is `min(parallel, ceil(rate))`.

**Every deployment that shares a broker with another needs its own `deploymentId`** (option of `createCliServer` or `QCLI_DEPLOYMENT_ID`; letters,
digits, `-` and `_`, at most 32), which becomes part of the default exchange: staging and production on one broker would otherwise share queues
and act on each other's events (the signing secret keeps a message from another secret out, but not the queues).

## Topology (all durable except the instance queue)

- Topic exchange `<exchange>`; routing key of an event: its type with `:` replaced by `.`. A group's queue `<exchange>.<group>` is bound by
  its pattern (`*` is `#`, `ns:*` is `ns.#`); a consumer checks each message against the pattern and drops what does not match.
- Retry queues `<exchange>.<group>.retry.5s`, `.30s`, `.3m`, `.18m` (message TTL, dead-lettering back to the group queue) and the dead
  queue `<exchange>.<group>.dead`. A failed delivery is acknowledged and republished with confirm to the retry queue of its attempt, or to
  the dead queue after `maxAttempts`, with the headers `x-qcli-attempts`, `x-qcli-error`, `x-qcli-failed-at`.
- Broadcast: an exclusive auto-delete queue `<exchange>.instance.<instanceId>` bound with `#`; messages of the copy itself are dropped.
- **Batch groups** (`subscribeBatch`) consume with a prefetch of `maxBatch`; the handler gets what is ready, one call at a time, and a
  failing call sends every event of it to its retry queue.
- Messages: persistent, `message_id` = event id, `app_id` = instance id, `application/cloudevents+json`, header `x-qcli-signature`.
  A bad signature or a body that is no CloudEvents document goes to the group's dead queue (`bad signature`, `not a CloudEvents message`);
  a broadcast message with a bad signature is dropped and counted.
- A message is decoded strictly (a `time`, a source that starts with `qcli/`, a whole `qclihops`); a signed **broadcast** older than 5 minutes (its signed `time`) is dropped and counted, so a captured message cannot be replayed later. A consumer channel (a group's or the broadcast queue) that the broker closes alone is opened again with its consumer after a moment. `stop` waits up to 10 s for running handlers.
- Publishing waits for the broker's confirm (10 s at most). The connection reconnects with backoff 1 s to 30 s and declares its topology
  again; while it is down `publish` rejects and the health entry `events` is failing.
- Dead letters: the first 200 can be listed; replay republishes to the group queue with no attempts, discard acknowledges. Stats list the
  groups this copy subscribes (a broker cannot list the others without its management API).

Tests need a broker: `docker run --rm -d -p 55672:5672 rabbitmq:4` and `QCLI_TEST_RABBITMQ=amqp://guest:guest@localhost:55672 npm test`.
