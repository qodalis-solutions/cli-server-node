# @qodalis/cli-server-plugin-data-explorer-redis

Redis data explorer provider for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Connects to a Redis instance and executes commands from a safe allowlist, returning results as tabular data.

## Install

```bash
npm install @qodalis/cli-server-plugin-data-explorer-redis
```

## Quick Start

```typescript
import {
    DataExplorerBuilder,
    createDataExplorerController,
    DataExplorerExecutor,
} from '@qodalis/cli-server-plugin-data-explorer';
import { RedisDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-redis';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';

const deBuilder = new DataExplorerBuilder()
    .addProvider(
        new RedisDataExplorerProvider({
            connectionString: 'redis://localhost:6379',
        }),
        {
            name: 'redis',
            description: 'Redis instance',
            language: DataExplorerLanguage.Redis,
            defaultOutputFormat: DataExplorerOutputFormat.Table,
        },
    );

const executor = new DataExplorerExecutor(deBuilder.registry);
app.use('/api/v1/qcli/data-explorer', createDataExplorerController(deBuilder.registry, executor));
```

## Source type and connections

As a server plugin it registers the source type `redis` and a connection tester for `redis` connections, and has no settings of its own. A source is made in the
Console (Data explorer, Sources) or with `data sources add <name> --connection <connection>` and names a **connection** (Connections page, `connections add`), which
holds the address and the credential; the source holds neither (read-only unless `--read-write`, `--max-rows`, `--timeout`). `data sources types|list|set|rm` manage them
and `POST /api/qcli/data-explorer/admin/sources` is the same API (permission `data:admin`).

The one source the older settings of this plugin described (Redis) is converted once, at the first start, into a connection and a stored source of the same name. Options given in
code (`builder.addPlugin(entry, { ... })`) still work: they become a connection of origin `code` and a read-only source of origin `code`, with a deprecation warning; declare a
connection with `builder.addConnection(...)` instead. A server without the connections service keeps reading the old settings as before.

## Configuration

| Option | Type | Description |
|---|---|---|
| `connectionString` | `string` | Redis connection URI (e.g. `redis://localhost:6379`) |

## Allowed Commands

Only a safe subset is permitted, the same 81 commands on the Node, Python and .NET servers: every command the data explorer policy treats as a read runs on every source (48 commands); the 33 writes (`SET`, `SETEX`, `PSETEX`, `SETNX`, `MSET`, `INCR`, `DECR`, `INCRBY`, `DECRBY`, `INCRBYFLOAT`, `APPEND`, `HSET`, `HMSET`, `HDEL`, `LPUSH`, `RPUSH`, `LPOP`, `RPOP`, `LSET`, `LREM`, `SADD`, `SREM`, `SMOVE`, `ZADD`, `ZREM`, `ZINCRBY`, `DEL`, `UNLINK`, `RENAME`, `EXPIRE`, `PEXPIRE`, `EXPIREAT`, `PERSIST`) are refused on a read-only source and, on a writable one, need the confirmation token like any write. The "not allowed" message lists the commands in the order of the shared list (`redisCommands.allowed` of the vectors file), not in the order of this table.

| Category | Commands |
|---|---|
| Strings | `GET`, `SET`, `SETEX`, `PSETEX`, `SETNX`, `MGET`, `MSET`, `INCR`, `DECR`, `INCRBY`, `DECRBY`, `INCRBYFLOAT`, `APPEND`, `STRLEN`, `GETRANGE` |
| Hashes | `HGET`, `HSET`, `HMSET`, `HGETALL`, `HDEL`, `HKEYS`, `HVALS`, `HMGET`, `HLEN`, `HEXISTS`, `HSCAN` |
| Lists | `LPUSH`, `RPUSH`, `LPOP`, `RPOP`, `LSET`, `LREM`, `LRANGE`, `LLEN`, `LINDEX` |
| Sets | `SADD`, `SREM`, `SMOVE`, `SMEMBERS`, `SCARD`, `SISMEMBER`, `SRANDMEMBER`, `SSCAN` |
| Sorted Sets | `ZADD`, `ZREM`, `ZINCRBY`, `ZRANGE`, `ZRANGEBYSCORE`, `ZRANGEBYLEX`, `ZREVRANGE`, `ZREVRANGEBYSCORE`, `ZRANK`, `ZREVRANK`, `ZCOUNT`, `ZCARD`, `ZSCORE`, `ZSCAN` |
| Streams | `XRANGE`, `XREVRANGE`, `XREAD`, `XLEN` |
| Keys | `DEL`, `UNLINK`, `RENAME`, `EXPIRE`, `PEXPIRE`, `EXPIREAT`, `PERSIST`, `EXISTS`, `TTL`, `PTTL`, `TYPE`, `KEYS <pattern>`, `SCAN`, `OBJECT ENCODING\|IDLETIME\|REFCOUNT\|FREQ`, `MEMORY USAGE` |
| Server | `INFO`, `DBSIZE`, `TIME`, `PING`, `CLIENT ID\|GETNAME\|INFO\|LIST` |

