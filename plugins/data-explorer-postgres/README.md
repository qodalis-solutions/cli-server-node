# @qodalis/cli-server-plugin-data-explorer-postgres

PostgreSQL data explorer provider for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Connects to a PostgreSQL database and gives the data explorer's workbench everything it asks of a source: queries, several statements at once, the table tree with schemas, describe, browse, count, explain, cancel and export.

## Install

```bash
npm install @qodalis/cli-server-plugin-data-explorer-postgres
```

## Quick Start

```typescript
import {
    DataExplorerBuilder,
    createDataExplorerController,
    DataExplorerExecutor,
} from '@qodalis/cli-server-plugin-data-explorer';
import { PostgresDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-postgres';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';

const deBuilder = new DataExplorerBuilder()
    .addProvider(
        new PostgresDataExplorerProvider({
            connectionString: 'postgresql://user:password@localhost:5432/mydb',
        }),
        {
            name: 'postgres',
            description: 'PostgreSQL database',
            language: DataExplorerLanguage.Sql,
            defaultOutputFormat: DataExplorerOutputFormat.Table,
        },
    );

const executor = new DataExplorerExecutor(deBuilder.registry);
app.use('/api/v1/qcli/data-explorer', createDataExplorerController(deBuilder.registry, executor));
```

## Source type and connections

As a server plugin it registers the source type `postgres` and a connection tester for `postgres` connections, and has no settings of its own. A source is made in the
Console (Data explorer, Sources) or with `data sources add <name> --connection <connection>` and names a **connection** (Connections page, `connections add`), which
holds the address and the credential; the source holds neither (read-only unless `--read-write`, `--max-rows`, `--timeout`). `data sources types|list|set|rm` manage them
and `POST /api/qcli/data-explorer/admin/sources` is the same API (permission `data:admin`).

The one source the older settings of this plugin described (PostgreSQL) is converted once, at the first start, into a connection and a stored source of the same name. Options given in
code (`builder.addPlugin(entry, { ... })`) still work: they become a connection of origin `code` and a read-only source of origin `code`, with a deprecation warning; declare a
connection with `builder.addConnection(...)` instead. A server without the connections service keeps reading the old settings as before.

## Configuration

| Option | Type | Description |
|---|---|---|
| `connectionString` | `string` | PostgreSQL connection URI |

## Workbench

Besides queries, the provider gives the data explorer's workbench what it asks of a source. Nothing here was run against a real PostgreSQL in this repository's tests: the `pg` driver is faked.

