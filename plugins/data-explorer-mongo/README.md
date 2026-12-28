# @qodalis/cli-server-plugin-data-explorer-mongo

MongoDB data explorer provider for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Connects to a MongoDB database and executes queries using familiar `db.collection.operation()` syntax.

## Install

```bash
npm install @qodalis/cli-server-plugin-data-explorer-mongo
```

## Quick Start

```typescript
import {
    DataExplorerBuilder,
    createDataExplorerController,
    DataExplorerExecutor,
} from '@qodalis/cli-server-plugin-data-explorer';
import { MongoDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-mongo';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';

const deBuilder = new DataExplorerBuilder()
    .addProvider(
        new MongoDataExplorerProvider({
            connectionString: 'mongodb://localhost:27017',
            database: 'mydb',
        }),
        {
            name: 'mongo',
            description: 'MongoDB database',
            language: DataExplorerLanguage.Json,
            defaultOutputFormat: DataExplorerOutputFormat.Json,
        },
    );

const executor = new DataExplorerExecutor(deBuilder.registry);
app.use('/api/v1/qcli/data-explorer', createDataExplorerController(deBuilder.registry, executor));
```

## Source type and connections

As a server plugin it registers the source type `mongodb` and a connection tester for `mongodb` connections, and has no settings of its own. A source is made in the
Console (Data explorer, Sources) or with `data sources add <name> --connection <connection>` and names a **connection** (Connections page, `connections add`), which
holds the address and the credential; the source holds neither (read-only unless `--read-write`, `--max-rows`, `--timeout`). `data sources types|list|set|rm` manage them
and `POST /api/qcli/data-explorer/admin/sources` is the same API (permission `data:admin`).

The one source the older settings of this plugin described (MongoDB) is converted once, at the first start, into a connection and a stored source of the same name. Options given in
code (`builder.addPlugin(entry, { ... })`) still work: they become a connection of origin `code` and a read-only source of origin `code`, with a deprecation warning; declare a
connection with `builder.addConnection(...)` instead. A server without the connections service keeps reading the old settings as before.

## Configuration

| Option | Type | Description |
|---|---|---|
| `connectionString` | `string` | MongoDB connection URI |
| `database` | `string` | Database name to operate on |

## Query grammar

```
show collections | show dbs
db.<name>.<op>(<args>)[.sort(<doc>)][.skip(<n>)][.limit(<n>)]     only after find
db.getCollection('<name>').<op>(...)
```

`<name>` allows letters, digits, `_`, `-` and `.`. Arguments are **data, never code**: a relaxed JSON reader accepts
unquoted keys, single-quoted strings, trailing commas and these constructors as values:

| Constructor | Example |
|---|---|
| `ObjectId("...")` | `db.users.find({_id: ObjectId("507f1f77bcf86cd799439011")})` |
| `ISODate("...")` | `db.logs.find({at: {$gte: ISODate("2024-01-01T00:00:00Z")}})` |
| `NumberLong(...)` | `db.stats.find({hits: NumberLong("9007199254740993")})` |
| `NumberDecimal("...")` | `db.prices.find({amount: NumberDecimal("19.99")})` |

Anything else is a parse error: no regular expression literal (`/^a/`: write `{"$regex": "^a"}`), no `NaN` or `Infinity`, no numbers beyond the double range. The constructors become extended JSON and are turned into driver values (`ObjectId`,
`Date`, `Long`, `Decimal128`) by the driver's own EJSON reader; an invalid ObjectId or date is an error result.
Operations:

| Operation | Example |
|---|---|
| `find` | `db.users.find({active: true}, {name: 1}).sort({age: -1}).skip(10).limit(5)` |
| `findOne` | `db.users.findOne({_id: 1})` |
| `aggregate` | `db.orders.aggregate([{$group: {_id: "$status", count: {$sum: 1}}}])` |
| `countDocuments` | `db.users.countDocuments({active: true})` |
| `estimatedDocumentCount` | `db.users.estimatedDocumentCount()` |
| `distinct` | `db.users.distinct("status", {active: true})` |
| `insertOne` | `db.users.insertOne({name: "Alice"})` |
| `insertMany` | `db.users.insertMany([{name: "Bob"}, {name: "Carol"}])` |
| `updateOne` | `db.users.updateOne({name: "Alice"}, {$set: {active: true}})` |
| `updateMany` | `db.users.updateMany({}, {$set: {active: true}})` |
| `deleteOne` | `db.users.deleteOne({name: "Alice"})` |
| `deleteMany` | `db.users.deleteMany({active: false})` |

`.sort()`, `.skip()` and `.limit()` are allowed only after `find` (sort directions are `1` or `-1`). A collection whose
name has other characters is written `db.getCollection('order-items.v2').find({})`. `show collections` lists the
collections, `show dbs` the databases. The writes answer no rows, `affectedRows` and a message.

Reads stop at the source's row limit: `find` and `aggregate` pull at most `maxRows + 1` documents through the cursor
(never all of them), `distinct` is one reply of at most 16 MiB cut to `maxRows + 1`. A call without a limit (a trusted call of another
plugin, with no `maxRows` on the source or the call) is still read up to 1000 documents: MongoDB keeps its default of 1000 for every
caller, while the other sources do not cap those calls. A browse, an export by object and the describe sample never list a path together
with one of its parents in the projection (`a` and `a.b`, which MongoDB refuses), and a browse sorted by a masked field is refused.

