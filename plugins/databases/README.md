# @qodalis/cli-server-plugin-databases

The Qodalis CLI server's relational databases (PostgreSQL, MySQL/MariaDB, SQL Server, SQLite): their size, load and
largest tables, and their migrations, versioned schema changes applied under a lock, recorded with who ran them, when
and how long they took, and shown, run and rolled back from the Qodalis Console, the web terminal (`databases`), MCP
and the API.

```bash
npm install @qodalis/cli-server-plugin-databases
```

## Use

```ts
import { Pool } from 'pg';
import { createCliServer } from '@qodalis/cli-server-node';
import { CliDatabasesBuilder, postgresConnection } from '@qodalis/cli-server-plugin-databases';

const { app, mountPlugin } = createCliServer();
const databases = new CliDatabasesBuilder()
    .addDatabase('main', { connection: postgresConnection(new Pool({ connectionString: process.env.DATABASE_URL })), applyOnStartup: true })
    .addSqlFolder('main', './migrations')
    .build();

await databases.applyOnStartup(); // pending migrations before the server listens; a failure stops startup
mountPlugin(databases);
app.listen(8047);
```

Connections: `postgresConnection(pool)` (`pg`), `mysqlConnection(pool)` (`mysql2/promise`, created with
`multipleStatements: true`), `mssqlConnection(pool)` (`mssql`), `sqliteConnection(db)` (`better-sqlite3`). The plugin
needs none of the drivers itself.

## Stats

`GET /api/v1/qcli/databases/{db}/stats` (terminal `databases stats <db>`, MCP `databases_stats`):