The provider itself refuses, on every source, writable or not: `FLUSHDB`, `FLUSHALL`, `CONFIG`, `DEBUG`, `SHUTDOWN`, `EVAL`, `EVALSHA`, `SCRIPT`, `MODULE`, `REPLICAOF`, `SLAVEOF`, `MIGRATE`, `SELECT` (a source is one database), and `KEYS` without a pattern. Any other command is refused as well.

**Bounded replies.** A command is never allowed to make the server read more than the row cap (`maxRows + 1`): `HGETALL`, `HKEYS`, `HVALS` run as `HSCAN` steps, `SMEMBERS` as `SSCAN`, `KEYS <pattern>` as `SCAN MATCH` (at most 2000 steps), `LRANGE`, `ZRANGE`, `ZREVRANGE`, `ZRANGEBYSCORE`, `ZRANGEBYLEX` and `XRANGE` are clamped (or given a `LIMIT` or `COUNT`), a scan's `COUNT` is clamped to 10000, `SRANDMEMBER` is clamped and a `LPOP` or `RPOP` count above the cap is refused. A string is read at most 1 MiB (`GET`, `GETRANGE`, `MGET`), the answer says it was cut and `truncated` is set; `HGET` and `HMGET` refuse a field over 1 MiB. `XREAD BLOCK` is refused and `XREAD` reads at most 20 streams.

**Quoting** follows redis-cli. In double quotes a backslash escapes `\"`, `\\`, `\n`, `\r`, `\t`, `\b`, `\a` and `\xHH` (hex bytes, read as UTF-8); in single quotes everything is literal except `\'` and `\\`; outside quotes a backslash is literal. An empty `""` is not an argument. A key with both kinds of quote or a backslash is `GET "a'b\"c\\d"`.

A command goes to the client as an argument array (the command, then each argument), so a key with spaces or quotes is one argument.

## Query Format

Queries use standard Redis command syntax:

```
GET mykey
HGETALL user:1
KEYS user:*
INFO server
```

Quoted strings are supported for values containing spaces. Result columns are lower case: `key`, `field`, `value`, `member`, `score`, `index`, `id`, `cursor`, `property`. `ZRANGE ... WITHSCORES` answers `member` and `score`.

## Workbench

