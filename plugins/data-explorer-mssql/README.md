# @qodalis/cli-server-plugin-data-explorer-mssql

Microsoft SQL Server data explorer provider for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Connects to a SQL Server instance and gives the data explorer's workbench everything it asks of a source: queries, several statements at once, the table tree with schemas, describe, browse, count, explain, cancel and export.

## Install

```bash
npm install @qodalis/cli-server-plugin-data-explorer-mssql
```

## Quick Start

```typescript
import {
    DataExplorerBuilder,
    createDataExplorerController,
    DataExplorerExecutor,
} from '@qodalis/cli-server-plugin-data-explorer';
import { MssqlDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-mssql';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';

const deBuilder = new DataExplorerBuilder()
    .addProvider(
        new MssqlDataExplorerProvider({
            connectionString: 'Server=localhost;Database=mydb;User Id=sa;Password=secret;',
        }),
        {
            name: 'mssql',
            description: 'SQL Server database',
            language: DataExplorerLanguage.Sql,
            defaultOutputFormat: DataExplorerOutputFormat.Table,
        },
    );

const executor = new DataExplorerExecutor(deBuilder.registry);
app.use('/api/v1/qcli/data-explorer', createDataExplorerController(deBuilder.registry, executor));
```

## Source type and connections

As a server plugin it registers the source type `mssql` and a connection tester for `mssql` connections, and has no settings of its own. A source is made in the
Console (Data explorer, Sources) or with `data sources add <name> --connection <connection>` and names a **connection** (Connections page, `connections add`), which
holds the address and the credential; the source holds neither (read-only unless `--read-write`, `--max-rows`, `--timeout`). `data sources types|list|set|rm` manage them
and `POST /api/qcli/data-explorer/admin/sources` is the same API (permission `data:admin`).

The one source the older settings of this plugin described (SQL Server) is converted once, at the first start, into a connection and a stored source of the same name. Options given in
code (`builder.addPlugin(entry, { ... })`) still work: they become a connection of origin `code` and a read-only source of origin `code`, with a deprecation warning; declare a
connection with `builder.addConnection(...)` instead. A server without the connections service keeps reading the old settings as before.

## Configuration

| Option | Type | Description |
|---|---|---|
| `connectionString` | `string` | SQL Server connection string |

## Workbench

Besides queries, the provider gives the data explorer's workbench what it asks of a source. It was run against a real SQL Server (Azure SQL Edge 15.0, the SQL Server 2019 engine, in a container) by `src/__tests__/integration/data-explorer-real-mssql.test.ts` (48 tests, set `DX_IT_MSSQL`; it creates only `it_*` objects and drops them), next to the unit tests with a faked driver. The live server found three defects, fixed: the explain plan was empty (`SET SHOWPLAN_XML ON` went through `sp_executesql`; the statement and the `SET` are plain batches now, with the statement's `@names` declared in front), a `date` came out as a datetime (it is `YYYY-MM-DD` now), and the access report's grants were flooded with `public` grants on system objects. Not tested: other SQL Server versions, Azure SQL, Windows authentication and CLR types. What stays inexact: the driver reads `decimal`, `numeric`, `money` and `smallmoney` as JavaScript numbers, so a free query is exact only up to 15 significant digits (browse casts them to text and is exact; cast the column in your query for more).

| Capability | Value |
|---|---|
| kind, terms | relational, table / column, namespace `schema` |
| objects | tables and views of every schema the account can see (`sys`, `INFORMATION_SCHEMA`, `guest` and the fixed `db_*` role schemas left out), from one catalog query; the primary key is `sys.indexes.is_primary_key`, not the identity column |
| describe | columns (`varchar(120)`, `nvarchar(max)`, `numeric(10,2)`; identity and computed marked), primary, unique and foreign keys, indexes (clustered, nonclustered, ...), row count and data and index size from `sys.dm_db_partition_stats` (left out when the account may not read it), the `MS_Description` comment, view definition |
| browse | by page (`ORDER BY ... OFFSET @p1 ROWS FETCH NEXT @p2 ROWS ONLY`), one sort field |
| count | exact (`COUNT_BIG`), or the catalog's estimate (`estimated: true`) when the count does not finish in half the timeout |
| explain | yes, a tree from the showplan XML (the statement is not run) |
| several statements | yes, one connection and one transaction; every recordset of a batch is a result set |
| parameters | yes (`@name` passed as request inputs) |
| cancel | `database` |

