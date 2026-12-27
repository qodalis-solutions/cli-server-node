/** Longest binary value sent to a client: the first bytes are kept and `size` tells the total. */
const BINARY_PREVIEW_BYTES = 4096;

/** Values nested deeper than this are returned as they are. */
const MAX_DEPTH = 32;

/** Values visited at most: a value that shares parts of itself many times is cut here, the rest returned as it is. */
const MAX_VISITED = 100_000;

interface Walk {
    visited: number;
    /** The arrays and objects being converted, from the top to the current one: meeting one again is a cycle. */
    path: Set<object>;
}

/**
 * Turns a value a database driver returned into one JSON can carry, and names its type.
 * Integers beyond 2^53 and decimals travel as strings, dates as ISO 8601, bytes as
 * `{ $binary, size }` (base64 of the first 4096 bytes), `NaN` and infinities as null.
 * Arrays and plain objects are converted inside too (a new value; the input is not changed), down to
 * 32 levels; deeper values and instances of other classes are returned as they are. A value that holds
 * itself (a cycle) becomes null where it repeats. After 100,000 visited values (shared parts are visited each
 * time they are met) the rest is returned as it is, so a value of many shared parts cannot take long. `type`
 * names the top-level value only.
 * @param value - The value as the driver returned it.
 * @returns The JSON-safe value and its type (`string`, `number`, `boolean`, `object`, `array`, `null`, `bigint`, `decimal`, `date` or `binary`).
 */
export function normalizeValue(value: unknown): { value: unknown; type: string } {
    return normalizeAt(value, 0, { visited: 0, path: new Set() });
}

function normalizeAt(value: unknown, depth: number, walk: Walk): { value: unknown; type: string } {
    if (++walk.visited > MAX_VISITED) {
        // Out of budget: as it is (the type is only a hint here)
        return { value, type: value === null || value === undefined ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'object' ? 'object' : typeof value };
    }
    if (value === null || value === undefined) return { value: null, type: 'null' };
    switch (typeof value) {
        case 'string':
            return { value, type: 'string' };
        case 'boolean':
            return { value, type: 'boolean' };
        case 'bigint':
            return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
                ? { value: Number(value), type: 'number' }
                : { value: value.toString(), type: 'bigint' };
        case 'number':
            if (!Number.isFinite(value)) return { value: null, type: 'number' };
            if (Number.isInteger(value) && Math.abs(value) > Number.MAX_SAFE_INTEGER) {
                return { value: BigInt(value).toString(), type: 'bigint' };
            }
            return { value, type: 'number' };
        case 'object':
            break;
        default:
            return { value: String(value), type: 'string' };
    }
    if (walk.path.has(value as object)) return { value: null, type: 'null' };
    if (Array.isArray(value)) {
        if (depth >= MAX_DEPTH) return { value, type: 'array' };
        walk.path.add(value);
        const items = value.map((item) => normalizeAt(item, depth + 1, walk).value);
        walk.path.delete(value);
        return { value: items, type: 'array' };
    }
    if (value instanceof Date) {
        return { value: Number.isNaN(value.getTime()) ? null : value.toISOString(), type: 'date' };
    }
    if (value instanceof Uint8Array) {
        // Buffer is a Uint8Array.
        const head = value.subarray(0, BINARY_PREVIEW_BYTES);
        return {
            value: { $binary: Buffer.from(head.buffer, head.byteOffset, head.byteLength).toString('base64'), size: value.byteLength },
            type: 'binary',
        };
    }
    const ctorName = (value as { constructor?: { name?: string } }).constructor?.name;
    if ((ctorName === 'Decimal128' || ctorName === 'Decimal') && typeof (value as { toString?: unknown }).toString === 'function') {
        return { value: String(value), type: 'decimal' };
    }
    const proto = Object.getPrototypeOf(value);
    if (depth >= MAX_DEPTH || (proto !== Object.prototype && proto !== null)) return { value, type: 'object' };
    const copy: Record<string, unknown> = {};
    walk.path.add(value);
    for (const [key, item] of Object.entries(value)) {
        // defineProperty keeps a `__proto__` key an ordinary key.
        Object.defineProperty(copy, key, {
            value: normalizeAt(item, depth + 1, walk).value,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    walk.path.delete(value);
    return { value: copy, type: 'object' };
}