The workbench operations of the data explorer (the Console's Data explorer page, `GET /objects` and its siblings) work on keys.

| Capability | Value |
|---|---|
| Objects | keys (`type: key`, the Redis type as `subtype`) |
| Browse | by cursor, no sort |
| Count | yes, exact |
| Explain | no |
| Cancel | `request` |

- **Objects.** `SCAN <cursor> MATCH <pattern> COUNT 200` is repeated until `size` keys are collected, the cursor returns to 0 or 20 round trips were made, then one `TYPE` pipeline. No text matches `*`; plain text becomes `*text*` (glob characters escaped); text with `*`, `?` or `[` is the pattern as written. The answer is `{ items, nextCursor }` with no total: `nextCursor` is the scan cursor while it is not `0`, and a key `SCAN` returns twice appears once. The listing never uses `KEYS`.
- **Describe.** One pipeline of `TYPE`, `TTL`, `PTTL`, `OBJECT ENCODING`, `MEMORY USAGE` and the length by type. Properties: type, ttl (`no expiry` or seconds), encoding, memory (bytes), length. A command that fails (for example `MEMORY` disabled on a managed service) leaves its property out. Fields are the shape of the value.
- **Browse.** By the key's type, `size` items per call: a string is one row (`value`, cut at 1 MB with `GETRANGE 0 1048575` and `truncated: true`); a hash is `HSCAN` (`field`, `value`); a set `SSCAN` (`member`); a sorted set `ZSCAN` (`member`, `score`); a list `LRANGE` with the next offset as the cursor (`index`, `value`); a stream `XRANGE` with the last id as the cursor, one row per field (`id`, `field`, `value`). The stream cursor is the exclusive id `(<id>` (Redis 6.2 and later); on an older server the page is read again from the incremented id. An unknown module type is one row `(unsupported type <t>)`. `nextCursor` is absent at the end.
- **Count.** A string is one row (its length is in describe's properties); `HLEN`, `LLEN`, `SCARD`, `ZCARD` or `XLEN` by type.
- **Cancel.** A running command cannot be stopped on the server. On abort the provider sends no further round trip of a multi-step operation (a scan loop, a pipeline not yet sent), closes the connection and rejects.
- **Schema.** `GET /schema` still answers the Redis types as tables from a bounded `SCAN` sample (never `KEYS`). It is deprecated: use the objects listing.

### Changed in this version

- `FLUSHDB` no longer runs (it was in the allow-list); `FLUSHALL`, `CONFIG`, `DEBUG`, `SHUTDOWN`, `EVAL`, `EVALSHA`, `SCRIPT`, `MODULE`, `REPLICAOF`, `SLAVEOF`, `MIGRATE`, `SELECT` and `KEYS` without a pattern are refused by the provider on every source. 48 commands are new (the list above is the list of the three servers).
- New read commands run (the list above): each answers rows with lower-case columns.
- `ZRANGE`, `ZRANGEBYSCORE` and `ZREVRANGE` with `WITHSCORES` answer `member` and `score` columns instead of members and scores mixed in one column.
- A result is cut at the source's row cap and flagged `truncated`.

### Relations and access

Redis declares no relations, so the source has no diagram. `GET /access` runs `ACL WHOAMI`, `ACL GETUSER <name>` and `INFO server`. The account needs the commands `ACL WHOAMI` and `ACL GETUSER` (`+acl|whoami +acl|getuser`) to
read its own rules; without them the summary is `unknown` with a note. The command rules are read in order (`+@all -@dangerous +info`): `read` is `all` when `@read` is allowed on every key (`~*`), `some` with other key patterns (`%R~` counts for reads, `%W~` for writes) or with single read commands, else `none`;
`write` is the same with `@write`; `ddl` is always `no` (no schema); `admin` is `yes` when `@admin` or `@dangerous` is allowed (`-@dangerous` also takes `@admin` away). A user with all commands on every key is a superuser. Redis has no list of privileges per key,
so `objects` is empty and the key patterns are in `grants`. Selectors (Redis 7) are not evaluated, and a server before Redis 6 has no ACL: the summary is `unknown`.

## Schema Introspection

Schema discovery scans keys (up to 10 iterations of `SCAN`) and groups them by Redis data type (`string`, `hash`, `list`, `set`, `zset`), reporting each type as a virtual table with appropriate columns. Deprecated in favour of the objects listing.

## Dependencies

- `ioredis`

## Terminal commands

None of its own: the provider is queried through the [data explorer plugin](../data-explorer/README.md#terminal-commands)
(`data-explorer` in the web CLI).

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install data-explorer-redis`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) adds one Redis source to the data explorer from its settings.

| Setting | Type | Default | |
|---|---|---|---|
| `name` | string | `redis` | The source name in the data explorer |
| `description` | string | the engine name |  |
| `connectionString` | secret | — | `redis://:password@host:6379/0` |
| `readOnly` | boolean | `true` | Queries may only read |
| `timeoutMs` | number | `30000` | 1000-600000 |
| `maxRows` | number | `1000` | 1-100000 |

Every setting needs a restart. Set them with `config set data-explorer-redis.settings.<key> <value>` or the Config page, then restart: until
the connection is set the plugin is `needs-configuration` (no source added, listed with its `missing` settings). The connection is a `secret` setting: kept by the
server's config store, never returned by the API (`isSet` only). The database driver comes with the package.

## License

MIT