The namespace term makes the Console group the objects by schema; the data explorer derives it from the `mssql` dialect, and a `terms` option of the source overrides it.

### Namespaces

A table of the `dbo` schema keeps its bare name (`Orders`); a table of another schema is named `schema.table` (`sales.Orders`). Every object carries `namespace`. The provider quotes the schema and the table separately (`[sales].[Orders]`, a closing bracket inside a name doubled) and binds both as parameters in every catalog query.

### Connections, cancel and timeouts

Each request opens a pool of one of its own (`new ConnectionPool(config)` with `max: 1`, never the driver's shared global pool, which concurrent requests would close under each other) and closes it at the end. Cancel is `database`: when a request is cancelled or times out, the provider calls `request.cancel()` (the attention signal) and closes the pool, waiting at most five seconds for it. A failing cancel is ignored. The source's timeout is also the pool's `requestTimeout` (the driver's default is 15 seconds), so a statement is stopped by the driver at the source's timeout.

### Batches and transactions

SQL Server has no read-only transaction, so a read-only source runs in a transaction that is always rolled back; a writable script runs in one transaction committed at the end (a failing statement rolls everything back). Each statement of a script is sent as its own batch; every recordset of the batch becomes a result set (with `statement` set to the batch text), and a batch with no recordset gives one set with `affectedRows` (the sum of the rows affected). For a single statement the first recordset is the result and all of them are in `results`. The first failure throws an error naming the statement's number and carrying `results`; the statements after it are reported as not run. Hitting the row cap never skips later statements: only a lone `SELECT` is cancelled at the cap, anything else is read on and the rows past the cap are dropped (flagged `truncated`), so the rest of the batch still runs. "Read-only" is a transaction that is rolled back, and that does not undo everything: `SHUTDOWN`, `KILL`, `DBCC`, `RECONFIGURE`, `BACKUP` and `RESTORE` are not transactional, sequence steps and identity values survive, effects outside the database survive, and a `COMMIT` that slips through the text checks ends the transaction, so everything after it is committed (SQL Server runs a statement after another with no `;`: `SELECT 1 x COMMIT` and `SELECT 1 SHUTDOWN` both run; verified on a live server). The policy refuses these with T-SQL's own rules (every reserved statement word after the first word makes a text a write, no name exceptions; see the data explorer README, "How the SQL checks read a text"), but it is a best effort over text. **Give a read-only source a login that is only in `db_datareader`, and `DENY` on what must stay hidden:** that, not the transaction and not the checks, is what keeps the data safe.

### Explain

`SET SHOWPLAN_XML ON`, the statement and `SET SHOWPLAN_XML OFF` are three batches on one connection (the server answers the plan instead of running the statement). A small reader turns the `RelOp` elements into nodes: label from `PhysicalOp` (and `LogicalOp` when different), cost from `EstimatedTotalSubtreeCost`, rows from `EstimateRows`, detail the table and index of the operator's `Object`. The XML is in `raw`; a plan with no `RelOp` is answered as text.

### Row cap and export

A query is streamed (`request.stream = true`): when the text is a lone `SELECT`, the request is cancelled after `maxRows + 1` rows and the rest is dropped. Any other batch (`INSERT`, `EXEC`, several statements) is read to its end and the rows past the cap are dropped, so a later statement is never skipped: memory is bounded, the server's work is not. A statement that did not run because an earlier one failed is reported in the answer as not run. An export reads the first recordset in chunks of 500 rows, pausing the request while the receiver works. Rows are arrays (`arrayRowMode`) with `columns` (two columns may share a name) and `columnTypes` (`int`, `nvarchar(50)`, `varchar(max)`, `decimal(10,2)`, ...).

### Time and uniqueidentifier

