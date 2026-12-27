/**
 * The Redis data explorer provider over a fake `ioredis`: the workbench operations (objects by `SCAN`, describe,
 * browse by type with cursors, count), the read commands the data explorer policy allows, the commands the
 * provider refuses, and cancel. The fake keeps a small keyspace and records every command as an argument array.
 * Nothing here talks to a Redis server.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import {
    DataExplorerExecutionContext,
    DataExplorerLanguage,
    DataExplorerObject,
    DataExplorerOperationContext,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
} from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { RedisDataExplorerProvider, decodeReply } from '../../plugins/data-explorer-redis/redis-data-explorer-provider';
import { commandRefusal } from '../../plugins/data-explorer-redis/redis-support';
import { redisReadOnlyError } from '../../plugins/data-explorer/policy/redis-policy';

type Entry = { type: string; value: any; ttl?: number; encoding?: string; memory?: number };

const h = vi.hoisted(() => {
    const state = {
        /** Every command sent, as the argument array the client got. */
        log: [] as string[][],
        /** Every pipeline sent, as its list of argument arrays. */
        pipelines: [] as string[][][],
        disconnects: 0,
        connections: 0,
        db: {} as Record<string, any>,
        /** A hook that may answer (or throw) before the keyspace does. */
        before: undefined as undefined | ((args: string[]) => unknown),
        /** Keys one SCAN / HSCAN / SSCAN / ZSCAN call returns at most. */
        scanPage: 3,
    };
    return { state };
});

function globToRegExp(pattern: string): RegExp {
    let out = '^';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '\\') out += (pattern[++i] ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        else if (c === '*') out += '[\\s\\S]*';
        else if (c === '?') out += '[\\s\\S]';
        else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`${out}$`);
}

/** The fake server: answers a command from the keyspace in `h.state.db`. */
function respond(args: string[]): unknown {
    const { state } = h;
    if (state.before) {
        const answer = state.before(args);
        if (answer !== undefined) return answer;
    }
    const [command, ...rest] = args;
    const entry = (key: string): Entry | undefined => state.db[key];
    switch (command.toUpperCase()) {
        case 'SCAN': {
            const [cursor, , pattern] = rest;
            const keys = Object.keys(state.db);
            const from = Number(cursor);
            const slice = keys.slice(from, from + state.scanPage);
            const next = from + state.scanPage >= keys.length ? '0' : String(from + state.scanPage);
            const re = globToRegExp(pattern);
            return [next, slice.filter((k) => re.test(k))];
        }
        case 'TYPE':
            return entry(rest[0])?.type ?? 'none';
        case 'TTL':
            return entry(rest[0])?.ttl ?? -1;
        case 'PTTL':
            return (entry(rest[0])?.ttl ?? -1) * 1000;
        case 'OBJECT':
            return entry(rest[1])?.encoding ?? 'raw';
        case 'MEMORY':
            return entry(rest[1])?.memory ?? 64;
        case 'STRLEN':
            return String(entry(rest[0])!.value).length;
        case 'HLEN':
            return Object.keys(entry(rest[0])!.value).length;
        case 'LLEN':
        case 'SCARD':
        case 'ZCARD':
        case 'XLEN':
            return (entry(rest[0])!.value as unknown[]).length;
        case 'GETRANGE':
            return String(entry(rest[0])!.value).slice(Number(rest[1]), Number(rest[2]) + 1);
        case 'HSCAN': {
            const flat = Object.entries(entry(rest[0])!.value as Record<string, string>).flat();
            const from = Number(rest[1]);
            const take = state.scanPage * 2;
            return [from + take >= flat.length ? '0' : String(from + take), flat.slice(from, from + take)];
        }
        case 'SSCAN': {
            const members = entry(rest[0])!.value as string[];
            const from = Number(rest[1]);
            return [from + state.scanPage >= members.length ? '0' : String(from + state.scanPage), members.slice(from, from + state.scanPage)];
        }
        case 'ZSCAN': {
            const flat = (entry(rest[0])!.value as [string, string][]).flat();
            const from = Number(rest[1]);
            const take = state.scanPage * 2;
            return [from + take >= flat.length ? '0' : String(from + take), flat.slice(from, from + take)];
        }
        case 'LRANGE':
            return (entry(rest[0])!.value as string[]).slice(Number(rest[1]), Number(rest[2]) + 1);
        case 'XRANGE': {
            const entries = entry(rest[0])!.value as [string, string[]][];
            const start = rest[1];
            const count = Number(rest[4]);
            const after = (id: string): boolean => {
                if (start === '-') return true;
                if (start.startsWith('(')) return id > start.slice(1);
                return id >= start;
            };
            return entries.filter(([id]) => after(id)).slice(0, count);
        }
        case 'PING':
            return 'PONG';
        default:
            return 'OK';
    }
}

vi.mock('ioredis', () => {
    const Fake = vi.fn(function (this: any) {
        h.state.connections++;
        this.call = (...args: string[]) => {
            h.state.log.push(args);
            return Promise.resolve().then(() => respond(args));
        };
        // The real client: `pipeline(commands)` looks each command up on the pipeline by its name as written, so an
        // upper-case name ('TYPE') finds nothing and throws "Cannot read properties of undefined (reading 'apply')".
        // Only `pipeline()` followed by `.callBuffer(...)` works with every command.
        // the real client's `callBuffer` answers bytes: text replies as Buffers, numbers as numbers
        const toBytes = (reply: unknown): unknown => (typeof reply === 'string' ? Buffer.from(reply, 'utf8') : Array.isArray(reply) ? reply.map(toBytes) : reply);
        this.callBuffer = (...args: string[]) => this.call(...args).then(toBytes);
        this.pipeline = (commands?: string[][]) => {
            if (commands !== undefined) {
                throw new TypeError("Cannot read properties of undefined (reading 'apply')");
            }
            const queued: string[][] = [];
            h.state.pipelines.push(queued);
            const pipe = {
                callBuffer: (...args: string[]) => {
                    queued.push(args);
                    return pipe;
                },
                exec: async () =>
                    queued.map((c) => {
                        h.state.log.push(c);
                        try {
                            return [null, toBytes(respond(c))];
                        } catch (error) {
                            return [error, undefined];
                        }
                    }),
            };
            return pipe;
        };
        this.disconnect = () => {
            h.state.disconnects++;
        };
        this.scan = async () => ['0', []];
    });
    return { default: Fake };
});

const OPTIONS: DataExplorerProviderOptions = {
    name: 'redis',
    description: 'Redis',
    language: DataExplorerLanguage.Redis,
    defaultOutputFormat: DataExplorerOutputFormat.Json,
    maxRows: 1000,
} as DataExplorerProviderOptions;

function provider(): RedisDataExplorerProvider {
    return new RedisDataExplorerProvider({ connectionString: 'redis://localhost:6379' });
}

function opctx(extra: Partial<DataExplorerOperationContext> = {}): DataExplorerOperationContext {
    return { options: OPTIONS, maxRows: 1000, ...extra };
}

function ctx(query: string, extra: Partial<DataExplorerExecutionContext> = {}): DataExplorerExecutionContext {
    return { query, parameters: {}, options: OPTIONS, ...extra } as DataExplorerExecutionContext;
}

const key = (name: string, subtype?: string): DataExplorerObject => ({ name, label: name, type: 'key', ...(subtype ? { subtype } : {}) });
const commands = (name: string): string[][] => h.state.log.filter((c) => c[0].toUpperCase() === name);

beforeEach(() => {
    const { state } = h;
    state.log = [];
    state.pipelines = [];
    state.disconnects = 0;
    state.connections = 0;
    state.before = undefined;
    state.scanPage = 3;
    state.db = {
        'user:1': { type: 'hash', value: { name: 'Ann', age: '31', city: 'Oslo', zip: '0150', plan: 'pro' }, ttl: 3600, encoding: 'hashtable', memory: 312 },
        'user:2': { type: 'hash', value: { name: 'Bo' } },
        tags: { type: 'set', value: ['a', 'b', 'c', 'd', 'e'] },
        board: { type: 'zset', value: [['ann', '10'], ['bo', '2.5'], ['cy', 'inf'], ['di', '7']] },
        queue: { type: 'list', value: ['j1', 'j2', 'j3', 'j4', 'j5', 'j6', 'j7'] },
        log: { type: 'stream', value: [['1-1', ['a', '1']], ['1-2', ['a', '2', 'b', '3']], ['2-0', ['c', '4']]] },
        greeting: { type: 'string', value: 'hello' },
        'odd key "x"\n*': { type: 'string', value: 'odd' },
    };
});

