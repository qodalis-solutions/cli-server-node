/**
 * Pure helpers of the Redis data explorer provider: reading a command line, the command allow-list, turning a raw
 * reply into rows, and the glob pattern of an object listing. Nothing here touches a connection.
 */

import { redisWords } from '@qodalis/cli-server-abstractions';
import type { DataExplorerAccessLevel, DataExplorerAccessResult } from '@qodalis/cli-server-abstractions';

/** Parse a Redis command string into its arguments with redis-cli's quoting rules: the one reader the policy uses too. */
export function parseCommandArgs(input: string): string[] {
    return redisWords(input);
}

/**
 * The commands a query may run: the reads the data explorer policy knows, and the writes of a writable source. One list for
 * the Node, Python and .NET servers (the union of what the three allowed before them, minus the commands refused on
 * every source), in this order. The writes of the list are `REDIS_WRITE` in the policy.
 */
export const ALLOWED_COMMANDS = new Set([
    // strings
    'GET', 'SET', 'SETEX', 'PSETEX', 'SETNX', 'MGET', 'MSET', 'INCR', 'DECR', 'INCRBY', 'DECRBY', 'INCRBYFLOAT', 'APPEND', 'STRLEN', 'GETRANGE',
    // hashes
    'HGET', 'HSET', 'HMSET', 'HGETALL', 'HDEL', 'HKEYS', 'HVALS', 'HMGET', 'HLEN', 'HEXISTS', 'HSCAN',
    // lists
    'LPUSH', 'RPUSH', 'LPOP', 'RPOP', 'LSET', 'LREM', 'LRANGE', 'LLEN', 'LINDEX',
    // sets
    'SADD', 'SREM', 'SMOVE', 'SMEMBERS', 'SCARD', 'SISMEMBER', 'SRANDMEMBER', 'SSCAN',
    // sorted sets
    'ZADD', 'ZREM', 'ZINCRBY', 'ZRANGE', 'ZRANGEBYSCORE', 'ZRANGEBYLEX', 'ZREVRANGE', 'ZREVRANGEBYSCORE', 'ZRANK', 'ZREVRANK', 'ZCOUNT', 'ZCARD', 'ZSCORE', 'ZSCAN',
    // streams
    'XRANGE', 'XREVRANGE', 'XREAD', 'XLEN',
    // keys and server
    'DEL', 'UNLINK', 'RENAME', 'EXPIRE', 'PEXPIRE', 'EXPIREAT', 'PERSIST', 'TTL', 'PTTL', 'EXISTS', 'TYPE', 'KEYS', 'SCAN', 'INFO', 'DBSIZE', 'TIME', 'PING',
    'CLIENT', 'OBJECT', 'MEMORY',
]);

/** The subcommands of `OBJECT` and `MEMORY` that run (the ones that only read). */
const ALLOWED_SUBCOMMANDS: Record<string, readonly string[]> = {
    OBJECT: ['ENCODING', 'IDLETIME', 'REFCOUNT', 'FREQ'],
    MEMORY: ['USAGE'],
    CLIENT: ['ID', 'GETNAME', 'INFO', 'LIST'],
};

/** Commands the provider refuses on every source, writable or not: they act on the whole server or run code. */
export const REFUSED_COMMANDS = new Set([
    'FLUSHDB', 'FLUSHALL', 'CONFIG', 'DEBUG', 'SHUTDOWN', 'EVAL', 'EVALSHA', 'SCRIPT', 'MODULE', 'REPLICAOF', 'SLAVEOF', 'MIGRATE', 'SELECT',
]);

/** Why a command is refused by the provider itself, or undefined when it may run. */
export function commandRefusal(command: string, args: string[]): string | undefined {
    if (REFUSED_COMMANDS.has(command)) {
        return `Command '${command}' is not allowed: it acts on the whole server or runs code`;
    }
    if (!ALLOWED_COMMANDS.has(command)) {
        return `Command '${command}' is not allowed. Allowed commands: ${[...ALLOWED_COMMANDS].join(', ')}`;
    }
    const subcommands = ALLOWED_SUBCOMMANDS[command];
    if (subcommands && !subcommands.includes(args[0]?.toUpperCase() ?? '')) {
        return `Command '${command}${args[0] ? ` ${args[0].toUpperCase()}` : ''}' is not allowed. Allowed: ${subcommands.map((s) => `${command} ${s}`).join(', ')}`;
    }
    if (command === 'KEYS' && args.length === 0) {
        return "Command 'KEYS' needs a pattern argument";
    }
    return undefined;
}