`time` is the text `HH:mm:ss` with the fraction up to 100 ns and its trailing zeros trimmed (`03:04:05.1234567`, `03:04:05.5`, `03:04:05`), and `uniqueidentifier` is lower case with dashes (the driver writes it in upper case); the Python and .NET servers write the same. Python keeps microseconds (the driver's precision).

### Numeric precision

`bigint` arrives as a string (the driver's default, kept), so a value beyond 2^53 survives. `decimal`, `numeric`, `money` and `smallmoney` are read by the driver as JavaScript numbers, and it has no option to read them as text. So the browse SQL the provider writes casts them in the query (`CAST(... AS varchar(64))`, `CONVERT(varchar(40), ..., 2)` for money) and they arrive exact, as strings. For a query you write, the provider turns the number into text with the column's scale (exact up to 15 significant digits) and adds a notice when a column may have lost digits: cast such a column in your query (`CAST(price AS varchar(40))`) to get every digit. A numeric parameter sent as a string with `parameterTypes` is cast on the server (`CAST(@p AS bigint)`, `decimal(38,s)`), because the driver would send a decimal parameter through `parseFloat`.

### Relations and access

`GET /relations` reads three catalog queries with the schema bound (tables and columns, primary and unique indexes, foreign keys with `delete_referential_action_desc` and `update_referential_action_desc`).
`GET /access` reads `SUSER_SNAME()`, `USER_NAME()`, `IS_SRVROLEMEMBER('sysadmin')`, `IS_MEMBER('db_owner')`, `fn_my_permissions(NULL, 'DATABASE')`, the database roles, `HAS_PERMS_BY_NAME` for every table and view (also the ones
it cannot use) and `sys.database_permissions`. `read` is `all`, `some` or `none` by `SELECT`, `write` by `INSERT`, `UPDATE` and `DELETE`; a sysadmin or `db_owner` is `all` even with no table;
`ddl` is `yes` for a sysadmin or `db_owner`, with a database permission to create or alter objects (`CREATE TABLE`, `CREATE VIEW`, `ALTER ANY SCHEMA`, `ALTER`, `CONTROL`) or with `ALTER` or `CONTROL` on a table;
`admin` is `yes` for a sysadmin or `db_owner` or with `CONTROL`, `ALTER ANY USER`, `ALTER ANY ROLE` or `TAKE OWNERSHIP` on the database. `grants` are `GRANT` and `DENY` statements made from the permission rows.

## Features

- Reports its `dialect` (`mssql`) in the data explorer's source list.
- Named parameters: `@name` in a query is bound from the request's `parameters` (kept as `@name` and passed by name (`request.input`; an array becomes `@ids_0, @ids_1, ...`)). An array expands to a list for `IN (@ids)`, an empty one to `NULL`; a missing name fails with `errorCode: "missing_parameter"`; `@@` stays. Without parameters the query runs as written.
- Execute any T-SQL query and receive tabular results.
- Schema introspection lists the tables and views of every schema the account can see, with column names, full type text, nullability and the real primary key (see Workbench).

## Dependencies

- `mssql`

## Terminal commands

None of its own: the provider is queried through the [data explorer plugin](../data-explorer/README.md#terminal-commands)
(`data-explorer` in the web CLI).

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install data-explorer-mssql`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) adds one SQL Server source to the data explorer from its settings.

| Setting | Type | Default | |
|---|---|---|---|
| `name` | string | `mssql` | The source name in the data explorer |
| `description` | string | the engine name |  |
| `connectionString` | secret | — | `Server=host;Database=db;User Id=user;Password=...;` |
| `readOnly` | boolean | `true` | Queries may only read |
| `timeoutMs` | number | `30000` | 1000-600000 |
| `maxRows` | number | `1000` | 1-100000 |

Every setting needs a restart. Set them with `config set data-explorer-mssql.settings.<key> <value>` or the Config page, then restart: until
the connection is set the plugin is `needs-configuration` (no source added, listed with its `missing` settings). The connection is a `secret` setting: kept by the
server's config store, never returned by the API (`isSet` only). The database driver comes with the package.

## License

MIT
