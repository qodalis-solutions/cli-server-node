# @qodalis/cli-server-plugin-data-explorer-mysql

MySQL data explorer provider for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Connects to a MySQL database and gives the data explorer's workbench everything it asks of a source: queries, several statements at once, the table tree, describe, browse, count, explain, cancel and export.

## Install

```bash
npm install @qodalis/cli-server-plugin-data-explorer-mysql
```

## Quick Start

```typescript
import {
    DataExplorerBuilder,
    createDataExplorerController,
    DataExplorerExecutor,
} from '@qodalis/cli-server-plugin-data-explorer';
import { MysqlDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-mysql';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';

const deBuilder = new DataExplorerBuilder()
    .addProvider(
        new MysqlDataExplorerProvider({
            connectionString: 'mysql://root:password@localhost:3306/mydb',
        }),
        {
            name: 'mysql',
            description: 'MySQL database',
            language: DataExplorerLanguage.Sql,
            defaultOutputFormat: DataExplorerOutputFormat.Table,
        },
    );

const executor = new DataExplorerExecutor(deBuilder.registry);
app.use('/api/v1/qcli/data-explorer', createDataExplorerController(deBuilder.registry, executor));
```

## Source type and connections

As a server plugin it registers the source type `mysql` and a connection tester for `mysql` connections, and has no settings of its own. A source is made in the
Console (Data explorer, Sources) or with `data sources add <name> --connection <connection>` and names a **connection** (Connections page, `connections add`), which
holds the address and the credential; the source holds neither (read-only unless `--read-write`, `--max-rows`, `--timeout`). `data sources types|list|set|rm` manage them
and `POST /api/qcli/data-explorer/admin/sources` is the same API (permission `data:admin`).

The one source the older settings of this plugin described (MySQL) is converted once, at the first start, into a connection and a stored source of the same name. Options given in
code (`builder.addPlugin(entry, { ... })`) still work: they become a connection of origin `code` and a read-only source of origin `code`, with a deprecation warning; declare a
connection with `builder.addConnection(...)` instead. A server without the connections service keeps reading the old settings as before.

## Configuration

| Option | Type | Description |
|---|---|---|
| `connectionString` | `string` | MySQL connection URI |

## Workbench

Besides queries, the provider gives the data explorer's workbench what it asks of a source. Nothing here was run against a real MySQL or MariaDB in this repository's tests: the `mysql2` driver is faked.