/** A flat `[a1, b1, a2, b2]` reply as pairs. */
function pairsOf(flat: unknown): [unknown, unknown][] {
    const list = Array.isArray(flat) ? flat : [];
    const pairs: [unknown, unknown][] = [];
    for (let i = 0; i + 1 < list.length; i += 2) pairs.push([list[i], list[i + 1]]);
    return pairs;
}

/** A score as a number when it reads back the same, else as the text Redis sent (`inf`, a long decimal). */
export function scoreOf(text: unknown): unknown {
    if (typeof text !== 'string') return text;
    const n = Number(text);
    return Number.isFinite(n) && String(n) === text ? n : text;
}

/** A stream entry list (`[[id, [field, value, ...]], ...]`) as one row per field. */
export function streamRows(entries: unknown): unknown[][] {
    const rows: unknown[][] = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!Array.isArray(entry)) continue;
        const [id, fields] = entry as [unknown, unknown];
        const pairs = pairsOf(fields);
        if (pairs.length === 0) rows.push([id, null, null]);
        for (const [field, value] of pairs) rows.push([id, field, value]);
    }
    return rows;
}

/** Convert a raw Redis response into tabular columns and rows based on the command type. */
export function normalizeResult(command: string, args: string[], result: unknown): { columns: string[]; rows: unknown[][] } {
    const cmd = command.toUpperCase();
    const withScores = args.some((a) => a.toUpperCase() === 'WITHSCORES');

    if (cmd === 'PING') {
        return { columns: ['property', 'value'], rows: [['response', result]] };
    }

    if (cmd === 'DBSIZE') {
        return { columns: ['property', 'value'], rows: [['dbsize', result]] };
    }

    if (cmd === 'INFO') {
        const rows: unknown[][] = [];
        if (typeof result === 'string') {
            for (const line of result.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith('#')) continue;
                const colonIdx = trimmed.indexOf(':');
                if (colonIdx === -1) continue;
                rows.push([trimmed.substring(0, colonIdx).trim(), trimmed.substring(colonIdx + 1).trim()]);
            }
        }
        return { columns: ['property', 'value'], rows };
    }

    if (cmd === 'HGETALL') {
        const rows: unknown[][] = [];
        if (result && typeof result === 'object' && !Array.isArray(result)) {
            for (const [field, value] of Object.entries(result as Record<string, string>)) {
                rows.push([field, value]);
            }
        } else if (Array.isArray(result)) {
            for (let i = 0; i + 1 < result.length; i += 2) {
                rows.push([result[i], result[i + 1]]);
            }
        }
        return { columns: ['field', 'value'], rows };
    }

    if (cmd === 'HKEYS') {
        const arr = Array.isArray(result) ? result : [];
        return { columns: ['field'], rows: arr.map((f) => [f]) };
    }

    if (cmd === 'HVALS') {
        const arr = Array.isArray(result) ? result : [];
        return { columns: ['value'], rows: arr.map((v) => [v]) };
    }

    if (cmd === 'HMGET') {
        const arr = Array.isArray(result) ? result : [];
        return { columns: ['field', 'value'], rows: arr.map((v, i) => [args[i + 1] ?? i, v]) };
    }

    if (cmd === 'HEXISTS') {
        return { columns: ['field', 'value'], rows: [[args[1] ?? '', result]] };
    }

    if (cmd === 'LRANGE') {
        const arr = Array.isArray(result) ? result : [];
        return { columns: ['index', 'value'], rows: arr.map((v, i) => [i, v]) };
    }

    if (cmd === 'LINDEX') {
        return { columns: ['index', 'value'], rows: [[Number(args[1] ?? 0), result]] };
    }

    if (cmd === 'SISMEMBER') {
        return { columns: ['member', 'value'], rows: [[args[1] ?? '', result]] };
    }

    if (cmd === 'LLEN' || cmd === 'SCARD' || cmd === 'HLEN' || cmd === 'ZCARD' || cmd === 'XLEN' || cmd === 'STRLEN') {
        return { columns: ['key', 'value'], rows: [[args[0] ?? '', result]] };
    }

    if (cmd === 'SMEMBERS' || (cmd === 'SRANDMEMBER' && Array.isArray(result))) {
        const arr = Array.isArray(result) ? result : [];
        return { columns: ['member'], rows: arr.map((m) => [m]) };
    }

    if (cmd === 'ZRANK' || cmd === 'ZREVRANK') {
        return { columns: ['member', 'rank'], rows: [[args[1] ?? '', result]] };
    }

    if (cmd === 'TIME') {
        const [seconds, microseconds] = Array.isArray(result) ? result : [];
        return { columns: ['property', 'value'], rows: [['seconds', seconds], ['microseconds', microseconds]] };
    }

    if (cmd === 'XREAD') {
        // [[stream, [[id, [field, value, ...]], ...]], ...] (a stream with no entries is left out by the server)
        const rows: unknown[][] = [];
        for (const stream of Array.isArray(result) ? result : []) {
            if (!Array.isArray(stream)) continue;
            for (const [id, field, value] of streamRows(stream[1])) rows.push([stream[0], id, field, value]);
        }
        return { columns: ['stream', 'id', 'field', 'value'], rows };
    }

    if (cmd === 'ZRANGE' || cmd === 'ZRANGEBYSCORE' || cmd === 'ZREVRANGE' || cmd === 'ZREVRANGEBYSCORE' || cmd === 'ZRANGEBYLEX') {
        const arr = Array.isArray(result) ? result : [];
        if (withScores) {
            return { columns: ['member', 'score'], rows: pairsOf(arr).map(([m, s]) => [m, scoreOf(s)]) };
        }
        return { columns: ['member'], rows: arr.map((m) => [m]) };
    }

    if (cmd === 'ZSCORE') {
        return { columns: ['member', 'score'], rows: [[args[1] ?? '', scoreOf(result)]] };
    }

    if (cmd === 'KEYS') {
        const arr = Array.isArray(result) ? result : [];
        return { columns: ['key'], rows: arr.map((k) => [k]) };
    }

    if (cmd === 'SCAN') {
        const arr = Array.isArray(result) ? result : [];
        const cursor = arr[0] ?? '0';
        const keys = Array.isArray(arr[1]) ? arr[1] : [];
        const rows: unknown[][] = [[cursor, '']];
        for (const k of keys) {
            rows.push(['', k]);
        }
        return { columns: ['cursor', 'key'], rows };
    }

    if (cmd === 'HSCAN' || cmd === 'SSCAN' || cmd === 'ZSCAN') {
        const arr = Array.isArray(result) ? result : [];
        const cursor = arr[0] ?? '0';
        const elements = Array.isArray(arr[1]) ? arr[1] : [];
        if (cmd === 'SSCAN') {
            return { columns: ['cursor', 'member'], rows: [[cursor, ''], ...elements.map((m) => ['', m])] };
        }
        // `NOVALUES` (Redis 7.4) makes a hash scan answer the fields only
        if (cmd === 'HSCAN' && args.some((a) => a.toUpperCase() === 'NOVALUES')) {
            return { columns: ['cursor', 'field'], rows: [[cursor, ''], ...elements.map((f) => ['', f])] };
        }
        const pairs = pairsOf(elements);
        if (cmd === 'HSCAN') {
            return { columns: ['cursor', 'field', 'value'], rows: [[cursor, '', ''], ...pairs.map(([f, v]) => ['', f, v])] };
        }
        return { columns: ['cursor', 'member', 'score'], rows: [[cursor, '', ''], ...pairs.map(([m, s]) => ['', m, scoreOf(s)])] };
    }

    if (cmd === 'XRANGE' || cmd === 'XREVRANGE') {
        return { columns: ['id', 'field', 'value'], rows: streamRows(result) };
    }

    if (cmd === 'OBJECT' || cmd === 'MEMORY') {
        return { columns: ['key', 'value'], rows: [[args[1] ?? '', result]] };
    }

    if (cmd === 'MGET') {
        const arr = Array.isArray(result) ? result : [];
        return { columns: ['key', 'value'], rows: arr.map((v, i) => [args[i] ?? i, v]) };
    }

    if (['DEL', 'EXISTS', 'EXPIRE', 'TTL', 'PTTL', 'INCR', 'DECR', 'INCRBY', 'DECRBY', 'APPEND', 'TYPE', 'HDEL', 'HMSET', 'LPOP', 'RPOP', 'SREM', 'ZREM', 'SETEX', 'PSETEX', 'SETNX', 'UNLINK', 'RENAME', 'PEXPIRE', 'EXPIREAT', 'PERSIST', 'LSET', 'LREM', 'SMOVE', 'ZINCRBY', 'INCRBYFLOAT', 'ZCOUNT'].includes(cmd)) {
        return { columns: ['key', 'value'], rows: [[args[0] ?? '', result]] };
    }

    if (cmd === 'HGET') {
        return { columns: ['key', 'value'], rows: [[args[1] ?? '', result]] };
    }

    if (cmd === 'GETRANGE') {
        return { columns: ['key', 'value'], rows: [[args[0] ?? '', result]] };
    }

    return { columns: ['key', 'value'], rows: [[args[0] ?? '', result]] };
}