// ── objects ─────────────────────────────────────────────────────────

describe('listObjectsAsync', () => {
    it('declares cursor browsing, no sort, request cancel', () => {
        expect(provider().capabilities).toEqual({ browse: 'cursor', browseSort: false, cancel: 'request', parameters: false });
    });

    it('scans with MATCH * and COUNT 200 when there is no q, and answers items with the type as subtype', async () => {
        const page = await provider().listObjectsAsync({ size: 3 }, opctx());
        expect(commands('SCAN')[0]).toEqual(['SCAN', '0', 'MATCH', '*', 'COUNT', '200']);
        expect(page.total).toBeUndefined();
        expect(page.items[0]).toEqual({ name: 'user:1', label: 'user:1', type: 'key', subtype: 'hash' });
        expect(page.items.map((i) => i.subtype)).toEqual(['hash', 'hash', 'set']);
    });

    it('scans again until size keys are collected and never returns more than size (found against a real server: a page held 17 keys for size 7)', async () => {
        const page = await provider().listObjectsAsync({ size: 7 }, opctx());
        expect(commands('SCAN').map((c) => c[1])).toEqual(['0', '3', '6']);
        expect(page.items).toHaveLength(7);
        // the last scan call gave 2 keys and 1 was shown: the next page repeats that call and skips it
        expect(page.nextCursor).toBe('6:1');
        const rest = await provider().listObjectsAsync({ size: 7, cursor: page.nextCursor }, opctx());
        expect(commands('SCAN').at(-1)![1]).toBe('6');
        expect(rest.items.map((i) => i.name)).toEqual(['odd key "x"\n*']);
        expect(rest.nextCursor).toBeUndefined();
    });

    it('answers nextCursor and continues from it, every key exactly once, no page above size', async () => {
        const first = await provider().listObjectsAsync({ size: 2 }, opctx());
        expect(first.items.map((i) => i.name)).toEqual(['user:1', 'user:2']);
        expect(first.nextCursor).toBe('0:2');
        const seen = first.items.map((i) => i.name);
        let cursor = first.nextCursor;
        let pages = 1;
        while (cursor) {
            const page = await provider().listObjectsAsync({ size: 2, cursor }, opctx());
            expect(page.items.length).toBeLessThanOrEqual(2);
            seen.push(...page.items.map((i) => i.name));
            cursor = page.nextCursor;
            pages++;
            expect(pages).toBeLessThan(20);
        }
        expect(seen).toEqual(['user:1', 'user:2', 'tags', 'board', 'queue', 'log', 'greeting', 'odd key "x"\n*']);
    });

    it('a plain scan cursor is still a valid cursor, and so is the empty one', async () => {
        const page = await provider().listObjectsAsync({ size: 2, cursor: '3' }, opctx());
        expect(commands('SCAN').at(-1)![1]).toBe('3');
        expect(page.items.length).toBeGreaterThan(0);
        await provider().listObjectsAsync({ size: 2, cursor: '' }, opctx());
        await expect(provider().listObjectsAsync({ cursor: '3; FLUSHALL' }, opctx())).rejects.toThrow(/cursor is not valid/);
    });

    it('turns plain text into *text* and escapes the glob characters of the text', async () => {
        await provider().listObjectsAsync({ q: 'user' }, opctx());
        expect(commands('SCAN')[0][3]).toBe('*user*');
        await provider().listObjectsAsync({ q: 'a\\b' }, opctx());
        expect(commands('SCAN').at(-1)![3]).toBe('*a\\\\b*');
    });

    it('uses q as given when it holds * ? or [', async () => {
        await provider().listObjectsAsync({ q: 'user:?' }, opctx());
        await provider().listObjectsAsync({ q: 'user:*' }, opctx());
        await provider().listObjectsAsync({ q: 'u[sx]er*' }, opctx());
        await provider().listObjectsAsync({ q: 'u[sx' }, opctx());
        expect(commands('SCAN').map((c) => c[3])).toEqual(expect.arrayContaining(['user:?', 'user:*', 'u[sx]er*', 'u[sx']));
        expect(commands('SCAN').every((c) => !c[3].startsWith('**'))).toBe(true);
    });

    it('lists the keys a pattern matches', async () => {
        h.state.scanPage = 100;
        const page = await provider().listObjectsAsync({ q: 'user' }, opctx());
        expect(page.items.map((i) => i.name)).toEqual(['user:1', 'user:2']);
    });

    it('lists a key with spaces, quotes, a newline and * and escapes it nowhere', async () => {
        h.state.scanPage = 100;
        const page = await provider().listObjectsAsync({}, opctx());
        const odd = page.items.find((i) => i.name === 'odd key "x"\n*')!;
        expect(odd).toBeDefined();
        const typeCommands = h.state.pipelines[0];
        expect(typeCommands).toContainEqual(['TYPE', 'odd key "x"\n*']);
    });

    it('gives a key SCAN returned twice once', async () => {
        const answers = [['5', ['a', 'b']], ['0', ['b', 'c', 'a']]];
        h.state.before = (args) => (args[0] === 'SCAN' ? answers.shift() : undefined);
        const page = await provider().listObjectsAsync({ size: 50 }, opctx());
        expect(page.items.map((i) => i.name)).toEqual(['a', 'b', 'c']);
    });

    it('asks the type of every key in one pipeline', async () => {
        h.state.scanPage = 100;
        await provider().listObjectsAsync({}, opctx());
        expect(h.state.pipelines).toHaveLength(1);
        expect(h.state.pipelines[0]).toHaveLength(8);
        expect(h.state.pipelines[0].every((c) => c[0] === 'TYPE' && c.length === 2)).toBe(true);
    });

    it('stops after 20 round trips and hands back the cursor', async () => {
        let n = 0;
        h.state.before = (args) => (args[0] === 'SCAN' ? [String(++n), []] : undefined);
        const page = await provider().listObjectsAsync({ size: 50 }, opctx());
        expect(commands('SCAN')).toHaveLength(20);
        expect(page.items).toEqual([]);
        expect(page.nextCursor).toBe('20');
    });

    it('refuses a cursor that is not digits and sends nothing', async () => {
        for (const cursor of ['abc', '1 2', '1;FLUSHALL', '-1', '1.5', '']) {
            if (cursor === '') continue;
            await expect(provider().listObjectsAsync({ cursor }, opctx())).rejects.toThrow(/cursor/i);
        }
        expect(h.state.log).toEqual([]);
    });

    it('never issues KEYS', async () => {
        const p = provider();
        await p.listObjectsAsync({ q: 'x' }, opctx());
        await p.resolveObjectAsync('user:1', opctx());
        await p.describeObjectAsync(key('user:1', 'hash'), opctx());
        for (const name of ['user:1', 'tags', 'board', 'queue', 'log', 'greeting']) {
            await p.browseObjectAsync(key(name, h.state.db[name].type), { object: name, size: 5 }, undefined, opctx());
            await p.countObjectAsync(key(name, h.state.db[name].type), opctx());
        }
        await p.getSchemaAsync(OPTIONS);
        expect(h.state.log.some((c) => c[0].toUpperCase() === 'KEYS')).toBe(false);
    });

    it('closes the connection after every call, also after a failure', async () => {
        await provider().listObjectsAsync({}, opctx());
        h.state.before = (args) => {
            if (args[0] === 'SCAN') throw new Error('boom');
            return undefined;
        };
        await expect(provider().listObjectsAsync({}, opctx())).rejects.toThrow('boom');
        expect(h.state.disconnects).toBe(2);
        expect(h.state.connections).toBe(2);
    });

    it('stops a scan loop when the signal aborts and rejects', async () => {
        const controller = new AbortController();
        let n = 0;
        h.state.before = (args) => {
            if (args[0] !== 'SCAN') return undefined;
            if (++n === 2) controller.abort();
            return [String(n), []];
        };
        await expect(provider().listObjectsAsync({ size: 50 }, opctx({ signal: controller.signal }))).rejects.toThrow(/abort/i);
        expect(commands('SCAN')).toHaveLength(2);
        expect(h.state.disconnects).toBe(1);
    });

    it('rejects before connecting when the signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(provider().listObjectsAsync({}, opctx({ signal: controller.signal }))).rejects.toThrow(/abort/i);
        expect(h.state.connections).toBe(0);
    });
});

