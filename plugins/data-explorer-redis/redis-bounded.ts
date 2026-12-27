/**
 * Bounded replies of the Redis data explorer provider. Redis builds a whole reply before it sends it, and ioredis builds
 * it again in this process, so `HGETALL big` or `LRANGE k 0 -1` on a key of millions of members would exhaust the
 * heap before the row cap could cut it. Every command whose reply grows with the data is therefore rewritten into a
 * form that reads at most `want` elements (the cap plus one, so a cut is seen): the full-reply commands of the
 * collections into their cursor forms (`HSCAN`, `SSCAN`, `SCAN MATCH`), ranges clamped, `COUNT` and `LIMIT` added or
 * lowered, a string read through `GETRANGE` and cut at {@link VALUE_MAX_BYTES}. What cannot be cut (a hash field read
 * with `HGET`) is refused when it is larger than that. Nothing here touches a connection: the provider passes in the
 * session.
 */

/** The most bytes of a string value one reply carries; a longer string is cut and the answer says so. */
export const VALUE_MAX_BYTES = 1_048_576;

/** `COUNT` hint of the scans that stand in for a full reply, and the most a client's own `COUNT` may ask. */
export const SCAN_STEP = 1000;
export const MAX_SCAN_COUNT = 10_000;

/** The most scan steps of a collection read: far beyond any real cap, so only a server that never ends its scan reaches it. */
const maxStepsOf = (want: number): number => Math.min(Math.max(10_000, Math.ceil(want / SCAN_STEP) * 4), 5_000_000);

/** Round trips of a `KEYS` stand-in at most (a keyspace of many millions with a sparse pattern stops here, flagged cut). */
export const MAX_KEYS_TRIPS = 2000;

/** Streams one `XREAD` may name. */
export const MAX_XREAD_STREAMS = 20;

/** What a bounded command needs from a connection. */
export interface BoundedSession {
    call(...args: string[]): Promise<unknown>;
    pipeline(commands: string[][]): Promise<[Error | null, unknown][]>;
}

/** A reply, whether the command's own answer was cut to fit, and notices for the person. */
export interface BoundedReply {
    reply: unknown;
    truncated: boolean;
    messages: string[];
}

const text = (value: unknown): string => (Buffer.isBuffer(value) ? value.toString('utf8') : typeof value === 'string' ? value : String(value ?? ''));
/** A length a command answered, as a number (an answer that is not one is an error: the range is not left open). */
function lengthOf(value: unknown): number {
    const n = Number(text(value));
    if (!Number.isFinite(n) || n < 0) throw new Error('The server did not answer the length of the key');
    return n;
}
const isInteger = (value: string | undefined): value is string => value !== undefined && /^-?\d+$/.test(value);

/** Removes a partial multi-byte character a byte cut left at the end, so text that was cut stays text (binary stays bytes). */
export function trimPartialUtf8(value: unknown): unknown {
    if (!Buffer.isBuffer(value)) return value;
    for (let drop = 1; drop <= 3 && drop < value.length; drop++) {
        const cut = value.subarray(0, value.length - drop);
        const decoded = cut.toString('utf8');
        if (Buffer.from(decoded, 'utf8').equals(cut)) return decoded;
    }
    return value;
}

/** Index range arguments of `LRANGE`/`ZRANGE` made absolute and clamped to `want` elements. */
function clampRange(start: string, stop: string, length: number | undefined, want: number): [string, string] | undefined {
    if (!isInteger(start) || !isInteger(stop)) return undefined;
    let from = Number(start);
    let to = Number(stop);
    if (from < 0 || to < 0) {
        if (length === undefined) return undefined;
        if (from < 0) from = Math.max(length + from, 0);
        if (to < 0) to = length + to;
    }
    return [String(from), String(Math.min(to, from + want - 1))];
}

/** `LIMIT offset count` of a range command made to ask for at most `want` elements (added when absent). */
function limitArgs(args: string[], from: number, want: number): string[] {
    const out = args.slice();
    const at = out.findIndex((a, i) => i >= from && a.toUpperCase() === 'LIMIT');
    if (at >= 0 && isInteger(out[at + 1]) && isInteger(out[at + 2])) {
        const count = Number(out[at + 2]);
        out[at + 2] = String(count < 0 ? want : Math.min(count, want));
        return out;
    }
    return at >= 0 ? out : [...out, 'LIMIT', '0', String(want)];
}

/** The option `COUNT n` of a command made to ask for at most `n` entries (added when absent). */
function countArgs(args: string[], from: number, want: number, only?: boolean): string[] {
    const out = args.slice();
    const at = out.findIndex((a, i) => i >= from && a.toUpperCase() === 'COUNT');
    if (at >= 0 && isInteger(out[at + 1])) {
        out[at + 1] = String(Math.max(0, Math.min(Number(out[at + 1]), want)));
        return out;
    }
    return at >= 0 || only === false ? out : [...out, 'COUNT', String(want)];
}