/**
 * The `MATCH` pattern of an object listing. No text matches every key; text with a glob character (`*`, `?`, `[`)
 * is the pattern as written; plain text matches keys that contain it (the characters Redis reads as a glob escaped).
 */
export function listPattern(q: string | undefined): string {
    const text = q?.trim();
    if (!text) return '*';
    if (/[*?[]/.test(text)) return text;
    return `*${text.replace(/[\\*?[\]]/g, '\\$&')}*`;
}

/** The next stream id after `id` (`ms-seq`, or `ms` alone): for servers older than 6.2, which have no exclusive range. */
export function nextStreamId(id: string): string {
    const [ms, seq] = id.split('-');
    return `${ms}-${(BigInt(seq ?? '0') + 1n).toString()}`;
}

// ── Access ──────────────────────────────────────────────────────────

/** Commands that read, and commands that write, for an account that has them one by one instead of by category. */
const READ_COMMANDS = new Set(['get', 'mget', 'strlen', 'getrange', 'hget', 'hgetall', 'hkeys', 'hvals', 'hmget', 'hlen', 'hexists', 'hscan', 'lrange', 'llen', 'lindex', 'smembers', 'scard', 'sismember', 'sscan', 'zrange', 'zrangebyscore', 'zrevrange', 'zcard', 'zscore', 'zscan', 'xrange', 'xlen', 'exists', 'ttl', 'pttl', 'type', 'keys', 'scan', 'srandmember', 'zrangebylex', 'zrevrangebyscore', 'zrank', 'zrevrank', 'zcount', 'xrevrange', 'xread']);
const WRITE_COMMANDS = new Set(['set', 'mset', 'incr', 'decr', 'incrby', 'decrby', 'append', 'hset', 'hmset', 'hdel', 'lpush', 'rpush', 'lpop', 'rpop', 'sadd', 'srem', 'zadd', 'zrem', 'del', 'expire', 'xadd', 'setex', 'psetex', 'setnx', 'unlink', 'rename', 'pexpire', 'expireat', 'persist', 'lset', 'lrem', 'smove', 'zincrby', 'incrbyfloat']);

/** The rules of an ACL user, read from `ACL GETUSER` (the fields this provider uses, as text). */
export interface RedisAclUser {
    flags: string[];
    keys: string[];
    commands: string;
    channels: string;
    selectors: number;
}

/** Reads the flat reply of `ACL GETUSER` (alternating field names and values). Keys come as one text (`~a* ~b*`) or a list. */
export function aclUserOf(reply: unknown): RedisAclUser {
    const fields = new Map<string, unknown>();
    if (Array.isArray(reply)) for (let i = 0; i + 1 < reply.length; i += 2) fields.set(String(reply[i]), reply[i + 1]);
    const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : typeof value === 'string' && value.trim() ? value.trim().split(/\s+/) : []);
    const keys = list(fields.get('keys')).map((k) => (/^(%[A-Za-z]+~|~|allkeys)/.test(k) ? k : `~${k}`));
    const selectors = fields.get('selectors');
    return {
        flags: list(fields.get('flags')),
        keys,
        commands: Array.isArray(fields.get('commands')) ? (fields.get('commands') as unknown[]).join(' ') : String(fields.get('commands') ?? ''),
        channels: Array.isArray(fields.get('channels')) ? (fields.get('channels') as unknown[]).join(' ') : String(fields.get('channels') ?? ''),
        selectors: Array.isArray(selectors) ? selectors.length : 0,
    };
}