| Capability | Value |
|---|---|
| kind, terms | relational, table / column |
| objects | the tables and views of the connection's current database (MySQL has no schemas inside a database, so names are bare and carry no namespace), from one catalog query |
| describe | columns (the database's type text such as `varchar(120)`, `auto_increment` and generated marked), primary, unique and foreign keys, indexes with their type, engine, collation, the engine's row estimate, data and index size, comment, view definition |
| browse | by page (`LIMIT ? OFFSET ?`), one sort field |
| count | exact, or the engine's estimate (`estimated: true`) when the count does not finish in half the timeout |
| explain | yes, a tree from `EXPLAIN FORMAT=JSON` (never ANALYZE: the statement is not run); a shape it does not know (MariaDB's) is answered as the JSON text |
| several statements | yes, one connection and one transaction |
| parameters | yes (`@name`, sent as `?` in a prepared statement) |
| cancel | `database` |

### Cancel and timeouts

Cancel is `database`. When a request is cancelled or times out, the provider runs `KILL QUERY <thread id>` on a second short-lived connection (`KILL` takes no parameter, so the thread id, an integer taken from the driver, is checked first and formatted into the text: the only value that is not bound), drops the first connection and answers at once. A failing kill is ignored. The source's timeout is also set as the session's `MAX_EXECUTION_TIME` (MariaDB: `max_statement_time`), which MySQL applies to SELECT statements.

### Batches and transactions

`executeBatchAsync` runs the statements in order on one connection: in `START TRANSACTION READ ONLY` that is rolled back for a read-only source (the session is set `READ ONLY` first: found against a real MySQL, a DDL statement ends a read-only transaction by an implicit commit and the session then wrote), in one transaction committed at the end for a writable one (a failing statement rolls everything back). A DDL statement in a writable script commits what came before it, as MySQL always does. The first failure throws an error naming the statement's number and carrying `results`, the sets that completed; the statements after it are reported as not run. A numeric parameter sent as a string with `parameterTypes` is bound as `CAST(? AS SIGNED)` or `CAST(? AS DECIMAL(65,s))`, because MySQL compares a string with a number as floating point.

"Read-only" is the database's own `READ ONLY` transaction plus the policy's checks of the text, and neither is a promise: statements that end a transaction by an implicit commit (DDL), `SLEEP`, `GET_LOCK`, `SELECT ... INTO OUTFILE` and `LOAD_FILE` act outside it, and the checks are a best effort over text. **When the data matters, connect with an account that has `SELECT` only on what the source is for.**

### Row cap and export

A query is a prepared statement whose rows are read as a stream; after `maxRows + 1` rows the stream is destroyed and the connection is dropped (not ended), which stops the statement on the server. An export reads the same stream in chunks of 500 rows, pausing it while the receiver works. Rows are arrays with `columns` (two columns may share a name) and `columnTypes` (`int`, `bigint unsigned`, `decimal`, `varchar`, `json`, ...). A write answers no rows and `affectedRows`. Browse and count use the text protocol (`query`) with the page size and offset passed as values, because a prepared statement refuses a number as `LIMIT` on newer servers.

### Numeric precision

The connection is opened with `supportBigNumbers: true` and `decimalNumbers: false`: `BIGINT` beyond 2^53 and every `DECIMAL` arrive as strings (smaller `BIGINT` values as numbers), so nothing loses precision; the server sends them as strings with `columnTypes` naming the type.

### Relations and access

`GET /relations` reads three catalog queries of the current database (tables and columns, the columns of every index for the primary and single-column unique keys, foreign keys with their `DELETE_RULE` and `UPDATE_RULE`);
a table of another database is named `database.table`. `GET /access` reads `CURRENT_USER()` (the account that matched, split into name and host) and `SHOW GRANTS`
(and, when the account holds roles, `SHOW GRANTS FOR CURRENT_USER() USING` them) and parses the statements: the effective privileges of a table are the union of the global, the database
and the table grants, a column grant counts for nothing, and `WITH GRANT OPTION` shows as the verb `grant option`. MySQL shows an account only the tables it may use, so the summary reasons with the scope of the grants:
`read` is `all` with `SELECT` on `*.*` or on the database, `some` with it on tables only, else `none`; `write` is `all` with insert, update and delete globally or on the database, `some` with any write privilege anywhere;
`ddl` is `yes` with `CREATE`, `ALTER` or `DROP` that applies; `admin` is `yes` with `ALL PRIVILEGES` or `SUPER`, `CREATE USER`, `SHUTDOWN`, `FILE`, `PROCESS`, `RELOAD`, `GRANT OPTION` or an `..._ADMIN` privilege on `*.*`.
`ALL PRIVILEGES` (or, as MySQL 8 spells it, the static privileges with `SUPER` and `WITH GRANT OPTION` on `*.*`) is a superuser. `grants` are the `SHOW GRANTS` lines.

## Features

- Reports its `dialect` (`mysql`) in the data explorer's source list.
- Named parameters: `@name` in a query is bound from the request's `parameters` (sent as `?`, values repeated per occurrence). An array expands to a list for `IN (@ids)`, an empty one to `NULL`; a missing name fails with `errorCode: "missing_parameter"`; `@@` stays. Without parameters the query runs as written.
- Execute any SQL query and receive tabular results.
- Schema introspection lists the tables and views of the current database with column names, full type text, nullability and the real primary key (see Workbench).

## Dependencies

- `mysql2`

## Terminal commands

None of its own: the provider is queried through the [data explorer plugin](../data-explorer/README.md#terminal-commands)
(`data-explorer` in the web CLI).

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install data-explorer-mysql`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) adds one MySQL source to the data explorer from its settings.

| Setting | Type | Default | |
|---|---|---|---|
| `name` | string | `mysql` | The source name in the data explorer |
| `description` | string | the engine name |  |
| `connectionString` | secret | — | `mysql://user:password@host:3306/database` |
| `readOnly` | boolean | `true` | Queries may only read |
| `timeoutMs` | number | `30000` | 1000-600000 |
| `maxRows` | number | `1000` | 1-100000 |

Every setting needs a restart. Set them with `config set data-explorer-mysql.settings.<key> <value>` or the Config page, then restart: until
the connection is set the plugin is `needs-configuration` (no source added, listed with its `missing` settings). The connection is a `secret` setting: kept by the
server's config store, never returned by the API (`isSet` only). The database driver comes with the package.

## License

MIT