- `server`: version, start time and uptime
- `size`: bytes, with data, indexes and (SQL Server) log
- `connections`: active, open and the server's maximum
- `counters`: queries, transactions, commits, rollbacks, rows read and written, cumulative since the server started
  (`countersScope`: `database`, or `server` on MySQL and for SQL Server's batches); the Console turns two samples
  into rates
- `cacheHitRatio` (0..1) and `tables`: the 10 largest tables with their rows and bytes

Each metric is collected on its own: one the database refuses (SQL Server without `VIEW SERVER STATE`, a managed
PostgreSQL hiding `pg_stat_activity`) is listed in `unavailable` and the rest still come. SQLite has no server, so only
its version, size and tables. The list (`GET /api/v1/qcli/databases`) carries each database's `sizeBytes`.

## Migrations

- **A folder of SQL files**: `0001_create_users.up.sql`, with an optional `0001_create_users.down.sql` to roll it back.
  A file starting with `-- qcli:no-transaction` runs outside a transaction (e.g. `CREATE INDEX CONCURRENTLY`).
- **Code**: `addMigrations('main', 'billing', [{ id: '1', name: 'create invoices', up: 'CREATE TABLE …', down: 'DROP TABLE …' }])`.
  `up`/`down` can be SQL, SQL per dialect (`{ postgres: '…', sqlite: '…' }`) or a function given the session.
  This is how plugins ship their schema.

A database can have several sources; they apply in the order they were added. Released migrations are never edited
or reordered: add a new one instead. Each migration runs in its own transaction together with its history row
(MySQL commits DDL statements on its own, so a failing MySQL migration may leave a table behind).

## Status, runs and safety

- `QcliMigrations` holds the applied migrations (source, id, name, checksum, applied at/by, duration) and
  `QcliMigrationRuns` every run (direction, target, trigger, who, start/end, status, error, what it applied). The
  prefix follows the plugin table names (`tablePrefix`, `schema`, per-table `tables` overrides).
- A migration is `applied`, `pending`, `changed` (its SQL differs from what was applied), `missing` (applied, no longer
  in its source) or `failed` (the last run stopped at it). Runs are refused while one is `changed` or `missing`, unless
  `force`.
- One run at a time: a lock per database (`pg_advisory_lock`, `GET_LOCK`, `sp_getapplock`) across processes, so two
  servers starting together apply once. The API and terminal answer busy (409); `applyOnStartup` waits.
- Every run publishes `databases:migration-run` (audience `databases:read`) and, with `setAuditStore(store)`, writes
  `migrations.up` / `migrations.down` to the audit log.

## API and terminal

| | |
|---|---|
| `GET /api/v1/qcli/databases` | databases: size, applied, pending, problems, last run |
| `GET /api/v1/qcli/databases/{db}` | one of them |
| `GET /api/v1/qcli/databases/{db}/stats` | its stats (above) |
| `GET /api/v1/qcli/databases/{db}/migrations` | its migrations and their status |
| `GET /api/v1/qcli/databases/{db}/migrations/runs?page=&size=` | run history, newest first |
| `GET /api/v1/qcli/databases/{db}/migrations/sql?direction=up\|down&to=` | the SQL a run would execute (dry run) |
| `POST /api/v1/qcli/databases/{db}/migrations/up` `{ to?, force? }` | apply pending migrations |
| `POST /api/v1/qcli/databases/{db}/migrations/down` `{ to }` | roll back to `to` (kept; `base` for everything) |

Permissions on a protected server: `databases:read` for reading, `databases:migrate` for up and down, `databases:query` ("Run read-only queries on a connection") for the flow step `databases.query`. Terminal:
see [Terminal commands](#terminal-commands).

With the server's MCP endpoint on, AI clients get `databases_list`, `databases_stats`, `migrations_status`,
`migrations_runs`, `migrations_sql`
(`databases:read`), `migrations_up` and `migrations_down` (`databases:migrate`); their runs are recorded with trigger `mcp`.

## Terminal commands

`databases` (alias `db`), registered by `mountPlugin`. The database name may be left out: it is the default SQL connection (or the only database there is). The list shows every SQL connection of the server by name; one is opened (and its counts read) when you look inside it.

| Command | Permission | Does |
|---|---|---|
| `databases`, `databases list` | `databases:read` | Databases: dialect, size, applied, pending, problems |
| `databases stats <db>` | `databases:read` | Server version, uptime, size, connections, load counters, cache hits, largest tables |
| `databases migrations <db>` | `databases:read` | Every migration and its status |
| `databases runs <db> [-n 20] [--json]` | `databases:read` | Run history, newest first (1-100): start, direction, status, migrations run, trigger and who ran it, target, error (`GET /{db}/migrations/runs`) |
| `databases up <db> [--to <id>] [--dry-run] [--force]` | `databases:migrate` | Applies the pending migrations (`--dry-run` prints the SQL, `Nothing to run.` when none) |
| `databases down <db> --to <id\|base> [--dry-run] [--yes]` | `databases:migrate` | Rolls back what came after `--to`, after asking `Roll back <db> to <id>?` (`--yes` answers it; where the command cannot ask, MCP or a script, `--yes` is needed) |

The commands write output v2 (typed tables: sizes, statuses, dates, durations; the SQL of `--dry-run` as code; the
next command as an action); an older web CLI or MCP gets the same information as text and tables.

```text
$ databases runs main -n 3
main (sqlite): 3 of 5 run(s)
Started     Direction  Status       Count  Trigger          Target  Error
2 min ago   down       ● succeeded      1  terminal (root)  0002
3 min ago   up         ● failed         0  api                      no such table: Notes
4 min ago   up         ● succeeded      2  startup
```

## Console page

The Qodalis Console shows a Databases page (group Data, `databases:read`): the databases with their size, and for each
an overview (size, connections, transactions and queries per second over the last minutes, cache hit ratio, largest
tables), its migrations by status and the runs; with `databases:migrate`, Apply pending / Migrate to here / Roll back
to here with the SQL each run executes. It is `@qodalis/console-module-databases`, copied into the package at build (`console/`; the npm package under either name) and served
at `/qcli/databases`; the plugin registers it as a Console extension when mounted, with cards on the Console's Overview (`widgets: ["overview"]`). `setConsoleDir(dir)` serves
another build, `setConsoleDir(false)` leaves the page out.

## Config store

`CliDatabaseConfigStore` keeps the server's writable [config settings](../../README.md#config-providers) in a
table of one of these databases (`QcliConfig`: `Provider`, `Section`, `Version`, `Data` as JSON, `UpdatedAt`; one row
per section). A change runs in a transaction with the row locked, so servers sharing the database never lose one, and
a stale version is refused. The table is created by the migration source `qcli-config` when the store is created.

```ts
import { CliDatabaseConfigStore, postgresConnection } from '@qodalis/cli-server-plugin-databases';

const configStore = new CliDatabaseConfigStore({ connection: postgresConnection(pool), tablePrefix: 'Qcli' });
const server = createCliServer({ config: { store: configStore } });
await server.config.ready();   // stored settings applied
// Show its migration with the others
new CliDatabasesBuilder().addDatabase('main', { connection: configStore.connection }).addSource('main', configStore.migrationSource);
```

Options: `connection`, `tablePrefix`, `schema`, `tables: { Config }`, `database` (its name in the description, when
the connection does not expose it).

`describe()` (the `store` of `GET /api/v1/qcli/config`, the Console's Config page and `config list`) names the
dialect, the database and the table: `{ "kind": "database", "title": "Database", "detail": "PostgreSQL database qcli,
table QcliConfig", "persistent": true }`. The name comes from the driver (`pg`'s `database` or the last segment of its
`connectionString`, `mysql2`'s and `mssql`'s `database`, a SQLite file's name; `connection.database`,
`cliDatabaseName(value)`), never the user, password, host or a connection string: a name that looks like one is left out.

## Event outbox

For a change and its event that must not get out of step, write the event in the same transaction as the change; a relay publishes it
afterwards. `databases.outbox('main')` adds the migration source `qcli-events-outbox` (table `QcliEventOutbox`) to the database the first
time and starts the relay:

```ts
const outbox = databases.outbox('main');
await connection.session(async (db) => {
    await db.exec('BEGIN');
    await db.query('INSERT INTO orders ...', [...]);
    await outbox.enqueue(db, 'order:placed', { id }, { permission: 'orders:read' }, { source: 'orders' });   // the caller owns the transaction
    await db.exec('COMMIT');   // a rollback takes the row with it
});
```

The relay reads up to 100 rows in `CreatedAt` order every second (`relayMs`), publishes them to the events transport (not through
`bus.publish`: a refusal must be seen) with the row's id, then delivers them to this copy's broadcast subscribers and deletes them. A row
stays while the transport refuses. One copy relays at a time per database (the migration lock primitive, key `qcli-outbox:<database>`,
held while relaying; SQLite needs none). The event id makes a repeat harmless on the database transport; group handlers are idempotent
by contract. `options` are the envelope fields (`source`, `id`, `correlationId`, `causationId`, `hops`, `local`). **The source of a row is
stamped when it is enqueued**: the handle a plugin gets (`context.outbox(database)`) stamps that plugin's id whatever `options.source`
says, so a plugin cannot enqueue as another; the host's own handle (`databases.outbox(name)`) may name any source. The relay publishes
each row with its stamped source and ownership applies as for any publish: a row stamped `store` with a type `store` declared goes out; one stamped
`store` with `user:deleted` (declared by the users plugin, not publishable) is refused, logged, removed so it never blocks the relay, and counted
(`outbox.refused`). A plugin cannot use the outbox to publish another plugin's type.

## Helpers for store authors

`tableExists`, `columnExists`, `renameTable`, `renameColumn` and `adoptLegacyTable(db, legacy, table, columns)` (renames a
previous release's table and its columns to the new names, keeping the data) work on every dialect.

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install databases`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into
`<dataDir>/server-plugins` and loads it at the next start ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)).
Its entry (`qodalis.entry`, `dist/plugin.js`) brings the server's SQL connections with their size, load, largest tables and migrations (the Console, `databases`, MCP, `/api/v1/qcli/databases`). The driver (`pg`, `mysql2`, `mssql`, `better-sqlite3`) comes from the plugin's folder or the server's. Load order: `CORE` (30): before the plugins that keep data in it; shared as the `databases` service.

**Connections.** Any `sql` [connection](../../README.md) (PostgreSQL, MySQL, SQL Server, SQLite; a person adds them on the Connections page) can be migrated and inspected: `databases.database(name?)` gives its migration runner, opened with the driver on the first call and kept; changing or deleting the connection closes it and the next call opens it again. No name: the default SQL connection. Databases added in code (`configure(builder)`, `addDatabase`) are listed as opaque connections of their dialect (no fields, no connection string) and `database(name)` returns the runner you registered. `databases.sqlConnections()` lists every SQL connection by name without opening any. The plugin registers a tester for each dialect (opens the connection, runs `SELECT 1` and the version query; `the <driver> package is not installed` when the driver is missing).

| Setting | Type | Default | | |
|---|---|---|---|---|
| `connection` | connection (`sql`) | the default SQL connection | | The database the migrations folder and "apply on startup" apply to |
| `migrationsFolder` | string | — |  | NNNN_name.up.sql / .down.sql files (relative: the plugin data folder); empty: none |
| `applyOnStartup` | boolean | `false` |  | Pending migrations run when the server starts |

Every setting needs a restart. Set them on the Config page or with `config set databases.settings.<key> <value>`, then
restart. The plugin needs no connection to load: with none it lists nothing until one is added. A plugin waiting for a required setting is `needs-configuration`: it registers nothing, is listed
with that status and its `missing` settings (installed.json, `GET /api/v1/qcli/server/marketplace/installed`, the
installed plugins), and runs once they are saved and the server restarts. Secrets are kept by the config store
(`<dataDir>/plugin-settings.json` while the server keeps its settings in memory), never returned (`isSet` only).

**Upgrade from the old settings.** An install that had the settings `name`, `dialect` and `connectionString` is converted once when this version loads: a stored connection named after `name` (default `main`; `-2`, `-3` on a clash; an existing stored connection with the same connection string is reused) holds the connection string (the vault keeps the secret), `connection` is set to it, and the old keys are removed. A SQLite file stays the same file (a relative one is made absolute against the plugin data folder). If that fails, the old settings stay stored and the plugin keeps using them for that run; the next start tries again. Options in code under the old keys (`addPlugin(entry, { connectionString, dialect })`) keep working: they become a code connection and a deprecation warning is logged. A host that loads the plugin before the connections service exists gets the old three settings and the single database as before.
The plugin store reads these settings from `qodalis.config` of the package.json (`npm run sync:plugin-config`).

## Install in code

The same entry and settings: `builder.addPlugin(entry, options)` runs it with the plugins installed at runtime, in
load order. Options of a setting's key are its defaults (origin `code` on the Config page and in `config get`); a
saved setting overrides them at the next start. Read from code only: `configure(builder)` (the host's own databases and migration sources on the same plugin) and `auditStore`.

```ts
import { databasesPluginEntry } from '@qodalis/cli-server-plugin-databases';

const cli = createCliServer({
    configure: (builder) => builder.addPlugin(databasesPluginEntry, { applyOnStartup: true }),
});
await cli.serverPlugins.ready(); // before listening
```

The builder API above (`mountPlugin`) keeps working; it does not expose the settings.

## Health

Every database is listed in the server's health list at start as `databases:<name>` (name `Database: <name>`, description the dialect): `unknown` until a session was opened on it, `ok` after one was (by anything that uses the connection, the other plugins' stores included), `failing` when opening one failed (a query that fails inside a session does not count). The connection is watched from the moment the database is added.
