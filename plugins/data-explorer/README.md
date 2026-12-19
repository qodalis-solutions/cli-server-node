# @qodalis/cli-server-plugin-data-explorer

Data explorer plugin for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Provides a REST API for querying and browsing data sources through pluggable provider backends. Handles provider registration, query execution with timeout enforcement, and row-limit truncation.

## Install

```bash
npm install @qodalis/cli-server-plugin-data-explorer
```

## Quick Start

```typescript
import { createCliServer } from '@qodalis/cli-server-node';
import {
    DataExplorerBuilder,
    createDataExplorerController,
    DataExplorerExecutor,
} from '@qodalis/cli-server-plugin-data-explorer';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';

const { app } = createCliServer({});

const deBuilder = new DataExplorerBuilder()
    .addProvider(myProvider, {
        name: 'my-source',
        description: 'My data source',
        language: DataExplorerLanguage.Sql,
        defaultOutputFormat: DataExplorerOutputFormat.Table,
        timeout: 30000,
        maxRows: 1000,
    });

const executor = new DataExplorerExecutor(deBuilder.registry);
const controller = createDataExplorerController(deBuilder.registry, executor);

app.use('/api/v1/qcli/data-explorer', controller);
```

## REST API

All endpoints are mounted at the path you choose (typically `/api/v1/qcli/data-explorer`).