### Changed

Arguments used to be run as JavaScript on the server, so a query such as `db.logs.find({at: new Date()})` worked.
That was a security hole and is gone: arguments are read as data. A query with JavaScript in an argument (`new Date()`,
`Date.now()`, a function, an operator such as `1 + 1`, a template string) now returns a parse error that names the
supported forms: write `ISODate("...")`, `ObjectId("...")`, `NumberLong(...)` or `NumberDecimal("...")` instead.
Queries whose arguments are plain JSON behave as before.

## Workbench

The source declares `kind: document`, `terms: collection / field` and these capabilities:

| Capability | Value |
|---|---|
| objects | yes: `listCollections` (collections, views, time series; `system.` collections left out), filtered, sorted and paged; `rows` from `estimatedDocumentCount` for the collections of the returned page |
| describe | yes: fields, indexes (`listIndexes`), storage properties (`$collStats`, else `collStats`) |
| browse | by page, sortable: `find({}).sort(...).skip().limit()`, default order `_id` |
| count | yes: `estimatedDocumentCount` (estimated); `countDocuments` (exact) for a view |
| explain | yes, `find` and `aggregate`: the driver's `explain('queryPlanner')`, shown as a tree; the query is not run |
| cancel | `database` |
| several results | no (one operation per request) |
| parameters | no |
| export | yes: `find` and `aggregate` through the cursor in chunks of 500 documents |

### Describe

Fields are inferred from up to **20 sampled documents** (`$sample`, or `find().limit(20)` where the server refuses
`$sample`, such as on a view). The result is the union of the top-level keys in first-seen order; keys of an embedded
object are listed one level down with dots (`address.city`). A field's type is the sorted, `|`-joined set of BSON type
names seen (`string`, `int`, `long`, `double`, `decimal`, `bool`, `date`, `objectId`, `object`, `array`, `binData`,
`null`, ...), so `int|string` means both occurred. A field is nullable when it was missing or null in any sampled
document; `_id` is the primary key. A field that only appears in documents outside the sample is not listed. Indexes
carry their fields in key order, `unique`, `primary` (`_id_`) and a `type` of `text`, `2dsphere`, `hashed`, `ttl` or
`partial` when it applies. A view reports its `viewOn` and pipeline as properties and no indexes.

### Cancel and time limits

Every driver call carries `maxTimeMS` (the source's `timeoutMs`, default 30000) and a `comment` that is unique to the
call. When the request is cancelled the open cursor is closed and the operation is killed with `killOp`: a second
short-lived connection finds it through `$currentOp` by its comment (best effort; an account without the `killop`
privilege cannot, and then `maxTimeMS` still bounds the work). `maxTimeMS` limits each command sent to the server, so a
long cursor read is bounded per batch and, as a whole, by the request's own timeout.

### Relations and access

MongoDB declares no relations, so the source has no diagram. `GET /access` runs `connectionStatus` with `showPrivileges: true` (the authenticated users, their roles and the privileges per resource) and `buildInfo`.
A connection with no authenticated user is `(no authentication)`: the server asked for no sign-in, so every right is `all` or `yes`. Otherwise `read` is the action `find` on all, some or none of the collections
(a privilege on the collection, on the whole database or on any resource counts), `write` is `insert`, `update` and `remove`, `ddl` is `yes` with `createCollection`, `createIndex`, `dropCollection`, `dropIndex`, `collMod` or `dropDatabase` on the database,
`admin` is `yes` with `createUser`, `grantRole`, `shutdown` or `anyAction` on the cluster; the role `root` is a superuser. Privileges are listed as MongoDB spells them (`find`, `insert`, `update`, `remove`, `createIndex`). `grants` are the user and privilege documents.

## Schema Introspection

`getSchemaAsync` (completion, older clients) infers each collection's fields from up to 20 sampled documents, with
the same code as describe.

## Dependencies

- `mongodb`

## Terminal commands

None of its own: the provider is queried through the [data explorer plugin](../data-explorer/README.md#terminal-commands)
(`data-explorer` in the web CLI).

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install data-explorer-mongo`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) adds one MongoDB source to the data explorer from its settings.

| Setting | Type | Default | |
|---|---|---|---|
| `name` | string | `mongo` | The source name in the data explorer |
| `description` | string | the engine name |  |
| `connectionString` | secret | — | `mongodb://user:password@host:27017` |
| `database` | string | empty | The database queried (required) |
| `readOnly` | boolean | `true` | Queries may only read |
| `timeoutMs` | number | `30000` | 1000-600000 |
| `maxRows` | number | `1000` | 1-100000 |

Every setting needs a restart. Set them with `config set data-explorer-mongo.settings.<key> <value>` or the Config page, then restart: until
the connection is set the plugin is `needs-configuration` (no source added, listed with its `missing` settings). The connection is a `secret` setting: kept by the
server's config store, never returned by the API (`isSet` only). The database driver comes with the package.

## License

MIT
