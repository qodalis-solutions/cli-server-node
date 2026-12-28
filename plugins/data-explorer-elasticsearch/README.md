# @qodalis/cli-server-plugin-data-explorer-elasticsearch

Elasticsearch data explorer provider for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Connects to an Elasticsearch cluster and executes queries using the REST API format (`VERB /path` with optional JSON body).

## Install

```bash
npm install @qodalis/cli-server-plugin-data-explorer-elasticsearch
```

## Quick Start

```typescript
import {
    DataExplorerBuilder,
    createDataExplorerController,
    DataExplorerExecutor,
} from '@qodalis/cli-server-plugin-data-explorer';
import { ElasticsearchDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-elasticsearch';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';

const deBuilder = new DataExplorerBuilder()
    .addProvider(
        new ElasticsearchDataExplorerProvider({
            node: 'http://localhost:9200',
        }),
        {
            name: 'elasticsearch',
            description: 'Elasticsearch cluster',
            language: DataExplorerLanguage.Elasticsearch,
            defaultOutputFormat: DataExplorerOutputFormat.Table,
        },
    );

const executor = new DataExplorerExecutor(deBuilder.registry);
app.use('/api/v1/qcli/data-explorer', createDataExplorerController(deBuilder.registry, executor));
```

## Source type and connections

As a server plugin it registers the source type `elasticsearch` and a connection tester for `elasticsearch` connections, and has no settings of its own. A source is made in the
Console (Data explorer, Sources) or with `data sources add <name> --connection <connection>` and names a **connection** (Connections page, `connections add`), which
holds the address and the credential; the source holds neither (read-only unless `--read-write`, `--max-rows`, `--timeout`). `data sources types|list|set|rm` manage them
and `POST /api/qcli/data-explorer/admin/sources` is the same API (permission `data:admin`).

The one source the older settings of this plugin described (Elasticsearch) is converted once, at the first start, into a connection and a stored source of the same name. Options given in
code (`builder.addPlugin(entry, { ... })`) still work: they become a connection of origin `code` and a read-only source of origin `code`, with a deprecation warning; declare a
connection with `builder.addConnection(...)` instead. A server without the connections service keeps reading the old settings as before.

## Configuration

| Option | Type | Description |
|---|---|---|
| `node` | `string` | Elasticsearch node URL (e.g. `http://localhost:9200`) |

## Query Format

Queries use the Elasticsearch REST API syntax. The first line specifies the HTTP method and path; subsequent lines provide an optional JSON body.

```
GET /my-index/_search
{"query": {"match_all": {}}, "size": 10}
```

Bare paths without a verb default to `GET`:

```
_cat/indices
```

## Supported Features

- **`_search` endpoints**: Results are flattened from `hits.hits[]`: the columns are `_id`, `_index`, `_score`, then the keys of `_source` in the order first seen (and `fields`, `highlight`, `sort` when a hit has them). The row cap is pushed into the search: a request without `size` is sent with `size = maxRows + 1` (at most 10,000) and a `timeout` of the source's timeout, so the engine stops too. `truncated` is set when fewer hits came back than matched (or the total is a lower bound). A response that has aggregations and no hits (`"size": 0`) is answered whole in one `response` column; aggregations beside hits are not part of the rows (the result says so).
- **`_cat` endpoints**: Automatically request JSON format; results are returned as tabular data.
- **Every other response**: one `response` column holding the text the engine sent (numbers as it wrote them: `1.0` stays `1.0`). A `long` beyond 2^53 in a table is a `bigint`: its exact digits in a string, named by `columnTypes`.
- **Errors**: a 4xx or 5xx from Elasticsearch is an error result with the engine's `error.reason` (or `error.type`) and the status.
- **Cancel**: the abort signal and the source's timeout go to the transport of every request.
- **Schema introspection**: Lists all indices (excluding system indices starting with `.`) and their field mappings, nested properties and multi-fields flattened with dots, `_id` first as the primary key.
- **Allowed HTTP methods**: `GET`, `POST`, `PUT`, `DELETE`, `HEAD`.

## Workbench