| Method | Endpoint | Description |
|---|---|---|
| GET | `/sources` | The sources the caller may use, with language, `dialect` (SQL sources: `postgres`, `mssql`, `mysql`, `sqlite`), output format, templates, `readOnly` and `canExport` |
| GET | `/schema?source=<name>` | A source's schema: allowed tables only, without dropped columns (403 without the source's permissions) |
| POST | `/execute` | Execute a query against a named source (403 without the source's permissions, 429 over its rate limit) |

### Execute Request Body

```json
{
    "source": "my-source",
    "query": "SELECT * FROM users LIMIT 10",
    "parameters": {}
}
```

A SQL query can use named parameters: `"query": "SELECT * FROM orders WHERE region IN (@regions) AND placed >= @from"`, `"parameters": { "regions": ["north", "south"], "from": "2026-12-01" }`. `@name` outside strings, quoted names and comments is bound as a value (never pasted into the text); an array expands to a list (an empty one to `NULL`); a name without a value fails with `errorCode: "missing_parameter"`. The Postgres, SQL Server, MySQL and SQLite sources bind them; a query sent without `parameters` runs as written.

## Plugins: the `data-explorer` service

A plugin queries the sources through the service the server shares as `data-explorer` (`context.services.get('data-explorer')`, an `ICliDataExplorerService` of `@qodalis/cli-server-abstractions`). It exists from the start, whatever the plugin's load order, and reads the sources when called, so sources added later (the `SOURCE` phase) are seen.

```ts
const explorer = context.services.get<ICliDataExplorerService>('data-explorer')!;
explorer.sources();                       // [{ name, language, dialect?, readOnly: true, description }]
await explorer.schema('shop');            // allowed tables, without dropped columns (throws: unknown source, no schema support)
explorer.canQuery(caller, 'shop');        // the API's check: data:query and the source's requiredPermissions
const result = await explorer.execute({
    source: 'shop',
    query: 'SELECT region, SUM(amount) AS total FROM sales WHERE sold_at >= @from GROUP BY region',
    parameters: { from: '2026-12-01' },
    maxRows: 500,                         // lowers the source's cap, never raises it
    timeoutMs: 10_000,                    // lowers the source's timeout; `signal` aborts too
    caller,                               // permissions, rate limit and audit
    origin: 'reports',                    // in the audit entry's metadata
});
```

`execute` goes through the same executor as the API (permissions, rate limit, allowed objects, masked columns, row cap, audit) and is always read-only, whatever the source's own `readOnly`: a write answers `errorCode: "read_only"`. It never throws for a refused or failed query: see `success`, `error` and `errorCode`.

## Provider Options

| Option | Type | Default | Description |
|---|---|---|---|
| `name` | `string` | Required | Unique data source name |
| `description` | `string` | -- | Human-readable description |
| `language` | `DataExplorerLanguage` | Required | Query language (e.g. `sql`, `mongodb`, `redis`, `elasticsearch`) |
| `dialect` | `'postgres' \| 'mssql' \| 'mysql' \| 'sqlite'` | -- | The SQL dialect of a `sql` source (set by the Postgres, SQL Server, MySQL and SQLite plugins; listed in `/sources`) |
| `defaultOutputFormat` | `DataExplorerOutputFormat` | Required | Default output format (`table` or `json`) |
| `timeout` | `number` | `30000` | Query timeout in milliseconds |
| `maxRows` | `number` | -- | Maximum rows to return (excess rows are truncated) |
| `templates` | `array` | `[]` | Predefined query templates |
| `parameters` | `array` | `[]` | Configurable source parameters |
| `requiredPermissions` | `string[]` | -- | Permissions the caller needs besides `data:query`; other callers do not see the source (ignored on an open server) |
| `readOnly` | `boolean` | `true` | Only queries that read are accepted, and SQL providers run them in a read-only transaction. Set `false` for a source that must write |
| `allowedObjects` | `string[]` | all | Glob patterns of the tables, collections, Redis keys or indices the source shows and accepts |
| `maskColumns` | `string[]` | -- | Glob patterns of columns/fields whose values are shown as `***` |
| `dropColumns` | `string[]` | -- | Glob patterns of columns/fields removed from results and the schema |
| `audit` | `boolean` | `true` | Writes a `data_query` entry to the server's audit log for every execute |
| `rateLimit` | `{ maxQueries, windowSeconds }` | -- | Executes allowed per caller and window; more answer 429 |
| `exportPermissions` | `string[]` | -- | Permissions needed to export results (`canExport` in `/sources`; advisory) |
| `fixNameCase` | `boolean` | `true` | A read-only SQL query naming a table or column without quotes that exists only with other capitals runs again with the name quoted (`executedQuery` in the result) |

### Read-only sources

Sources are read-only unless they set `readOnly: false`. The server checks each query before the provider runs it:

- SQL: one statement starting with `SELECT`, `WITH`, `EXPLAIN`, `SHOW`, `DESCRIBE`, `VALUES` or `TABLE`, without write keywords (comments and strings ignored, as MySQL, Postgres, SQL Server and SQLite each read them: a query must pass under every reading). `COMMIT`, `ROLLBACK` and `DENY` count as writes (SQL Server runs statements without `;`), and a carriage return not followed by a newline is refused (`end lines with \n or \r\n`).
- MongoDB: `show collections` or `db.<collection>.find|findOne|countDocuments|estimatedDocumentCount|distinct|aggregate(...)` without `$out`/`$merge` (`\uXXXX` escapes decoded first).
- Redis: read commands only (`GET`, `HGETALL`, `LRANGE`, `KEYS`, `SCAN`, ...).
- Elasticsearch: `GET`/`HEAD`, or `POST` to `_search`, `_count`, `_msearch`, `_mget`, `_field_caps`, `_validate/query` with only index names before it (the path is cut at `?` and `#`).

The SQL providers also run the query in a read-only transaction (SQLite `query_only`, Postgres `BEGIN READ ONLY`, MySQL `START TRANSACTION READ ONLY`, SQL Server a transaction that is always rolled back).

`allowedObjects` and the read-only check are a convenience filter. Give the source a database account that can only read what staff may see: that account is the real boundary. `allowedObjects` reads every item of a SQL `FROM`/`USING` list, `db..table`, `DESCRIBE`/`EXPLAIN <table>` and CTE names only where they are in scope; MongoDB `$lookup`, `$graphLookup`, `$unionWith`, `$out` and `$merge` collections; Elasticsearch indices from the path (a body naming `index` or `_index` cannot be told); Redis keys split as the provider splits them. A query whose objects cannot be told is refused. The Postgres provider runs one statement per query (the extended protocol), on writable sources too.

### Masked columns

`maskColumns` and `dropColumns` match the column names of the result, so on SQL sources with either option a masked or dropped column may only be selected by its own name: as a plain item of the outer select list (`SELECT email`, `SELECT u.email, name`, `SELECT *`). Anything else is refused before the query runs with `errorCode: 'masked_column'` and `Masked column 'email' can only be selected by its own name`:

- an alias or a computation (`SELECT email AS e`, `upper(email)`, `email || ''`),
- a filter, sort or join on it (`WHERE email = ...`, `ORDER BY email`), a subquery or CTE that names it, `UNION`/`EXCEPT`/`INTERSECT`;
- a whole row used as a value (Postgres `SELECT u FROM users u`, `row_to_json(u)`): `'u' is a whole row and this source masks columns: select its columns by name`;
- a Unicode-escaped name (`U&"..."`).

A result that names a selected masked column under another name (SQL Server `FOR JSON`) is withheld with the same error. Other languages (MongoDB, Redis, Elasticsearch) mask by field name only; a string holding a JSON object or array (a JSON column, an Elasticsearch answer) is masked like a document. This is still a filter on the query text: keep data that must stay hidden out of the database account's reach (a view, column grants).

```typescript
builder.addDataExplorerProvider(provider, {
    name: 'billing',
    language: DataExplorerLanguage.Sql,
    defaultOutputFormat: DataExplorerOutputFormat.Table,
    requiredPermissions: ['data:billing'],
    allowedObjects: ['public.invoices', 'public.customers'],
    maskColumns: ['email', '*phone*'],
    dropColumns: ['password_hash'],
    rateLimit: { maxQueries: 30, windowSeconds: 60 },
    exportPermissions: ['data:export'],
});
```

## Available Providers

| Package | Database |
|---|---|
| `@qodalis/cli-server-plugin-data-explorer-sql` | SQLite |
| `@qodalis/cli-server-plugin-data-explorer-postgres` | PostgreSQL |
| `@qodalis/cli-server-plugin-data-explorer-mysql` | MySQL |
| `@qodalis/cli-server-plugin-data-explorer-mssql` | Microsoft SQL Server |
| `@qodalis/cli-server-plugin-data-explorer-mongo` | MongoDB |
| `@qodalis/cli-server-plugin-data-explorer-elasticsearch` | Elasticsearch |
| `@qodalis/cli-server-plugin-data-explorer-redis` | Redis |

## Console page

The Qodalis Console's Data explorer page is `@qodalis/console-module-data-explorer`, copied into this package at build
(`console/`, `npm run copy-console`: the sibling `qodalis-console/modules/data-explorer/dist`, else `cli-server-dashboard/modules/data-explorer/dist`,
else the npm package under its new or old name, `@qodalis/cli-dashboard-module-data-explorer`) and served at `/qcli/modules/data-explorer` (outside the API, so the Console loads it without a token); it shows for
users with `data:query`. The server registers it when a data explorer provider is added (it serves the data explorer API). `builder.setConsoleModuleDir('data-explorer', dir)` serves another build, `false` leaves the page out.

## Terminal commands

No server-side command: the web CLI plugin [`@qodalis/cli-data-explorer`](https://www.npmjs.com/package/@qodalis/cli-data-explorer)
opens a console on a source (`data-explorer [--server <name>]`, `data:query` on a protected server) with `\format`,
`\templates`, `\use`, `\schema`, `\history`, `\help` and `\quit`. With the MCP endpoint on, AI clients get the `data_*`
tools.

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install data-explorer`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into
`<dataDir>/server-plugins` and loads it at the next start ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)).
Its entry (`qodalis.entry`, `dist/plugin.js`) brings the rules every source added after it follows (read-only for all, a row cap, a rate limit for sources without their own), as the `data-explorer.policy` service. The data explorer itself is part of the server: its API, page and MCP tools are served once a source is added. Load order: `CORE` (30): before its sources (`SOURCE`, 70).

| Setting | Type | Default | | |
|---|---|---|---|---|
| `forceReadOnly` | boolean | `false` |  | Every source may only read, whatever its own setting |
| `maxRows` | number | `0` |  | The most rows any source returns; 0: each source its own |
| `rateLimitQueries` | number | `0` |  | Per caller and source, for sources without their own limit; 0: none |
| `rateLimitWindowSeconds` | number | `60` |  |  |

Every setting needs a restart. Set them on the Config page or with `config set data-explorer.settings.<key> <value>`, then
restart. Nothing is required. A plugin waiting for a required setting is `needs-configuration`: it registers nothing, is listed
with that status and its `missing` settings (installed.json, `GET /api/v1/qcli/server/marketplace/installed`, the
installed plugins), and runs once they are saved and the server restarts. Secrets are kept by the config store
(`<dataDir>/plugin-settings.json` while the server keeps its settings in memory), never returned (`isSet` only).
The plugin store reads these settings from `qodalis.config` of the package.json (`npm run sync:plugin-config`).

## Install in code

The same entry and settings: `builder.addPlugin(entry, options)` runs it with the plugins installed at runtime, in
load order. Options of a setting's key are its defaults (origin `code` on the Config page and in `config get`); a
saved setting overrides them at the next start. Read from code only: nothing.

```ts
import { dataExplorerPluginEntry } from '@qodalis/cli-server-plugin-data-explorer';

const cli = createCliServer({
    configure: (builder) => builder.addPlugin(dataExplorerPluginEntry, { forceReadOnly: true, maxRows: 500 }),
});
await cli.serverPlugins.ready(); // before listening
```

The builder API above (`mountPlugin`) keeps working; it does not expose the settings.

## License

MIT