describe('resolveObjectAsync', () => {
    it('answers the key with its type from TYPE, without scanning', async () => {
        const found = await provider().resolveObjectAsync('user:1', opctx());
        expect(found).toEqual({ name: 'user:1', label: 'user:1', type: 'key', subtype: 'hash' });
        expect(h.state.log).toEqual([['TYPE', 'user:1']]);
    });

    it('answers undefined for a key that does not exist', async () => {
        expect(await provider().resolveObjectAsync('nope', opctx())).toBeUndefined();
    });

    it('sends a hostile name as one argument', async () => {
        const name = 'a b"c\'d\ne*f';
        await provider().resolveObjectAsync(name, opctx());
        expect(h.state.log).toEqual([['TYPE', name]]);
    });
});

// ── describe ────────────────────────────────────────────────────────

describe('describeObjectAsync', () => {
    const props = (d: { properties: { name: string; value: string }[] }) => Object.fromEntries(d.properties.map((p) => [p.name, p.value]));

    it('describes a hash in one pipeline', async () => {
        const d = await provider().describeObjectAsync(key('user:1', 'hash'), opctx());
        expect(h.state.pipelines).toHaveLength(1);
        expect(h.state.pipelines[0]).toEqual([
            ['TYPE', 'user:1'],
            ['TTL', 'user:1'],
            ['PTTL', 'user:1'],
            ['OBJECT', 'ENCODING', 'user:1'],
            ['MEMORY', 'USAGE', 'user:1'],
            ['HLEN', 'user:1'],
        ]);
        expect(props(d)).toEqual({ type: 'hash', ttl: '3600 s', encoding: 'hashtable', memory: '312 bytes', length: '5' });
        expect(d.fields.map((f) => f.name)).toEqual(['field', 'value']);
        expect(d.indexes).toEqual([]);
        expect(d.references).toEqual([]);
    });

    it('says no expiry for a TTL of -1', async () => {
        const d = await provider().describeObjectAsync(key('greeting', 'string'), opctx());
        expect(props(d).ttl).toBe('no expiry');
    });

    it('omits a property whose command failed (MEMORY disabled)', async () => {
        h.state.before = (args) => {
            if (args[0] === 'MEMORY') throw new Error('ERR unknown command `MEMORY`');
            return undefined;
        };
        const d = await provider().describeObjectAsync(key('tags', 'set'), opctx());
        expect(props(d)).toEqual({ type: 'set', ttl: 'no expiry', encoding: 'raw', length: '5' });
    });

    it.each([
        ['greeting', 'string', 'STRLEN', ['value']],
        ['user:1', 'hash', 'HLEN', ['field', 'value']],
        ['queue', 'list', 'LLEN', ['index', 'value']],
        ['tags', 'set', 'SCARD', ['member']],
        ['board', 'zset', 'ZCARD', ['member', 'score']],
        ['log', 'stream', 'XLEN', ['id', 'field', 'value']],
    ])('describes %s (%s) with %s and the shape of its value', async (name, type, lengthCommand, fields) => {
        const d = await provider().describeObjectAsync(key(name, type), opctx());
        expect(h.state.pipelines[0].at(-1)![0]).toBe(lengthCommand);
        expect(d.fields.map((f) => f.name)).toEqual(fields);
        expect(Number(props(d).length)).toBeGreaterThan(0);
    });

    it('asks TYPE first when the object has no subtype', async () => {
        await provider().describeObjectAsync(key('tags'), opctx());
        expect(h.state.log[0]).toEqual(['TYPE', 'tags']);
        expect(h.state.pipelines[0].at(-1)).toEqual(['SCARD', 'tags']);
    });

    it('rejects a key that is gone', async () => {
        await expect(provider().describeObjectAsync(key('gone', 'string'), opctx())).rejects.toThrow(/does not exist/);
    });
});

// ── browse ──────────────────────────────────────────────────────────