/** What a command rule list allows: everything but what it switched off, by category and by command. */
function evaluateCommands(rules: string, flags: string[]): { allows(category: string): boolean; individually(commands: Set<string>): boolean; unrestricted: boolean } {
    let all = flags.includes('allcommands');
    const categories = new Map<string, boolean>();
    const individual = new Map<string, boolean>();
    for (const token of rules.split(/\s+/).filter(Boolean)) {
        const lower = token.toLowerCase();
        if (lower === '+@all' || lower === 'allcommands') {
            all = true;
            categories.clear();
        } else if (lower === '-@all' || lower === 'nocommands') {
            all = false;
            categories.clear();
            individual.clear();
        } else if (lower.startsWith('+@') || lower.startsWith('-@')) {
            const allowed = lower[0] === '+';
            categories.set(lower.slice(2), allowed);
            // the administrative commands are a part of the dangerous ones
            if (lower === '+@dangerous' || lower === '-@dangerous') categories.set('admin', allowed);
        }
        else if (lower.startsWith('+')) individual.set(lower.slice(1).split('|')[0], true);
        else if (lower.startsWith('-')) individual.set(lower.slice(1).split('|')[0], false);
    }
    return {
        allows: (category) => (categories.has(category) ? categories.get(category)! : all),
        individually: (commands) => [...commands].some((c) => individual.get(c) === true),
        unrestricted: all && ![...categories.values()].includes(false),
    };
}