| Capability | Value |
|---|---|
| kind, terms | relational, table / column, namespace `schema` |
| objects | tables, views, materialized views, foreign tables and partitioned tables of every schema the account can use (`pg_catalog`, `information_schema`, `pg_toast*` and `pg_temp*` left out), from one catalog query |
| describe | columns (the database's type text such as `numeric(10,2)`, identity and generated marked), primary, unique and foreign keys, indexes with their access method, the planner's row estimate, table, index and total size, comment, view definition |
| browse | by page (`LIMIT $1 OFFSET $2`), one sort field |
| count | exact, or the planner's estimate (`estimated: true`) when the count does not finish in half the timeout |
| explain | yes, a tree from `EXPLAIN (FORMAT JSON)` (never ANALYZE: the statement is not run) |
| several statements | yes, one connection and one transaction |
| parameters | yes (`@name`, sent as `$1`...) |
| cancel | `database` |

The namespace term makes the Console group the objects by schema; the data explorer derives it from the `postgres` dialect, and a `terms` option of the source overrides it.

### Namespaces

A table of the `public` schema keeps its bare name (`orders`); a table of another schema is named `schema.table` (`sales.orders`). Every object carries `namespace`. The provider quotes the schema and the table separately (`"sales"."orders"`, a quote inside a name doubled) and binds both as parameters in every catalog query; a name a client sends is only used after the server resolved it against this listing.

### Cancel and timeouts

Cancel is `database`. When a request is cancelled or times out, the provider sends `SELECT pg_cancel_backend($1)` with the running connection's process id on a second short-lived connection, closes the first connection and answers at once. A failing cancel is ignored. The source's timeout is also set as the database's own `statement_timeout` (through `set_config`, inside the transaction), so PostgreSQL stops the work even if the server process does not.

### Batches and transactions

`executeBatchAsync` runs the statements in order on one connection: in `BEGIN READ ONLY` that is rolled back for a read-only source, in one `BEGIN` ... `COMMIT` for a writable one (a failing statement rolls everything back; a statement that cannot run in a transaction, such as `VACUUM`, cannot be part of a script). The first failure throws an error naming the statement's number and carrying `results`, the sets that completed.

"Read-only" is the database's own `BEGIN READ ONLY` transaction plus the policy's checks of the text, and neither is a promise: functions outside the transaction (`pg_sleep`, advisory locks, `dblink`, `lo_*`, `set_config` on a pooled connection, sequence steps with `nextval`) are refused by name from a list, and a list misses what extensions add. The checks are a best effort over text. **When the data matters, connect with a role that has `SELECT` only on what the source is for.**

### Row cap and export

A query is read through a server-side cursor (`DECLARE ... NO SCROLL CURSOR FOR <statement>`, then `FETCH FORWARD <maxRows + 1>`) so at most `maxRows + 1` rows leave the database; an export fetches 500 rows at a time and asks for the next chunk only after the receiver finished the last. Statements a cursor cannot wrap (writes, `EXPLAIN`, `SHOW`, and on a writable source `WITH` and `SELECT ... INTO`) run through the extended protocol with a row limit on each `Execute` (a capped portal): the read stops once `maxRows + 1` rows came, so the server never holds more than that in the answer, and a data-modifying statement has finished its effects when its first page arrives. Values are bound as `$n`; a numeric parameter sent as a string with `parameterTypes` is bound as `$n::int8` or `$n::numeric`. Rows are arrays with `columns` (two columns may share a name) and `columnTypes` (`int4`, `int8`, `numeric`, `text`, `timestamptz`, `jsonb`, ...; `oid:<n>` for a type the provider does not name).

### Numeric precision

`int8` beyond 2^53 and `numeric` (any precision, `NaN`, `Infinity` and `-Infinity` too) arrive as exact text, `interval` as PostgreSQL's own text (`1 day 02:00:00`), `timetz` as `03:04:05+02`, `date` as `YYYY-MM-DD`, `infinity` and `-infinity` of a date or timestamp as that text, `bytea` as `Buffer`; the server turns them into JSON (integers beyond 2^53 and decimals stay strings, named by `columnTypes`). The Python and .NET servers give the same values.

### Needs

The catalog queries use `pg_index.indnkeyatts` and `pg_attribute.attgenerated`, so PostgreSQL 12 or later.

### Relations and access

`GET /relations` reads three catalog queries with the schema bound as a parameter: tables and columns (`pg_class`, `pg_attribute`),
primary and unique constraints and foreign keys with both column lists in constraint order and their `ON DELETE` and `ON UPDATE` rules (`pg_constraint`).
`GET /access` reads the role (`current_user`, the `pg_roles` attributes), its memberships through `pg_auth_members`, the effective privilege of every table and view of the non-system
schemas with `has_table_privilege` (also the ones it cannot use, so the summary counts them) and the ACL entries that apply to it, each in its own read-only transaction.
`read` is `all`, `some` or `none` by `select`, `write` by `insert`, `update` and `delete` (`all` when every table has the three), `ddl` is `yes` for a superuser or with `CREATE` on the database or on a non-system schema,
`admin` is `yes` for a superuser or a role with `CREATEROLE`, `REPLICATION` or `BYPASSRLS`. A schema without `USAGE` counts as no privilege. `grants` are `GRANT` statements made from the ACL entries.

## Features

- Reports its `dialect` (`postgres`) in the data explorer's source list.
- Named parameters: `@name` in a query is bound from the request's `parameters` (sent as `$1, $2, ...`). An array expands to a list for `IN (@ids)`, an empty one to `NULL`; a missing name fails with `errorCode: "missing_parameter"`; `@@` stays. Without parameters the query runs as written.
- Execute any SQL query and receive tabular results.
- Schema introspection lists the tables and views of every schema the account can use, with column names, data types, nullability and the real primary key (see Workbench).

## Dependencies

- `pg`

## Terminal commands

None of its own: the provider is queried through the [data explorer plugin](../data-explorer/README.md#terminal-commands)
(`data-explorer` in the web CLI).

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install data-explorer-postgres`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) adds one PostgreSQL source to the data explorer from its settings.

| Setting | Type | Default | |
|---|---|---|---|
| `name` | string | `postgres` | The source name in the data explorer |
| `description` | string | the engine name |  |
| `connectionString` | secret | — | `postgres://user:password@host:5432/database` |
| `readOnly` | boolean | `true` | Queries may only read |
| `timeoutMs` | number | `30000` | 1000-600000 |
| `maxRows` | number | `1000` | 1-100000 |

Every setting needs a restart. Set them with `config set data-explorer-postgres.settings.<key> <value>` or the Config page, then restart: until
the connection is set the plugin is `needs-configuration` (no source added, listed with its `missing` settings). The connection is a `secret` setting: kept by the
server's config store, never returned by the API (`isSet` only). The database driver comes with the package.

## License

MIT