describe('browseObjectAsync', () => {
    it('reads a string as one row with GETRANGE and STRLEN in one pipeline', async () => {
        const r = await provider().browseObjectAsync(key('greeting', 'string'), { object: 'greeting', size: 50 }, undefined, opctx());
        expect(h.state.pipelines[0]).toEqual([['GETRANGE', 'greeting', '0', '1048575'], ['STRLEN', 'greeting']]);
        expect(r.columns).toEqual(['value']);
        expect(r.rows).toEqual([['hello']]);
        expect(r.truncated).toBe(false);
        expect(r.nextCursor).toBeUndefined();
    });

    it('cuts a string longer than 1 MB and says so', async () => {
        h.state.db.big = { type: 'string', value: 'x'.repeat(1048576 + 10) };
        const r = await provider().browseObjectAsync(key('big', 'string'), { object: 'big', size: 50 }, undefined, opctx());
        expect((r.rows[0][0] as string).length).toBe(1048576);
        expect(r.truncated).toBe(true);
    });

    it('pages a hash with HSCAN and its cursor', async () => {
        const first = await provider().browseObjectAsync(key('user:1', 'hash'), { object: 'user:1', size: 3 }, undefined, opctx());
        expect(commands('HSCAN')[0]).toEqual(['HSCAN', 'user:1', '0', 'COUNT', '3']);
        expect(first.columns).toEqual(['field', 'value']);
        expect(first.rows).toEqual([['name', 'Ann'], ['age', '31'], ['city', 'Oslo']]);
        expect(first.nextCursor).toBe('6');
        const second = await provider().browseObjectAsync(key('user:1', 'hash'), { object: 'user:1', size: 3, cursor: first.nextCursor }, undefined, opctx());
        expect(commands('HSCAN')[1]).toEqual(['HSCAN', 'user:1', '6', 'COUNT', '3']);
        expect(second.rows).toEqual([['zip', '0150'], ['plan', 'pro']]);
        expect(second.nextCursor).toBeUndefined();
        expect(first.size).toBe(3);
        expect(first.total).toBeUndefined();
    });

    it('pages a set with SSCAN', async () => {
        const first = await provider().browseObjectAsync(key('tags', 'set'), { object: 'tags', size: 3 }, undefined, opctx());
        expect(commands('SSCAN')[0]).toEqual(['SSCAN', 'tags', '0', 'COUNT', '3']);
        expect(first.columns).toEqual(['member']);
        expect(first.rows).toEqual([['a'], ['b'], ['c']]);
        const second = await provider().browseObjectAsync(key('tags', 'set'), { object: 'tags', size: 3, cursor: first.nextCursor }, undefined, opctx());
        expect(second.rows).toEqual([['d'], ['e']]);
        expect(second.nextCursor).toBeUndefined();
    });

    it('pages a sorted set with ZSCAN and numeric scores where they read back the same', async () => {
        const first = await provider().browseObjectAsync(key('board', 'zset'), { object: 'board', size: 3 }, undefined, opctx());
        expect(commands('ZSCAN')[0]).toEqual(['ZSCAN', 'board', '0', 'COUNT', '3']);
        expect(first.columns).toEqual(['member', 'score']);
        expect(first.rows).toEqual([['ann', 10], ['bo', 2.5], ['cy', 'inf']]);
        const second = await provider().browseObjectAsync(key('board', 'zset'), { object: 'board', size: 3, cursor: first.nextCursor }, undefined, opctx());
        expect(second.rows).toEqual([['di', 7]]);
        expect(second.nextCursor).toBeUndefined();
    });

    it('pages a list with LRANGE offsets (one item more tells there is a next page)', async () => {
        const first = await provider().browseObjectAsync(key('queue', 'list'), { object: 'queue', size: 3 }, undefined, opctx());
        expect(commands('LRANGE')[0]).toEqual(['LRANGE', 'queue', '0', '3']);
        expect(first.columns).toEqual(['index', 'value']);
        expect(first.rows).toEqual([[0, 'j1'], [1, 'j2'], [2, 'j3']]);
        expect(first.nextCursor).toBe('3');
        const second = await provider().browseObjectAsync(key('queue', 'list'), { object: 'queue', size: 3, cursor: '3' }, undefined, opctx());
        expect(commands('LRANGE')[1]).toEqual(['LRANGE', 'queue', '3', '6']);
        expect(second.rows).toEqual([[3, 'j4'], [4, 'j5'], [5, 'j6']]);
        expect(second.nextCursor).toBe('6');
        const third = await provider().browseObjectAsync(key('queue', 'list'), { object: 'queue', size: 3, cursor: '6' }, undefined, opctx());
        expect(third.rows).toEqual([[6, 'j7']]);
        expect(third.nextCursor).toBeUndefined();
    });

    it('pages a stream with XRANGE and the last id as an exclusive cursor, one row per field', async () => {
        const first = await provider().browseObjectAsync(key('log', 'stream'), { object: 'log', size: 2 }, undefined, opctx());
        expect(commands('XRANGE')[0]).toEqual(['XRANGE', 'log', '-', '+', 'COUNT', '3']);
        expect(first.columns).toEqual(['id', 'field', 'value']);
        expect(first.rows).toEqual([['1-1', 'a', '1'], ['1-2', 'a', '2'], ['1-2', 'b', '3']]);
        expect(first.nextCursor).toBe('(1-2');
        const second = await provider().browseObjectAsync(key('log', 'stream'), { object: 'log', size: 2, cursor: first.nextCursor }, undefined, opctx());
        expect(commands('XRANGE')[1]).toEqual(['XRANGE', 'log', '(1-2', '+', 'COUNT', '3']);
        expect(second.rows).toEqual([['2-0', 'c', '4']]);
        expect(second.nextCursor).toBeUndefined();
    });

    it('reads a stream page from the incremented id on a server without exclusive ranges', async () => {
        h.state.before = (args) => {
            if (args[0] === 'XRANGE' && args[2].startsWith('(')) throw new Error('ERR Invalid stream ID specified as stream command argument');
            return undefined;
        };
        const r = await provider().browseObjectAsync(key('log', 'stream'), { object: 'log', size: 5, cursor: '(1-2' }, undefined, opctx());
        expect(commands('XRANGE').map((c) => c[2])).toEqual(['(1-2', '1-3']);
        expect(r.rows).toEqual([['2-0', 'c', '4']]);
    });

    it('does not retry other stream errors', async () => {
        h.state.before = (args) => {
            if (args[0] === 'XRANGE') throw new Error('WRONGTYPE nope');
            return undefined;
        };
        await expect(provider().browseObjectAsync(key('log', 'stream'), { object: 'log', size: 5, cursor: '(1-2' }, undefined, opctx())).rejects.toThrow('WRONGTYPE');
        expect(commands('XRANGE')).toHaveLength(1);
    });

    it('answers one row for a type it does not know', async () => {
        const r = await provider().browseObjectAsync(key('m', 'ReJSON-RL'), { object: 'm', size: 5 }, undefined, opctx());
        expect(r.rows).toEqual([['(unsupported type ReJSON-RL)']]);
        expect(r.columns).toEqual(['value']);
    });

    it('asks TYPE when the object has no subtype', async () => {
        const r = await provider().browseObjectAsync(key('tags'), { object: 'tags', size: 2 }, undefined, opctx());
        expect(h.state.log[0]).toEqual(['TYPE', 'tags']);
        expect(r.rows).toHaveLength(3);
    });

    it('keeps only the columns asked for', async () => {
        const r = await provider().browseObjectAsync(key('user:1', 'hash'), { object: 'user:1', size: 2 }, ['field'], opctx());
        expect(r.columns).toEqual(['field']);
        expect(r.rows).toEqual([['name'], ['age'], ['city']]);
    });

    it('refuses an invalid cursor for each type before sending anything', async () => {
        for (const [name, type] of [['user:1', 'hash'], ['tags', 'set'], ['board', 'zset'], ['queue', 'list']]) {
            await expect(provider().browseObjectAsync(key(name, type), { object: name, size: 2, cursor: '0 MATCH *' }, undefined, opctx())).rejects.toThrow(/cursor/i);
        }
        await expect(provider().browseObjectAsync(key('log', 'stream'), { object: 'log', size: 2, cursor: '1-1 + COUNT 1' }, undefined, opctx())).rejects.toThrow(/cursor/i);
        expect(h.state.log).toEqual([]);
    });

    it('sends a key with spaces, quotes, a newline and * as one argument in every browse', async () => {
        const name = 'odd "k" \'x\'\n*';
        h.state.db[name] = { type: 'hash', value: { f: 'v' } };
        h.state.db['l ' + name] = { type: 'list', value: ['a'] };
        h.state.db['s ' + name] = { type: 'set', value: ['a'] };
        h.state.db['z ' + name] = { type: 'zset', value: [['a', '1']] };
        h.state.db['x ' + name] = { type: 'stream', value: [['1-1', ['a', '1']]] };
        h.state.db['t ' + name] = { type: 'string', value: 'a' };
        const p = provider();
        for (const prefix of ['', 'l ', 's ', 'z ', 'x ', 't ']) {
            const k = prefix + name;
            await p.resolveObjectAsync(k, opctx());
            await p.browseObjectAsync(key(k, h.state.db[k].type), { object: k, size: 2 }, undefined, opctx());
            await p.countObjectAsync(key(k, h.state.db[k].type), opctx());
            await p.describeObjectAsync(key(k, h.state.db[k].type), opctx());
        }
        const keyed = h.state.log.filter((c) => c.some((a) => a.endsWith(name)));
        expect(keyed.length).toBeGreaterThan(20);
        for (const c of keyed) {
            // the key is exactly one argument of the array
            expect(c.filter((a) => a.endsWith(name))).toHaveLength(1);
            expect(c.every((a) => !a.includes(' ') || a.endsWith(name))).toBe(true);
        }
    });
});

// ── count ───────────────────────────────────────────────────────────

describe('countObjectAsync', () => {
    it.each([
        ['greeting', 'string', null, 1],
        ['user:1', 'hash', 'HLEN', 5],
        ['queue', 'list', 'LLEN', 7],
        ['tags', 'set', 'SCARD', 5],
        ['board', 'zset', 'ZCARD', 4],
        ['log', 'stream', 'XLEN', 3],
    ])('counts %s (%s) with %s', async (name, type, command, count) => {
        const answer = await provider().countObjectAsync(key(name, type), opctx());
        expect(answer).toEqual({ count, estimated: false });
        // a string is one row, as browse returns it: nothing is asked of Redis (the length is in describe's properties)
        expect(h.state.log).toEqual(command ? [[command, name]] : []);
    });

    it('refuses a type it cannot count', async () => {
        await expect(provider().countObjectAsync(key('m', 'ReJSON-RL'), opctx())).rejects.toThrow(/not supported/);
    });
});

// ── execute ─────────────────────────────────────────────────────────