/** The key scope of one kind of access: `all` with a `*` pattern, `some` with other patterns, `none` without. */
function keyScope(user: RedisAclUser, kind: 'read' | 'write'): 'all' | 'some' | 'none' {
    const patterns = user.keys.filter((k) => k === 'allkeys' || k.startsWith('~') || (kind === 'read' ? /^%(R|RW|WR)~/.test(k) : /^%(W|RW|WR)~/.test(k)));
    if (user.flags.includes('allkeys') || patterns.some((k) => k === 'allkeys' || k === '~*' || /^%[A-Z]+~\*$/.test(k))) return 'all';
    return patterns.length > 0 ? 'some' : 'none';
}

/**
 * The access answer from `ACL WHOAMI`, `ACL GETUSER` and `INFO server`. How the summary is decided:
 * - read: the category `@read` allowed by the command rules (evaluated in order: `+@all`, `-@dangerous`, ...): `all`
 *   when the key patterns hold `*` (or the flag `allkeys`), `some` with other key patterns (`%R~` counts for reads, `%W~` for
 *   writes), `none` without keys; without the category but with some read commands switched on one by one it is `some`.
 * - write: the same with `@write`.
 * - ddl: always `no` (Redis has no schema).
 * - admin: `yes` when `@admin` or `@dangerous` is allowed, else `no`.
 * - superuser: all commands and all keys.
 * Without ACL support (Redis before 6) the words are `unknown`. Selectors (Redis 7) are not evaluated: a note says so.
 */
export function aclAccessOf(input: {
    whoami: string | undefined;
    user: RedisAclUser | undefined;
    info: string | undefined;
    notes: string[];
    unsupported?: boolean;
}): DataExplorerAccessResult {
    const version = /^redis_version:(.+)$/m.exec(input.info ?? '')?.[1]?.trim() ?? /^valkey_version:(.+)$/m.exec(input.info ?? '')?.[1]?.trim() ?? '';
    const product = /^server_name:valkey/m.test(input.info ?? '') ? 'Valkey' : 'Redis';
    const server = { product, version };
    const user = input.user;
    if (!user) {
        const notes = input.unsupported ? [...input.notes, 'This server has no ACL support (Redis 6 or later): who the connection is and what it may do cannot be told.'] : input.notes;
        return {
            account: { name: input.whoami ?? '(unknown)' },
            server,
            summary: { read: 'unknown', write: 'unknown', ddl: 'unknown', admin: 'unknown' },
            objects: [],
            notes,
        };
    }
    const commands = evaluateCommands(user.commands, user.flags);
    const levelOf = (category: string, kind: 'read' | 'write', known: Set<string>): DataExplorerAccessLevel => {
        if (!commands.allows(category)) return commands.individually(known) ? 'some' : 'none';
        return keyScope(user, kind);
    };
    const superuser = commands.unrestricted && keyScope(user, 'read') === 'all' && keyScope(user, 'write') === 'all';
    const notes = [...input.notes];
    if (user.selectors > 0) notes.push('The user has selectors (Redis 7), which are not evaluated: the summary reflects its root permissions only.');
    if (user.flags.includes('off')) notes.push('The user is disabled (flag off).');
    notes.push('Redis has no per-object list: the key patterns the account may use are in the grants.');
    return {
        account: { name: input.whoami ?? '(unknown)', superuser },
        server,
        summary: {
            read: levelOf('read', 'read', READ_COMMANDS),
            write: levelOf('write', 'write', WRITE_COMMANDS),
            ddl: 'no',
            admin: commands.allows('admin') || commands.allows('dangerous') ? 'yes' : 'no',
        },
        objects: [],
        grants: [`flags: ${user.flags.join(' ')}`, `keys: ${user.keys.join(' ')}`, `channels: ${user.channels}`, `commands: ${user.commands}`],
        notes,
    };
}