/** One element per scan step: every `[cursor, elements]` of `HSCAN`/`SSCAN`/`SCAN` until `want` distinct ones came. */
async function scanAll(session: BoundedSession, lead: string[], tail: string[], width: 1 | 2, want: number, maxTrips: number): Promise<{ items: unknown[][]; cut: boolean }> {
    const seen = new Map<string, unknown[]>();
    let cursor = '0';
    let trips = 0;
    do {
        const answer = (await session.call(...lead, cursor, ...tail, 'COUNT', String(SCAN_STEP))) as [unknown, unknown[]];
        // not a scan reply (a server or a fake that answers otherwise): nothing more to read
        if (!Array.isArray(answer) || !Array.isArray(answer[1])) break;
        cursor = text(answer[0]);
        const flat = answer[1];
        for (let i = 0; i + width <= flat.length; i += width) {
            const unit = flat.slice(i, i + width);
            const key = text(unit[0]);
            if (!seen.has(key)) seen.set(key, unit);
            if (seen.size >= want) return { items: [...seen.values()], cut: true };
        }
        trips++;
    } while (cursor !== '0' && trips < maxTrips);
    return { items: [...seen.values()], cut: cursor !== '0' };
}

/**
 * Runs a command with its reply bounded to `want` elements.
 * @param session - The connection.
 * @param command - The command, upper case.
 * @param args - Its arguments.
 * @param want - The most elements one reply may carry (the row cap plus one).
 * @returns The reply in the shape the plain command answers (so the same normaliser reads it) and whether it was cut.
 */