describe('replies read as bytes (found against a real server: a binary value arrived as replacement characters, INCR past 2^53 as a rounded number)', () => {
    it('decodeReply turns valid UTF-8 into text, keeps other bytes as a Buffer and decodes arrays inside', () => {
        const binary = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
        expect(decodeReply(Buffer.from('zażółć 日本語 🙂'))).toBe('zażółć 日本語 🙂');
        expect(decodeReply(binary)).toBe(binary);
        expect(decodeReply([Buffer.from('a'), [binary, 7], null])).toEqual(['a', [binary, 7], null]);
        expect(decodeReply(Buffer.alloc(0))).toBe('');
        expect(decodeReply(12)).toBe(12);
    });

    it('answers binary data as bytes through execute', async () => {
        h.state.db.blob = { type: 'string', value: '' };
        // GET is read through GETRANGE, with the length and whether the key exists
        h.state.before = (args) => (args[0].toUpperCase() === 'GETRANGE' ? Buffer.from([0xde, 0xad, 0xbe, 0xef]) : args[0].toUpperCase() === 'STRLEN' ? 4 : args[0].toUpperCase() === 'EXISTS' ? 1 : undefined);
        const r = await provider().executeAsync(ctx('GET blob'));
        expect(r.rows).toHaveLength(1);
        expect(Buffer.isBuffer((r.rows[0] as unknown[])[1])).toBe(true);
    });

    it('reads INCR and DECR past 2^53 from the key, whose text is exact', async () => {
        h.state.before = (args) => {
            const command = args[0].toUpperCase();
            if (command === 'INCR') return 9007199254740992;
            if (command === 'DECR') return -9007199254740992;
            if (command === 'GET') return args[1] === 'n' ? '9007199254740993' : '-9007199254740993';
            return undefined;
        };
        // a bigint: the engine then writes the exact digits and names the type `bigint`
        expect((await provider().executeAsync(ctx('INCR n'))).rows).toEqual([['n', 9007199254740993n]]);
        expect((await provider().executeAsync(ctx('DECR m'))).rows).toEqual([['m', -9007199254740993n]]);
        h.state.before = (args) => (args[0].toUpperCase() === 'INCR' ? 41 : undefined);
        const small = await provider().executeAsync(ctx('INCR n'));
        expect(small.rows).toEqual([['n', 41]]);
        expect(commands('GET')).toHaveLength(2);
    });
});

describe('executeAsync', () => {
    const run = async (query: string, answer?: unknown) => {
        if (typeof answer === 'function') h.state.before = answer as (args: string[]) => unknown;
        else if (answer !== undefined) h.state.before = () => answer;
        return provider().executeAsync(ctx(query));
    };

    it('runs the read commands the policy allows and answers lower-case columns', async () => {
        const cases: [string, unknown, string[], unknown[][]][] = [
            ['STRLEN k', 5, ['key', 'value'], [['k', 5]]],
            ['GETRANGE k 0 2', 'hel', ['key', 'value'], [['k', 'hel']]],
            ['HMGET h a b', ['1', null], ['field', 'value'], [['a', '1'], ['b', null]]],
            ['HLEN h', 2, ['key', 'value'], [['h', 2]]],
            ['HEXISTS h a', 1, ['field', 'value'], [['a', 1]]],
            ['LINDEX l 2', 'x', ['index', 'value'], [[2, 'x']]],
            ['SISMEMBER s m', 1, ['member', 'value'], [['m', 1]]],
            ['ZREVRANGE z 0 -1', (args: string[]) => (args[0] === 'ZCARD' ? 2 : ['b', 'a']), ['member'], [['b'], ['a']]],
            ['ZRANGE z 0 -1 WITHSCORES', (args: string[]) => (args[0] === 'ZCARD' ? 2 : ['a', '1', 'b', '2.5']), ['member', 'score'], [['a', 1], ['b', 2.5]]],
            ['ZCARD z', 2, ['key', 'value'], [['z', 2]]],
            ['ZSCORE z a', '1', ['member', 'score'], [['a', 1]]],
            ['HSCAN h 0', ['7', ['a', '1', 'b', '2']], ['cursor', 'field', 'value'], [['7', '', ''], ['', 'a', '1'], ['', 'b', '2']]],
            ['SSCAN s 0', ['0', ['a', 'b']], ['cursor', 'member'], [['0', ''], ['', 'a'], ['', 'b']]],
            ['ZSCAN z 0', ['0', ['a', '1']], ['cursor', 'member', 'score'], [['0', '', ''], ['', 'a', 1]]],
            ['XRANGE x - +', [['1-1', ['a', '1', 'b', '2']], ['1-2', ['c', '3']]], ['id', 'field', 'value'], [['1-1', 'a', '1'], ['1-1', 'b', '2'], ['1-2', 'c', '3']]],
            ['XLEN x', 2, ['key', 'value'], [['x', 2]]],
            ['OBJECT ENCODING k', 'embstr', ['key', 'value'], [['k', 'embstr']]],
            ['OBJECT IDLETIME k', 10, ['key', 'value'], [['k', 10]]],
            ['OBJECT REFCOUNT k', 1, ['key', 'value'], [['k', 1]]],
            ['OBJECT FREQ k', 3, ['key', 'value'], [['k', 3]]],
            ['MEMORY USAGE k', 56, ['key', 'value'], [['k', 56]]],
        ];
        for (const [query, answer, columns, rows] of cases) {
            const r = await run(query, answer);
            expect(r.success, query).toBe(true);
            expect(r.columns, query).toEqual(columns);
            expect(r.rows, query).toEqual(rows);
        }
    });

    it('sends the command as an argument array', async () => {
        await run('MEMORY usage "my key"', 1);
        expect(h.state.log).toEqual([['MEMORY', 'usage', 'my key']]);
    });

    it('keeps writes working on a writable source', async () => {
        for (const query of [
            'SET k v', 'HSET h f v', 'DEL k', 'LPUSH l a', 'SADD s a', 'ZADD z 1 a', 'EXPIRE k 10', 'INCR n',
            'HMSET h f v', 'LPOP l', 'RPOP l', 'SREM s a', 'ZREM z a', 'APPEND k v', 'INCRBY n 5', 'DECRBY n 5', 'HDEL h f',
        ]) {
            const r = await run(query);
            expect(r.success, query).toBe(true);
        }
    });

    it.each([
        'FLUSHDB', 'FLUSHALL', 'CONFIG GET *', 'CONFIG SET maxmemory 1', 'DEBUG SLEEP 5', 'SHUTDOWN NOSAVE', 'EVAL "return 1" 0', 'EVALSHA abc 0',
        'SCRIPT FLUSH', 'MODULE LOAD x', 'REPLICAOF host 6379', 'SLAVEOF host 6379', 'MIGRATE host 6379 k 0 5', 'flushall',
    ])('refuses %s without sending it', async (query) => {
        const r = await run(query);
        expect(r.success).toBe(false);
        expect(r.error).toMatch(/not allowed/i);
        expect(h.state.log).toEqual([]);
        expect(h.state.connections).toBe(0);
    });

    it('allows the writes the .NET provider allowed before, and refuses SELECT (a source is one database)', async () => {
        for (const command of ['HMSET', 'LPOP', 'RPOP', 'SREM', 'ZREM', 'APPEND', 'INCRBY', 'DECRBY']) {
            expect(commandRefusal(command, ['k']), command).toBeUndefined();
        }
        expect(commandRefusal('SELECT', ['1'])).toMatch(/not allowed/);
    });

    it('classifies the newly allowed writes as writes for a read-only source', () => {
        for (const query of ['HMSET h f v', 'LPOP l', 'RPOP l', 'SREM s a', 'ZREM z a', 'APPEND k v', 'INCRBY n 5', 'DECRBY n 5']) {
            expect(redisReadOnlyError(query), query).toMatch(/Read-only source/);
        }
    });

    it('refuses KEYS without a pattern and allows KEYS with one', async () => {
        const bare = await run('KEYS');
        expect(bare.success).toBe(false);
        expect(bare.error).toMatch(/pattern/);
        expect(h.state.log).toEqual([]);
        const withPattern = await run('KEYS user:*');
        expect(withPattern.success).toBe(true);
        expect(withPattern.rows).toEqual([['user:1'], ['user:2']]);
        // KEYS itself is never sent (its reply would be built whole): the pattern is a SCAN MATCH, as an argument array
        expect(commands('KEYS')).toEqual([]);
        expect(commands('SCAN').every((c) => c.slice(2, 4).join(' ') === 'MATCH user:*' && c.includes('COUNT'))).toBe(true);
    });

    it('refuses the OBJECT and MEMORY subcommands that are not reads', async () => {
        for (const query of ['OBJECT', 'OBJECT FREEZE k', 'MEMORY PURGE', 'MEMORY DOCTOR']) {
            const r = await run(query);
            expect(r.success, query).toBe(false);
            expect(r.error, query).toMatch(/not allowed/i);
        }
        expect(h.state.log).toEqual([]);
    });

    it('cuts the rows at maxRows and says so', async () => {
        const r = await provider().executeAsync(ctx('SMEMBERS tags', { maxRows: 2 }));
        expect(r.rows).toEqual([['a'], ['b']]);
        expect(r.truncated).toBe(true);
        expect(r.rowCount).toBe(2);
        // SMEMBERS itself is never sent; one SSCAN step (3 members, the cap plus one) was enough
        expect(commands('SMEMBERS')).toEqual([]);
        expect(commands('SSCAN')).toHaveLength(1);
    });

    it('rejects when the signal aborts and the connection is closed', async () => {
        const controller = new AbortController();
        h.state.before = () => {
            controller.abort();
            return 'PONG';
        };
        await expect(provider().executeAsync(ctx('PING', { signal: controller.signal }))).rejects.toThrow(/abort/i);
        expect(h.state.disconnects).toBe(1);
    });
});

