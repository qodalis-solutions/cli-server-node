# @qodalis/cli-server-plugin-data-explorer-sql

SQLite data explorer provider for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Connects to a SQLite database file and gives the data explorer's workbench everything it asks of a source: queries, several statements at once, the table tree, describe, browse, count, explain and export. PostgreSQL and MySQL have their own plugins.

## Install

```bash
npm install @qodalis/cli-server-plugin-data-explorer-sql
```

## Quick Start

```typescript
import {
    DataExplorerBuilder,
    createDataExplorerController,
    DataExplorerExecutor,
} from '@qodalis/cli-server-plugin-data-explorer';
import { SqlDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-sql';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';

const deBuilder = new DataExplorerBuilder()
    .addProvider(
        new SqlDataExplorerProvider({
            type: 'sqlite',
            filename: './data/mydb.sqlite',
        }),
        {
            name: 'sqlite',
            description: 'SQLite database',
            language: DataExplorerLanguage.Sql,
            defaultOutputFormat: DataExplorerOutputFormat.Table,
        },
    );

const executor = new DataExplorerExecutor(deBuilder.registry);
app.use('/api/v1/qcli/data-explorer', createDataExplorerController(deBuilder.registry, executor));
```

## Source type and connections

As a server plugin it registers the source type `sqlite` and a connection tester for `sqlite` connections, and has no settings of its own. A source is made in the
Console (Data explorer, Sources) or with `data sources add <name> --connection <connection>` and names a **connection** (Connections page, `connections add`), which
holds the address and the credential; the source holds neither (read-only unless `--read-write`, `--max-rows`, `--timeout`). `data sources types|list|set|rm` manage them
and `POST /api/qcli/data-explorer/admin/sources` is the same API (permission `data:admin`).

The one source the older settings of this plugin described (SQLite) is converted once, at the first start, into a connection and a stored source of the same name. Options given in
code (`builder.addPlugin(entry, { ... })`) still work: they become a connection of origin `code` and a read-only source of origin `code`, with a deprecation warning; declare a
connection with `builder.addConnection(...)` instead. A server without the connections service keeps reading the old settings as before.

## Configuration

| Option | Type | Default | Description |
|---|---|---|---|
| `type` | `'sqlite'` | Required | The engine. `'postgres'` and `'mysql'` are still accepted so an old settings file loads, but the plugin entry skips such a source with a warning that names the right plugin (`@qodalis/cli-server-plugin-data-explorer-postgres`, `@qodalis/cli-server-plugin-data-explorer-mysql`) and the server starts without it |
| `filename` | `string` | `':memory:'` | SQLite database file path |
| `connectionString` | `string` | -- | Ignored (kept so an old settings file loads) |

## Workbench support

| Capability | Value |
|---|---|
| kind, terms | relational, table / column |
| objects | tables and views, from the schema (`sqlite_*` internals left out) |
| describe | fields, indexes, foreign keys, row count, page count and size (`dbstat`, when compiled in), the `CREATE` statement |
| browse | by page, one sort field |
| count | yes, exact |
| explain | yes, a tree from `EXPLAIN QUERY PLAN` (the statement is never run) |
| several statements | yes, one transaction |
| parameters | yes (`@name`, `:name`, `$name`) |
| cancel | `request` |

### Cancel is `request`, not `database`

better-sqlite3 runs a statement as one synchronous native call, and nothing can interrupt it from JavaScript. When a request is cancelled or times out, the server stops waiting and answers at once; the statement itself is stopped by ending the worker thread that runs it (below). The other servers' SQLite providers interrupt the statement itself; the capability says `request` here so the Console tells the truth. This was tried again for the final review: `worker.terminate()` 300 ms into a long statement only returned after the native call finished (4.4 s), and better-sqlite3 has no interrupt, so the capability stays `request`. A numeric parameter sent as a string with `parameterTypes` is bound as a 64-bit integer when it is a whole number; a decimal stays text (SQLite has no exact decimal).

### The worker thread

Queries run in one `worker_threads` worker per provider (`sql-worker.ts`, compiled next to the provider), started with the first request and reused. Requests are queued and answered in order, so the server's event loop stays free and the timeout can fire. Aborting a request the worker is running terminates the worker; the next request starts a fresh one. When a worker cannot be started (for example the worker file is missing), the same code runs in the server's own thread with the same answers. `dispose()` ends the worker; the plugin entry calls it when the server shuts down.

### Batches and transactions

`executeBatchAsync` runs the statements in order on one connection inside one transaction. A read-only source rolls it back at the end; a writable one commits it unless a statement failed, in which case everything is rolled back. A failing statement throws an error that names its number and carries `results`, the sets of the statements that completed.

"Read-only" is SQLite's `query_only` plus the policy's checks of the text; `ATTACH`, `load_extension`, `readfile` and `writefile` are refused by name from a list, and the checks are a best effort over text. **When the data matters, open the file with a read-only connection (`mode=ro`) or give the process no write permission on it.**

### Row cap, big integers and blobs

Rows are read with an iterator and reading stops at `maxRows + 1`, so the server can flag a cut result without the table being read. Rows are arrays with `columns` (two columns may share a name) and `columnTypes` (the declared type, lower case, for a plain table column). Integers are read as BigInt, so a value beyond 2^53 survives (the server sends it as a string); a blob arrives as bytes (the server sends `{ "$binary": ..., "size": n }`). A write answers no rows and `affectedRows`.

### Relations and access

`GET /relations` reads the relations with three queries (tables and columns, unique indexes, foreign keys), each a table-valued
pragma joined to `sqlite_master`; SQLite names no foreign key, so a relation has no `name`, and a key written without a target column points at the parent's primary key.
`GET /access` reports the file, because SQLite has no accounts: `account.name` is the file's name (`:memory:` for a memory database),
`read` is `all`, `write` is `all` when the file is writable on disk and `none` when it is not, `ddl` is `yes` exactly when it is writable, `admin` is `no`, and there are no `grants`.
The source's own `readOnly` shows separately as `readOnlySource`.

## Features

- Reports its `dialect` (`sqlite`) in the data explorer's source list.
- Named parameters: `@name` in a query is bound from the request's `parameters` (an array expands to a list for `IN (@ids)`, an empty one to `NULL`; a missing name fails with `errorCode: "missing_parameter"`). `:name` and `$name` keep working; without parameters the query runs as written.
- Execute any SQL query (both read and write statements) on a writable source; a read-only source (`query_only`, and the read-only flag of the file) refuses every write.
- Every name the provider puts in a query (browse, count, describe) goes through one quoting function and every value is bound; the object must exist in the database.

## Dependencies

- `better-sqlite3`

## Terminal commands

None of its own: the provider is queried through the [data explorer plugin](../data-explorer/README.md#terminal-commands)
(`data-explorer` in the web CLI).

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install data-explorer-sql`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) adds one SQLite source to the data explorer from its settings.

| Setting | Type | Default | |
|---|---|---|---|
| `name` | string | `sql` | The source name in the data explorer |
| `description` | string | `SQLite database` |  |
| `type` | enum | `sqlite` | `sqlite` only (a `postgres` or `mysql` value from an old file is skipped with a warning) |
| `filename` | string | `data.db` | SQLite; relative to `<dataDir>/plugin-data/data-explorer-sql` |
| `connectionString` | secret | -- | Ignored |
| `readOnly` | boolean | `true` | Queries may only read |
| `timeoutMs` | number | `30000` | 1000-600000 |
| `maxRows` | number | `1000` | 1-100000 |

Every setting needs a restart. With `sqlite` (the default) the source is added at once on a file of the plugin's data
directory.

## License

MIT
