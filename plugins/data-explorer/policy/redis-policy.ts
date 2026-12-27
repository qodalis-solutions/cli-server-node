// ── Redis ───────────────────────────────────────────────────────────

/**
 * The read commands: the ones this policy always allowed, the Redis provider's, and the scans, `XRANGE`,
 * `OBJECT` and `MEMORY` (the last two by subcommand).
 */
export const REDIS_READ = new Set([
    'GET', 'MGET', 'STRLEN', 'GETRANGE', 'HGET', 'HMGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'HEXISTS', 'LRANGE',
    'LLEN', 'LINDEX', 'SMEMBERS', 'SCARD', 'SISMEMBER', 'ZRANGE', 'ZRANGEBYSCORE', 'ZREVRANGE', 'ZCARD', 'ZSCORE',
    'TTL', 'PTTL', 'EXISTS', 'TYPE', 'KEYS', 'SCAN', 'INFO', 'DBSIZE', 'PING',
    'HSCAN', 'SSCAN', 'ZSCAN', 'XRANGE', 'OBJECT', 'MEMORY',
    // Added by the final review: what the Python and .NET sources allowed before the three lists were unified
    'SRANDMEMBER', 'ZRANGEBYLEX', 'ZREVRANGEBYSCORE', 'ZRANK', 'ZREVRANK', 'ZCOUNT', 'XREVRANGE', 'XREAD', 'TIME', 'CLIENT', 'XLEN',
]);
/**
 * The commands that change data and that a writable Redis source runs. A statement whose command is not here (a command
 * the provider refuses, a misspelling) runs nothing, so the executor does not ask for a confirmation of it.
 */
export const REDIS_WRITE = new Set([
    'SET', 'MSET', 'INCR', 'DECR', 'INCRBY', 'DECRBY', 'APPEND', 'HSET', 'HMSET', 'HDEL', 'LPUSH', 'RPUSH', 'LPOP', 'RPOP',
    'SADD', 'SREM', 'ZADD', 'ZREM', 'DEL', 'EXPIRE',
    'SETEX', 'PSETEX', 'SETNX', 'UNLINK', 'RENAME', 'PEXPIRE', 'EXPIREAT', 'PERSIST', 'LSET', 'LREM', 'SMOVE', 'ZINCRBY', 'INCRBYFLOAT',
]);
/** The subcommands of `OBJECT` and `MEMORY` that only read. */
export const REDIS_READ_SUBCOMMANDS: Record<string, readonly string[]> = {
    OBJECT: ['ENCODING', 'IDLETIME', 'REFCOUNT', 'FREQ'],
    MEMORY: ['USAGE'],
    CLIENT: ['ID', 'GETNAME', 'INFO', 'LIST'],
};
export const REDIS_NO_KEYS = new Set(['INFO', 'DBSIZE', 'PING', 'TIME']);
/**
 * Commands that touch keys no argument names (every key, a random one, a script's keys, another database): no key
 * can be told, so a source with `allowedObjects` refuses them (`FLUSHDB` would wipe the keys the patterns exclude,
 * `EVAL` reads keys by name inside a script).
 */