// ── schema ──────────────────────────────────────────────────────────

describe('getSchemaAsync', () => {
    it('still answers the Redis types as tables from a bounded SCAN', async () => {
        const schema = await provider().getSchemaAsync(OPTIONS);
        expect(schema.source).toBe('redis');
        expect(Array.isArray(schema.tables)).toBe(true);
    });
});

// ── through the routes ──────────────────────────────────────────────

describe('through the data explorer routes', () => {
    let cli: CliServerResult;
    const DE = '/api/qcli/data-explorer';

    beforeAll(() => {
        cli = createCliServer({
            configure: (b) => {
                const options = { description: 'Redis', language: DataExplorerLanguage.Redis, defaultOutputFormat: DataExplorerOutputFormat.Json };
                b.addDataExplorerProvider(provider(), { ...options, name: 'redis', maxRows: 50 });
                b.addDataExplorerProvider(provider(), { ...options, name: 'redis-scoped', maxRows: 50, allowedObjects: ['user:*'] });
            },
        });
    });

    afterAll(() => {
        cli?.eventSocketManager.dispose();
        cli?.logSocketManager.dispose();
    });

    it('/sources declares the key-value capabilities', async () => {
        const res = await request(cli.app).get(`${DE}/sources`).expect(200);
        const source = res.body.find((s: any) => s.name === 'redis');
        expect(source).toMatchObject({ kind: 'keyvalue', terms: { object: 'key', field: 'field' } });
        expect(source.capabilities).toMatchObject({ objects: true, describe: true, browse: 'cursor', browseSort: false, count: true, explain: false, cancel: 'request', multipleResults: false, parameters: false });
    });

    it('/objects pages by cursor and answers no total', async () => {
        const first = await request(cli.app).get(`${DE}/objects`).query({ source: 'redis', size: 2 }).expect(200);
        expect(first.body.total).toBeUndefined();
        expect(first.body.items.length).toBeGreaterThanOrEqual(2);
        expect(first.body.items).toHaveLength(2);
        expect(first.body.nextCursor).toBe('0:2');
        const second = await request(cli.app).get(`${DE}/objects`).query({ source: 'redis', size: 2, cursor: first.body.nextCursor }).expect(200);
        expect(second.body.items.map((i: any) => i.name)).toEqual(['tags', 'board']);
        const bad = await request(cli.app).get(`${DE}/objects`).query({ source: 'redis', cursor: 'x y' });
        expect(bad.status).toBeGreaterThanOrEqual(400);
    });

    it('/objects/describe answers the properties of a key', async () => {
        const res = await request(cli.app).get(`${DE}/objects/describe`).query({ source: 'redis', object: 'user:1' }).expect(200);
        expect(res.body.object).toMatchObject({ name: 'user:1', subtype: 'hash' });
        expect(res.body.properties).toContainEqual({ name: 'ttl', value: '3600 s' });
        expect(res.body.fields.map((f: any) => f.name)).toEqual(['field', 'value']);
        const missing = await request(cli.app).get(`${DE}/objects/describe`).query({ source: 'redis', object: 'nope' });
        expect(missing.status).toBe(404);
        expect(missing.body.errorCode).toBe('unknown_object');
    });

    it('/objects/browse of a hash answers rows and a cursor', async () => {
        const first = await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'redis', object: 'user:1', size: 3 }).expect(200);
        expect(first.body).toMatchObject({ success: true, columns: ['field', 'value'], size: 3, nextCursor: '6' });
        expect(first.body.rows).toHaveLength(3);
        const second = await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'redis', object: 'user:1', size: 3, cursor: '6' }).expect(200);
        expect(second.body.rows).toEqual([['zip', '0150'], ['plan', 'pro']]);
        expect(second.body.nextCursor).toBeUndefined();
    });

    it('/objects/count answers the length', async () => {
        const res = await request(cli.app).post(`${DE}/objects/count`).send({ source: 'redis', object: 'queue' }).expect(200);
        expect(res.body).toMatchObject({ object: 'queue', count: 7, estimated: false });
    });

    it('answers 404 for a key outside allowedObjects, without browsing it', async () => {
        const res = await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'redis-scoped', object: 'tags' });
        expect(res.status).toBe(404);
        expect(res.body.errorCode).toBe('unknown_object');
        expect(h.state.log.some((c) => c[0] === 'SSCAN')).toBe(false);
        const allowed = await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'redis-scoped', object: 'user:2' }).expect(200);
        expect(allowed.body.rows).toEqual([['name', 'Bo']]);
    });

    it('/execute refuses FLUSHDB even on a writable source', async () => {
        const res = await request(cli.app).post(`${DE}/execute`).send({ source: 'redis', query: 'FLUSHDB' }).expect(200);
        expect(res.body.success).toBe(false);
    });
});

// ── access ──────────────────────────────────────────────────────────

