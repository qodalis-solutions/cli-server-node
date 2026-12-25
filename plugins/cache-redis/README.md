# @qodalis/cli-server-plugin-cache-redis

The server's cache in Redis, so every copy of the server shares one cache: the entries, the tags, the single-flight lock of `getOrCreate`.
Two modes:

- **`hybrid`** (default): Redis with a small memory in front (at most 2,000 entries, each at most 30 seconds there). Reads try memory, then
  Redis. Every write and delete goes to Redis, drops the key from this copy's memory and publishes the broadcast event `cache:invalidated`
  `{ origin, keys?, tags?, prefixes? }` (permission `cache:read`, never starts automation); every other copy drops those from its memory.
  **Use a shared event transport** (`events-database` or `events-rabbitmq`) with several copies: on the memory transport the other copies
  learn nothing and their memory is stale for up to 30 seconds.
- **`redis`**: Redis only; every read goes to Redis.

Without a Redis url the plugin reports `needs-configuration` and the cache stays in memory.

```ts
builder.addPlugin(cacheRedisPluginEntry, { url: 'redis://localhost:6379' });
// QCLI_CACHE_BACKEND=redis|hybrid makes the server fail the start without the plugin and sets the mode
```

| Setting | Default | |
|---|---|---|
| `url` (secret) | `QCLI_CACHE_REDIS_URL` | `redis://[:password@]host:6379/0`, `rediss://` for TLS |
| `keyPrefix` | `qcli:cache:` | prepended to every key |
| `mode` | `hybrid` | `hybrid` or `redis` (`QCLI_CACHE_BACKEND` overrides it) |

From code, `client` (an ioredis client) replaces `url`; the plugin never closes a client it did not create.

## Layout in Redis

- An entry is `<keyPrefix><key>` holding the stored entry as JSON, with `PX` = its life (with stale-while-revalidate included).
- A tag is the set `<keyPrefix>~tag:<tag>` of keys, given the longest expiry of its members. Writes and deletes go through Lua scripts that
  keep entry and sets in step (a rewrite with other tags removes the key from the old ones; `deleteByTag` removes members and set at once).
  A member whose entry expired stays in its sets until they expire; a delete by tag counts only the entries that existed.
- `lock` is `SET <keyPrefix>~lock:<key> <token> NX PX`, released by a compare-and-delete script (a late release never frees another holder).
- `deleteByPrefix`, `keys` and the sizes use `SCAN` (the Console's Cache page and `cache keys` are for people, not for hot paths). Keys
  starting with `~` are refused: they would collide with the plugin's own keys.

Tests need a Redis: `docker run --rm -d -p 56379:6379 redis:7` and `QCLI_TEST_REDIS=redis://localhost:56379 npm test`.