export const REDIS_ANY_KEY = new Set([
    'FLUSHDB', 'FLUSHALL', 'RANDOMKEY', 'SWAPDB', 'SELECT', 'EVAL', 'EVALSHA', 'EVAL_RO', 'EVALSHA_RO', 'FCALL', 'FCALL_RO',
    'SCRIPT', 'FUNCTION', 'SORT', 'SORT_RO', 'DEBUG', 'MIGRATE', 'RESTORE', 'DUMP', 'WAIT', 'BGSAVE', 'SAVE', 'SHUTDOWN',
    // Two keys, or several streams: the second one is not told
    'RENAME', 'SMOVE', 'XREAD',
]);
/** A pattern holds `[` (a class that an unclosed bracket turns into a different pattern than the text shows) or `\\`. */
export const REDIS_PATTERN_UNSAFE = /[\[\\]/;
/** Commands whose every argument is a key. */
export const REDIS_ALL_KEYS = new Set(['MGET', 'EXISTS', 'DEL', 'UNLINK', 'TOUCH']);

export { redisWords } from '@qodalis/cli-server-abstractions';
import { redisWords } from '@qodalis/cli-server-abstractions';

/** Scans and the words before their options: the key (not for `SCAN`) and the cursor. */
export const REDIS_SCAN_LEADING_ARGUMENTS: Record<string, number> = { SCAN: 1, HSCAN: 2, SSCAN: 2, ZSCAN: 2 };
export const REDIS_SCAN_OPTIONS = new Set(['MATCH', 'COUNT', 'TYPE', 'NOVALUES']);

/**
 * The option of a scan (`MATCH`, `COUNT`, `TYPE`) given more than once, or undefined. Redis keeps the last of a
 * repeated option, a policy reading the first would check another pattern than the one the scan uses
 * (`SCAN 0 MATCH rates:* MATCH *` lists every key). A value that spells an option (`MATCH match`) is counted
 * too: refused, never wrongly allowed.
 */
export function redisRepeatedScanOption(command: string, args: string[]): string | undefined {
    const leading = REDIS_SCAN_LEADING_ARGUMENTS[command];
    if (leading === undefined) return undefined;
    const seen = new Set<string>();
    for (const word of args.slice(leading)) {
        const option = word.toUpperCase();
        if (!REDIS_SCAN_OPTIONS.has(option)) continue;
        if (seen.has(option)) return option;
        seen.add(option);
    }
    return undefined;
}

export function redisReadOnlyError(query: string): string | undefined {
    const [first, second, ...rest] = redisWords(query);
    const command = first?.toUpperCase();
    if (!command || !REDIS_READ.has(command)) return `Read-only source: ${command ?? 'this command'} is not allowed`;
    const repeated = redisRepeatedScanOption(command, [second, ...rest].filter((w) => w !== undefined));
    if (repeated) return `Read-only source: ${command} with ${repeated} given twice is not allowed`;
    const subcommands = REDIS_READ_SUBCOMMANDS[command];
    if (subcommands && !subcommands.includes(second?.toUpperCase() ?? '')) {
        return `Read-only source: ${command}${second ? ` ${second.toUpperCase()}` : ''} is not allowed`;
    }
    return undefined;
}

/** The keys (or key patterns) a Redis command names; undefined when it may touch any key. */
export function redisObjects(query: string): string[] | undefined {
    const [command, ...args] = redisWords(query);
    const cmd = command?.toUpperCase();
    if (!cmd) return [];
    if (REDIS_NO_KEYS.has(cmd)) return [];
    if (REDIS_ANY_KEY.has(cmd)) return undefined;
    // Not told when an option is repeated: the scan uses the last one, the policy would read the first
    if (redisRepeatedScanOption(cmd, args)) return undefined;
    if (cmd === 'SCAN') {
        const match = args.findIndex((a) => a.toUpperCase() === 'MATCH');
        return match >= 0 && args[match + 1] && !REDIS_PATTERN_UNSAFE.test(args[match + 1]) ? [args[match + 1]] : undefined;
    }
    // The pattern is matched as written, like a key: allowed only when an allowed pattern covers it (`rates:*` covers `rates:usd*`, `*` is not covered)
    if (cmd === 'KEYS') return args[0] && !REDIS_PATTERN_UNSAFE.test(args[0]) ? [args[0]] : undefined;
    if (REDIS_ALL_KEYS.has(cmd)) return args;
    if (cmd === 'MSET') return args.filter((_, i) => i % 2 === 0);
    // OBJECT <subcommand> <key>, MEMORY USAGE <key>
    if (cmd in REDIS_READ_SUBCOMMANDS) return args[1] ? [args[1]] : [];
    return args[0] ? [args[0]] : [];
}
