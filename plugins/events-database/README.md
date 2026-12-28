# @qodalis/cli-server-plugin-events-database

The server's events over a database: every copy of the server sees the others' events (broadcast), and a **group** of copies acts once
on each event, with retries and dead letters that survive a restart. Storage is the [databases plugin](../databases/README.md)'s
database (SQLite, PostgreSQL, MySQL, SQL Server). Without that plugin, or without the named database, the plugin reports
`needs-configuration` and the server stays on the memory transport.

```ts
builder.addPlugin(databasesPluginEntry, { configure: (b) => b.addDatabase('main', { connection }) });
builder.addPlugin(eventsDatabasePluginEntry, { database: 'main' });   // QCLI_EVENTS_TRANSPORT=database makes the server fail the start without it
```

| Setting | Default | |
|---|---|---|
| `database` | empty | the SQL connection that keeps the events; empty: the default SQL connection (an install from before connections that stored nothing keeps `main`); a server without the connections service reads a database name, default `main` |
| `pollMs` | 1000 | how often a copy looks for events to deliver (a publish in the same process is delivered at once) |
| `retentionHours` | 72 | events older than this that no group still has to deliver are deleted hourly |

## Tables (migration source `qcli-events`)

`QcliEvents` (the event), `QcliEventGroups` (`Name`, `Pattern`, `Source`, `Kind` = `group` or `instance`, `MaxAttempts`, `SeenAt`,
`DeliveredAt`: the last delivery time of the group), `QcliEventDeliveries` (one per event and group: `Status` `pending` or `dead`,
`Attempts`, `AvailableAt`, `ClaimToken`, `LeaseUntil`, `Error`, `FailedAt`). The prefix and schema are the databases plugin's.

- **Publish**: one transaction inserts the event and a delivery for every group whose pattern matches (and for every other live copy);
  an event id that exists is skipped; an event nobody takes is not stored. What arrives together is one transaction (at most 100 events).
- **Broadcast**: each copy registers the group `instance.<instanceId>` and consumes it; a publisher writes no delivery for its own
  copy. A copy shows it is alive every 20 s; instance groups not seen for 2 minutes are removed with their deliveries.
  A copy that another copy removed (it stalled for more than 2 minutes) notices at its next heartbeat that its rows are gone, registers again at once and
  fails the health entry `events` until then. If a batch of publishes fails, its events are written one by one and only the ones that fail are refused.
- **Consume**: every copy polls the groups it subscribes: a conditional update takes up to 200 deliveries under a lease of 120 s, at most
  `parallel` (default 10) run at once per group. A claim counts as an attempt, so a copy that dies mid-handler ends dead-lettered after
  `maxAttempts`. Success deletes the delivery; failure retries after 5 s, 30 s, 3 min, 18 min, 18 min; then it is **dead** and kept with
  its event. Replay puts a dead delivery back to `pending` with no attempts, discard deletes it.
- **Rate, pause, purge**: a group with `ratePerSecond` claims only `min(free slots, whole tokens)` deliveries, so a low rate never costs an attempt for work that did not
  start. `QcliEventGroups.State` (`running` or `paused`, migration `2`) is read by every copy with its poll; a pause releases claims that did not start (`ClaimToken` and
  `LeaseUntil` cleared, `Attempts` as before). Purge deletes the group's `pending` deliveries that are not under a live lease (retries waiting included), in pages of 1,000.
- **Group declaration** (migration `4`): `QcliEventGroups.DeclarationJson` keeps what the subscriber declared (`system`, `purge`, `pauseEffect`, `title`), so every copy lists the group the same way. A copy reads a group's `State` before its first delivery after a start, so a paused group stays paused after a restart.
- **Scheduled events** (migration `3`): `QcliScheduledEvents` (`Id` = the event id, `Type`, `Source`, `DataJson`, `AudienceJson`, `CorrelationId`, `CausationId`, `Hops`,
  `NotBefore`, `RequestedAt`, `RequestedBy` (the owner of the 500-row cap), `ClaimToken`, `LeaseUntil`, `CreatedAt`; index on `NotBefore`; at most 100,000 rows, inserted by one conditional statement; due time and leases use the database's clock). A delayed event is a row here, not an event, so retention never
  touches it and nothing is fanned out before it is due; any copy claims a due row, publishes it as an ordinary event (`QcliEvents.RequestedAt` keeps the request time) and deletes the row.
- **Stats**: counts by group and status; `instances` is the number of live copies.

The events API and commands (`events transport`, `events dead-letters`, `events replay`, `events discard`) work as on the memory
transport.