| Capability | Value |
|---|---|
| Objects | indices (`type: index`, the health as `subtype`, the document count as `rows`) |
| Browse | by page (`from`/`size`), sort yes |
| Count | yes, exact (`_count`) |
| Explain | yes, for a `_search` request |
| Cancel | `request` (the HTTP request is aborted) |

- **Objects.** `_cat/indices` (open indices, without the dot-indices), filtered by `q` (case-insensitive substring), sorted by name and paged, with a total. Aliases are listed in describe.
- **Describe.** Fields from `_mapping`, flattened with dots (objects, nested properties, multi-fields as `name.keyword`), `_id` first as the primary key. Properties: documents, store size, primary shards, replicas, health, status (`_cat/indices`), aliases (`_alias`), creation date (`_settings`). A call that fails leaves its properties out.
- **Browse.** `POST /<index>/_search` with `from`, `size`, `track_total_hits`, the sort and `match_all`. The default order is `_doc`. A sort field must be in the mapping; a `text` field sorts by its `.keyword` sub-field and has no sort without one. Columns are `_id` then the top-level `_source` keys; objects stay objects.
- **The 10,000 limit.** Elasticsearch reads `from + size` at most 10,000 documents; a page past it is refused with "Elasticsearch pages stop at 10,000 documents. Write a query with a filter or use search_after."
- **Explain.** The `query` of a `_search` request goes to `GET /<index>/_validate/query?explain=true&rewrite=true`; the plan is one text line per index. Another request is refused.
- **Export.** A `_search` request is streamed in chunks of 500 hits with `search_after` on a point in time (`_shard_doc` as the tiebreaker; the point in time is closed at the end), falling back to `from`/`size` up to 10,000 documents when the cluster gives none or the request has URL parameters. The columns are those of the first chunk. Any other request is one execute.
- **Index names** are percent-encoded in every path the provider builds.

### Changed in this version

- Hit columns lead with `_id`, `_index`, `_score` (before: `_id` then the `_source` keys).
- A path with a `.` or `..` segment (also percent-encoded) is refused, an explicit `size` above the row cap is lowered to the cap plus one, and an answer is read up to 64 MiB. Error messages are scrubbed of credentials.
- A 4xx or 5xx answer is an error result (before: the client's generic "Response Error" message).
- A `_search` without `size` is cut at the source's row cap instead of Elasticsearch's default of 10 hits.

### Relations and access

Elasticsearch declares no relations, so the source has no diagram. `GET /access` runs `GET /_security/_authenticate`, `POST /_security/user/_has_privileges` for the listed indices (`read`, `write`, `create_index`, `delete_index`, `manage`) and the cluster privileges
`all`, `manage`, `manage_security` and `monitor`, and `GET /` for the version. A cluster without security has no such endpoint: the account is `(security disabled)` and every right is `all` or `yes`. Otherwise `read` is the index privilege `read` on all, some or none of the indices, `write` is `write`,
`ddl` is `yes` with `create_index`, `delete_index` or `manage` on an index or the cluster privilege `manage` or `all`, `admin` is `yes` with the cluster privilege `all`, `manage` or `manage_security`; the role `superuser` is a superuser. `grants` are the authenticate answer and the cluster privileges. An account that may not call these endpoints gets `unknown` and a note.

## Dependencies

- `@elastic/elasticsearch`

## Terminal commands

None of its own: the provider is queried through the [data explorer plugin](../data-explorer/README.md#terminal-commands)
(`data-explorer` in the web CLI).

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install data-explorer-elasticsearch`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) adds one Elasticsearch source to the data explorer from its settings.

| Setting | Type | Default | |
|---|---|---|---|
| `name` | string | `elasticsearch` | The source name in the data explorer |
| `description` | string | the engine name |  |
| `node` | secret | — | `https://user:password@host:9200` (a secret: it may hold credentials) |
| `readOnly` | boolean | `true` | Queries may only read |
| `timeoutMs` | number | `30000` | 1000-600000 |
| `maxRows` | number | `1000` | 1-100000 |

Every setting needs a restart. Set them with `config set data-explorer-elasticsearch.settings.<key> <value>` or the Config page, then restart: until
the connection is set the plugin is `needs-configuration` (no source added, listed with its `missing` settings). The connection is a `secret` setting: kept by the
server's config store, never returned by the API (`isSet` only). The database driver comes with the package.

## License

MIT