export async function boundedCall(session: BoundedSession, command: string, args: string[], want: number): Promise<BoundedReply> {
    const done = (reply: unknown, truncated = false, messages: string[] = []): BoundedReply => ({ reply, truncated, messages });
    const plain = async (more: string[] = args): Promise<BoundedReply> => done(await session.call(command, ...more));
    const key = args[0];
    // Redis answers its own argument error
    if (args.length === 0) return plain();
    switch (command) {
        case 'HGETALL': {
            const { items, cut } = await scanAll(session, ['HSCAN', key], [], 2, want, maxStepsOf(want));
            return done(items.flat(), cut && items.length >= want);
        }
        case 'HKEYS':
        case 'HVALS': {
            const { items, cut } = await scanAll(session, ['HSCAN', key], [], 2, want, maxStepsOf(want));
            return done(items.map((unit) => unit[command === 'HKEYS' ? 0 : 1]), cut && items.length >= want);
        }
        case 'SMEMBERS': {
            const { items, cut } = await scanAll(session, ['SSCAN', key], [], 1, want, maxStepsOf(want));
            return done(items.map((unit) => unit[0]), cut && items.length >= want);
        }
        case 'KEYS': {
            const { items, cut } = await scanAll(session, ['SCAN'], ['MATCH', key], 1, want, MAX_KEYS_TRIPS);
            const messages = cut && items.length < want ? [`Only part of the keyspace was searched (${MAX_KEYS_TRIPS} scan steps)`] : [];
            return done(items.map((unit) => unit[0]), cut, messages);
        }
        case 'LRANGE': {
            const length = args.slice(1, 3).some((a) => a.startsWith('-')) ? lengthOf(await session.call('LLEN', key)) : undefined;
            const range = clampRange(args[1], args[2], length, want);
            return plain(range ? [key, range[0], range[1], ...args.slice(3)] : args);
        }
        case 'ZRANGE':
        case 'ZREVRANGE': {
            const byScoreOrLex = args.some((a, i) => i >= 3 && ['BYSCORE', 'BYLEX'].includes(a.toUpperCase()));
            if (byScoreOrLex) return plain(limitArgs(args, 3, want));
            const length = args.slice(1, 3).some((a) => a.startsWith('-')) ? lengthOf(await session.call('ZCARD', key)) : undefined;
            const range = clampRange(args[1], args[2], length, want);
            return plain(range ? [key, range[0], range[1], ...args.slice(3)] : args);
        }
        case 'ZRANGEBYSCORE':
        case 'ZREVRANGEBYSCORE':
        case 'ZRANGEBYLEX':
            return plain(limitArgs(args, 3, want));
        case 'XRANGE':
        case 'XREVRANGE':
            return plain(countArgs(args, 3, want));
        case 'XREAD': {
            const upper = args.map((a) => a.toUpperCase());
            if (upper.includes('BLOCK')) throw new Error('XREAD BLOCK is not allowed: a blocking read would hold the connection');
            const streams = upper.indexOf('STREAMS');
            if (streams >= 0 && (args.length - streams - 1) / 2 > MAX_XREAD_STREAMS) throw new Error(`XREAD reads at most ${MAX_XREAD_STREAMS} streams at once`);
            return plain(streams >= 0 ? [...countArgs(args.slice(0, streams), 0, want), ...args.slice(streams)] : args);
        }
        case 'SCAN':
        case 'HSCAN':
        case 'SSCAN':
        case 'ZSCAN':
            return plain(countArgs(args, command === 'SCAN' ? 1 : 2, MAX_SCAN_COUNT, false));
        case 'SRANDMEMBER':
            return plain(isInteger(args[1]) && Math.abs(Number(args[1])) > want ? [key, String(Math.sign(Number(args[1])) * want)] : args);
        case 'LPOP':
        case 'RPOP':
            if (isInteger(args[1]) && Number(args[1]) >= want) throw new Error(`${command} with a count of ${args[1]} is not allowed: at most ${want - 1} elements (the row limit) may be taken at once`);
            return plain();
        case 'GET':
            return stringRead(session, key, 0, VALUE_MAX_BYTES - 1, true);
        case 'GETRANGE': {
            if (!isInteger(args[1]) || !isInteger(args[2])) return plain();
            let from = Number(args[1]);
            let to = Number(args[2]);
            // only a negative index needs the length of the string
            if (from < 0 || to < 0) {
                const length = lengthOf(await session.call('STRLEN', key));
                if (from < 0) from = Math.max(length + from, 0);
                if (to < 0) to = length + to;
                to = Math.min(to, length - 1);
                if (to < from) return done('');
            }
            const cut = to - from + 1 > VALUE_MAX_BYTES;
            const read = await plain([key, String(from), String(cut ? from + VALUE_MAX_BYTES - 1 : to)]);
            return { ...read, reply: cut ? trimPartialUtf8(read.reply) : read.reply, truncated: cut, messages: cut ? [cutMessage()] : [] };
        }
        case 'MGET': {
            const keys = args.slice(0, want);
            const answers = await session.pipeline(keys.flatMap((k) => [['GETRANGE', k, '0', String(VALUE_MAX_BYTES - 1)], ['STRLEN', k], ['EXISTS', k]]));
            let cut = false;
            const values = keys.map((_, i) => {
                const [value, length, exists] = [answers[i * 3], answers[i * 3 + 1], answers[i * 3 + 2]];
                // a key of another type or no key answers nil, as MGET does
                if (value[0] || length[0] || exists[0] || Number(exists[1]) === 0) return null;
                const tooLong = Number(length[1]) > VALUE_MAX_BYTES;
                cut = cut || tooLong;
                return tooLong ? trimPartialUtf8(value[1]) : value[1];
            });
            const dropped = args.length > keys.length;
            return done(values, cut || dropped, cut ? [cutMessage()] : []);
        }
        case 'HGET': {
            await assertFieldSize(session, key, [args[1]]);
            return plain();
        }
        case 'HMGET': {
            await assertFieldSize(session, key, args.slice(1));
            return plain();
        }
        default:
            return plain();
    }
}

const cutMessage = (): string => `A string value was cut at ${VALUE_MAX_BYTES} bytes`;

/** `GETRANGE` of a string with its length and existence, so a missing key is nil and a long value is cut. */
async function stringRead(session: BoundedSession, key: string, from: number, to: number, whole: boolean): Promise<BoundedReply> {
    const [value, length, exists] = await session.pipeline([['GETRANGE', key, String(from), String(to)], ['STRLEN', key], ['EXISTS', key]]);
    for (const answer of [value, length, exists]) if (answer[0]) throw answer[0];
    if (Number(exists[1]) === 0) return { reply: null, truncated: false, messages: [] };
    const cut = whole && Number(length[1]) > VALUE_MAX_BYTES;
    return { reply: cut ? trimPartialUtf8(value[1]) : value[1], truncated: cut, messages: cut ? [cutMessage()] : [] };
}

/** A hash field cannot be read in part: one over the limit is refused (`HSTRLEN` says before it is read). */
async function assertFieldSize(session: BoundedSession, key: string, fields: string[]): Promise<void> {
    if (fields.length === 0) return;
    const answers = await session.pipeline(fields.map((field) => ['HSTRLEN', key, field]));
    for (let i = 0; i < answers.length; i++) {
        const [error, size] = answers[i];
        // a server without HSTRLEN (Redis before 3.2) cannot tell: the read goes on
        if (error) continue;
        if (Number(size) > VALUE_MAX_BYTES) throw new Error(`The value of field '${fields[i]}' is ${size} bytes: at most ${VALUE_MAX_BYTES} bytes are read at once`);
    }
}