describe('describeAccessAsync', () => {
    const INFO = '# Server\r\nredis_version:7.2.4\r\nredis_mode:standalone\r\n';
    /** Answers the ACL and INFO commands like a server whose current user is `name`. */
    function acl(name: string, user: unknown[] | Error, info: string | Error = INFO): void {
        h.state.before = (args) => {
            const command = args.slice(0, 2).join(' ').toUpperCase();
            if (command === 'ACL WHOAMI') {
                if (user instanceof Error && /unknown/.test(user.message)) throw user;
                return name;
            }
            if (command === 'ACL GETUSER') {
                if (user instanceof Error) throw user;
                return user;
            }
            if (args[0].toUpperCase() === 'INFO') {
                if (info instanceof Error) throw info;
                return info;
            }
            return undefined;
        };
    }
    const getuser = (over: { flags?: string[]; keys?: string | string[]; commands?: string; channels?: string; selectors?: unknown[] } = {}) => [
        'flags', over.flags ?? ['on'],
        'passwords', ['<hash>'],
        'commands', over.commands ?? '+@all',
        'keys', over.keys ?? '~*',
        'channels', over.channels ?? '&*',
        'selectors', over.selectors ?? [],
    ];
    const access = () => provider().describeAccessAsync!({ objects: async () => { throw new Error('Redis needs no object list'); }, allowed: () => true }, opctx());

    it('asks ACL WHOAMI, ACL GETUSER with the name as an argument and INFO server, and never lists keys', async () => {
        acl('app', getuser());
        await access();
        expect(h.state.log).toEqual([['ACL', 'WHOAMI'], ['ACL', 'GETUSER', 'app'], ['INFO', 'server']]);
        expect(h.state.disconnects).toBe(1);
    });

    it('says everything for a user with +@all on every key, a superuser', async () => {
        acl('default', getuser({ flags: ['on', 'nopass', 'allkeys', 'allchannels', 'allcommands'], commands: '+@all', keys: '~*' }));
        const result = await access();
        expect(result.account).toEqual({ name: 'default', superuser: true });
        expect(result.summary).toEqual({ read: 'all', write: 'all', ddl: 'no', admin: 'yes' });
        expect(result.server).toEqual({ product: 'Redis', version: '7.2.4' });
        expect(result.objects).toEqual([]);
        expect(result.grants).toEqual(['flags: on nopass allkeys allchannels allcommands', 'keys: ~*', 'channels: &*', 'commands: +@all']);
    });

    it('says read some and write none for +@read on a key pattern', async () => {
        acl('it_rel_ro', getuser({ commands: '-@all +@read', keys: '~user:*' }));
        const result = await access();
        expect(result.summary).toEqual({ read: 'some', write: 'none', ddl: 'no', admin: 'no' });
        expect(result.account.superuser).toBe(false);
    });

    it('says read all when the read commands run on every key, and write with +@write', async () => {
        acl('a', getuser({ commands: '-@all +@read +@write', keys: '~*' }));
        expect((await access()).summary).toMatchObject({ read: 'all', write: 'all', admin: 'no' });
        acl('a', getuser({ commands: '+@all -@write', keys: '~*' }));
        expect((await access()).summary).toMatchObject({ read: 'all', write: 'none' });
    });

    it('evaluates the rules in order: +@all -@dangerous is not admin, -@all +@dangerous is', async () => {
        acl('a', getuser({ commands: '+@all -@dangerous', keys: '~*' }));
        const withoutDangerous = await access();
        expect(withoutDangerous.summary.admin).toBe('no');
        expect(withoutDangerous.account.superuser).toBe(false);
        acl('a', getuser({ commands: '-@all +@dangerous', keys: '~*' }));
        expect((await access()).summary).toMatchObject({ read: 'none', write: 'none', admin: 'yes' });
        acl('a', getuser({ commands: '-@all +@admin', keys: '~*' }));
        expect((await access()).summary.admin).toBe('yes');
    });

    it('counts single commands switched on one by one as some', async () => {
        acl('a', getuser({ commands: '-@all +get +set', keys: '~*' }));
        expect((await access()).summary).toMatchObject({ read: 'some', write: 'some' });
    });

    it('keeps %R~ patterns for reads and %W~ for writes, and none without keys', async () => {
        acl('a', getuser({ commands: '+@all', keys: '%R~cache:* %W~out:*' }));
        expect((await access()).summary).toMatchObject({ read: 'some', write: 'some' });
        acl('a', getuser({ commands: '+@read', keys: '%R~*' }));
        expect((await access()).summary).toMatchObject({ read: 'all', write: 'none' });
        acl('a', getuser({ commands: '+@all', keys: '' }));
        expect((await access()).summary).toMatchObject({ read: 'none', write: 'none' });
    });

    it('reads an older reply where keys come as a list, and notes selectors and a disabled user', async () => {
        acl('a', getuser({ flags: ['off'], commands: '+@all', keys: ['user:*', 'cache:*'], selectors: [['commands', '+get', 'keys', '~x']] }));
        const result = await access();
        expect(result.grants).toContain('keys: ~user:* ~cache:*');
        expect(result.notes.some((n) => n.includes('selectors'))).toBe(true);
        expect(result.notes).toContain('The user is disabled (flag off).');
    });

    it('falls back to unknown on a server without ACL, with a note', async () => {
        acl('default', new Error("ERR unknown command 'ACL'"));
        const result = await access();
        expect(result.account.name).toBe('(unknown)');
        expect(result.summary).toEqual({ read: 'unknown', write: 'unknown', ddl: 'unknown', admin: 'unknown' });
        expect(result.notes.some((n) => n.includes('no ACL support'))).toBe(true);
        expect(result.grants).toBeUndefined();
    });

    it('degrades a failing ACL GETUSER or INFO to unknown or an empty version and a note', async () => {
        acl('app', new Error('NOPERM this user has no permissions to run the acl command'));
        const noGetuser = await access();
        expect(noGetuser.account.name).toBe('app');
        expect(noGetuser.summary.read).toBe('unknown');
        expect(noGetuser.notes[0]).toContain('Could not read the account\'s rules: NOPERM');
        acl('app', getuser(), new Error('NOPERM'));
        const noInfo = await access();
        expect(noInfo.server.version).toBe('');
        expect(noInfo.notes).toEqual(['Could not read the server version: NOPERM', 'Redis has no per-object list: the key patterns the account may use are in the grants.']);
    });
});

describe('bounded replies (finding 4): no command is sent whose reply grows with the data', () => {
    const big = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`);
    const execute = (query: string, maxRows = 5) => provider().executeAsync(ctx(query, { maxRows }));

    beforeEach(() => {
        h.state.scanPage = 3;
        h.state.db.bighash = { type: 'hash', value: Object.fromEntries(big(50).map((m) => [m, 'v'])) };
        h.state.db.bigset = { type: 'set', value: big(50) };
        h.state.db.biglist = { type: 'list', value: big(50) };
        h.state.db.bigz = { type: 'zset', value: big(50).map((m, i) => [m, String(i)]) };
        h.state.db.bigstream = { type: 'stream', value: Array.from({ length: 50 }, (_, i) => [`${i + 1}-0`, ['f', String(i)]]) };
    });

    it('reads HGETALL, HKEYS, HVALS and SMEMBERS as scan steps and stops once the cap plus one is in', async () => {
        for (const [query, command, scan] of [['HGETALL bighash', 'HGETALL', 'HSCAN'], ['HKEYS bighash', 'HKEYS', 'HSCAN'], ['HVALS bighash', 'HVALS', 'HSCAN'], ['SMEMBERS bigset', 'SMEMBERS', 'SSCAN']]) {
            h.state.log = [];
            const r = await execute(query);
            expect(r.success, query).toBe(true);
            expect(r.rowCount, query).toBe(5);
            expect(r.truncated, query).toBe(true);
            expect(commands(command), query).toEqual([]);
            // 6 elements wanted, 3 per step
            expect(commands(scan), query).toHaveLength(2);
        }
    });

    it('reads KEYS as SCAN MATCH steps and says so when the scan was cut short', async () => {
        const r = await execute('KEYS *');
        expect(r.rows).toHaveLength(5);
        expect(r.truncated).toBe(true);
        expect(commands('KEYS')).toEqual([]);
        // a scan that never ends is given up on: the answer is cut and says why
        h.state.log = [];
        h.state.before = (args) => (args[0] === 'SCAN' ? ['1', []] : undefined);
        const endless = await execute('KEYS nothing*');
        expect(endless).toMatchObject({ success: true, rowCount: 0, truncated: true });
        expect(endless.messages?.[0]).toMatch(/Only part of the keyspace/);
        expect(commands('SCAN').length).toBe(2000);
    });

    it('clamps LRANGE and the ZRANGE family to the cap plus one, and gives XRANGE a COUNT', async () => {
        const sent = async (query: string): Promise<string[]> => {
            h.state.log = [];
            expect((await execute(query)).success, query).toBe(true);
            return h.state.log.filter((c) => !['LLEN', 'ZCARD'].includes(c[0])).at(-1)!;
        };
        expect(await sent('LRANGE biglist 0 -1')).toEqual(['LRANGE', 'biglist', '0', '5']);
        expect(await sent('LRANGE biglist 2 1000000')).toEqual(['LRANGE', 'biglist', '2', '7']);
        expect(await sent('LRANGE biglist -3 -1')).toEqual(['LRANGE', 'biglist', '47', '49']);
        expect(await sent('ZRANGE bigz 0 -1 WITHSCORES')).toEqual(['ZRANGE', 'bigz', '0', '5', 'WITHSCORES']);
        expect(await sent('ZREVRANGE bigz 0 -1')).toEqual(['ZREVRANGE', 'bigz', '0', '5']);
        expect(await sent('ZRANGE bigz 0 100 BYSCORE')).toEqual(['ZRANGE', 'bigz', '0', '100', 'BYSCORE', 'LIMIT', '0', '6']);
        expect(await sent('ZRANGE bigz 0 100 BYSCORE LIMIT 1 100000')).toEqual(['ZRANGE', 'bigz', '0', '100', 'BYSCORE', 'LIMIT', '1', '6']);
        expect(await sent('ZRANGEBYSCORE bigz -inf +inf')).toEqual(['ZRANGEBYSCORE', 'bigz', '-inf', '+inf', 'LIMIT', '0', '6']);
        expect(await sent('ZREVRANGEBYSCORE bigz +inf -inf LIMIT 0 -1')).toEqual(['ZREVRANGEBYSCORE', 'bigz', '+inf', '-inf', 'LIMIT', '0', '6']);
        expect(await sent('ZRANGEBYLEX bigz - +')).toEqual(['ZRANGEBYLEX', 'bigz', '-', '+', 'LIMIT', '0', '6']);
        expect(await sent('XRANGE bigstream - +')).toEqual(['XRANGE', 'bigstream', '-', '+', 'COUNT', '6']);
        expect(await sent('XREVRANGE bigstream + - COUNT 100000')).toEqual(['XREVRANGE', 'bigstream', '+', '-', 'COUNT', '6']);
        expect(await sent('SRANDMEMBER bigset -100000')).toEqual(['SRANDMEMBER', 'bigset', '-6']);
        expect(await sent('HSCAN bighash 0 COUNT 100000000')).toEqual(['HSCAN', 'bighash', '0', 'COUNT', '10000']);
        expect(await sent('SCAN 0 MATCH * COUNT 99999999999')).toEqual(['SCAN', '0', 'MATCH', '*', 'COUNT', '10000']);
    });

    it('cuts a long string at 1 MiB and flags it, in GET, GETRANGE and MGET; refuses a hash field over 1 MiB', async () => {
        const MiB = 1_048_576;
        h.state.before = (args) => {
            const c = args[0];
            if (c === 'STRLEN') return MiB * 3;
            if (c === 'EXISTS') return 1;
            if (c === 'GETRANGE') return 'x'.repeat(Math.min(MiB, Number(args[3]) - Number(args[2]) + 1));
            if (c === 'HSTRLEN') return MiB + 1;
            return undefined;
        };
        const get = await execute('GET huge');
        expect(get.truncated).toBe(true);
        expect(get.messages?.[0]).toMatch(/cut at 1048576 bytes/);
        expect((get.rows[0] as string[])[1]).toHaveLength(MiB);
        expect(commands('GET')).toEqual([]);
        const range = await execute('GETRANGE huge 0 -1');
        expect(range.truncated).toBe(true);
        expect(commands('GETRANGE').at(-1)).toEqual(['GETRANGE', 'huge', '0', String(MiB - 1)]);
        const many = await execute('MGET a b c');
        expect(many.truncated).toBe(true);
        expect(commands('MGET')).toEqual([]);
        const field = await execute('HGET h f');
        expect(field.success).toBe(false);
        expect(field.error).toMatch(/at most 1048576 bytes/);
        expect(commands('HGET')).toEqual([]);
    });

    it('refuses XREAD BLOCK and a LPOP count above the cap, and counts a hash step of a hash that has fewer fields than the cap', async () => {
        expect((await execute('XREAD BLOCK 0 STREAMS bigstream $')).error).toMatch(/BLOCK/);
        expect((await execute('LPOP biglist 100000')).error).toMatch(/not allowed/);
        const small = await execute('HGETALL user:2', 1000);
        expect(small.rows).toEqual([['name', 'Bo']]);
        expect(small.truncated).toBe(false);
    });

    it('a throwing server proves no unbounded form is sent: every full-reply command of the allow-list is rewritten or bounded by its arguments', async () => {
        const unbounded = new Set(['HGETALL', 'HKEYS', 'HVALS', 'SMEMBERS', 'KEYS', 'GET', 'MGET']);
        h.state.before = (args) => {
            if (unbounded.has(args[0].toUpperCase())) throw new Error(`unbounded ${args[0]} sent`);
            return undefined;
        };
        for (const query of ['HGETALL bighash', 'HKEYS bighash', 'HVALS bighash', 'SMEMBERS bigset', 'KEYS *', 'GET greeting', 'MGET greeting tags']) {
            const r = await execute(query);
            expect(r.error ?? '', query).not.toMatch(/unbounded/);
        }
    });
});

describe('the unified allow-list (coordinator ruling A)', () => {
    const READS = ['SRANDMEMBER', 'ZRANGEBYLEX', 'ZREVRANGEBYSCORE', 'ZRANK', 'ZREVRANK', 'ZCOUNT', 'XREVRANGE', 'XREAD', 'TIME', 'CLIENT'];
    const WRITES = ['SETEX', 'PSETEX', 'SETNX', 'UNLINK', 'RENAME', 'PEXPIRE', 'EXPIREAT', 'PERSIST', 'LSET', 'LREM', 'SMOVE', 'ZINCRBY', 'INCRBYFLOAT'];

    it('allows each added command, reads and writes, and a read-only source refuses exactly the writes', () => {
        for (const command of [...READS, ...WRITES]) expect(commandRefusal(command, command === 'CLIENT' ? ['LIST'] : ['k']), command).toBeUndefined();
        for (const command of READS) expect(redisReadOnlyError(`${command} k ${command === 'CLIENT' ? '' : '1'}`.replace('CLIENT k', 'CLIENT LIST')), command).toBeUndefined();
        for (const command of WRITES) expect(redisReadOnlyError(`${command} k 1`), command).toMatch(/Read-only source/);
    });

    it('allows CLIENT only for its reads, and keeps the refused set and SELECT refused', () => {
        for (const sub of ['ID', 'GETNAME', 'INFO', 'LIST']) expect(commandRefusal('CLIENT', [sub])).toBeUndefined();
        for (const sub of ['KILL', 'PAUSE', 'SETNAME', 'NO-EVICT']) expect(commandRefusal('CLIENT', [sub]), sub).toMatch(/not allowed/);
        expect(commandRefusal('CLIENT', [])).toMatch(/not allowed/);
        for (const command of ['FLUSHDB', 'FLUSHALL', 'CONFIG', 'DEBUG', 'SHUTDOWN', 'EVAL', 'EVALSHA', 'SCRIPT', 'MODULE', 'REPLICAOF', 'SLAVEOF', 'MIGRATE', 'SELECT']) {
            expect(commandRefusal(command, ['1']), command).toMatch(/not allowed/);
        }
        expect(commandRefusal('KEYS', [])).toMatch(/pattern/);
    });

    it('every command of the allow-list is a read of the policy or a write of the policy (so a write is always confirmed)', async () => {
        const { ALLOWED_COMMANDS } = await import('../../plugins/data-explorer-redis/redis-support');
        const { REDIS_READ, REDIS_WRITE } = await import('../../plugins/data-explorer/policy/redis-policy');
        for (const command of ALLOWED_COMMANDS) expect(REDIS_READ.has(command) !== REDIS_WRITE.has(command), command).toBe(true);
    });

    it('answers a normalised result for each added command', async () => {
        const run = (query: string, answer: unknown) => {
            h.state.before = typeof answer === 'function' ? (answer as (a: string[]) => unknown) : () => answer;
            return provider().executeAsync(ctx(query, { maxRows: 100 }));
        };
        expect((await run('TIME', ['1700000000', '123'])).rows).toEqual([['seconds', '1700000000'], ['microseconds', '123']]);
        expect((await run('ZRANK z a', 2)).rows).toEqual([['a', 2]]);
        expect((await run('ZCOUNT z 0 5', 3)).rows).toEqual([['z', 3]]);
        expect((await run('SRANDMEMBER s 2', ['a', 'b'])).rows).toEqual([['a'], ['b']]);
        expect((await run('SRANDMEMBER s', 'a')).rows).toEqual([['s', 'a']]);
        expect((await run('ZRANGEBYLEX z - +', ['a'])).columns).toEqual(['member']);
        expect((await run('XREVRANGE x + -', [['2-0', ['c', '4']]])).rows).toEqual([['2-0', 'c', '4']]);
        expect((await run('XREAD STREAMS x 0', [['x', [['1-1', ['a', '1']]]]])).rows).toEqual([['x', '1-1', 'a', '1']]);
        expect((await run('SETEX k 10 v', 'OK')).rows).toEqual([['k', 'OK']]);
        expect((await run('RENAME a b', 'OK')).rows).toEqual([['a', 'OK']]);
    });
});
