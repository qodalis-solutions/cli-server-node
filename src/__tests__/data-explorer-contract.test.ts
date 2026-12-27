/** The data explorer workbench contract: the Mongo query reader and value normalisation (shared vectors). */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { COMPLETE_GUARD_MS, itTiming } from './data-explorer-timing';
import {
    MONGO_READ_OPERATIONS,
    MONGO_WRITE_OPERATIONS,
    normalizeValue,
    parseMongoQuery,
    parseRelaxedJson,
} from '@qodalis/cli-server-abstractions';

interface Vector {
    name: string;
    input: any;
    expected?: any;
    error?: boolean;
}

const file = JSON.parse(
    readFileSync(join(__dirname, 'fixtures', '2026-12-26-data-explorer-vectors.json'), 'utf8'),
) as Record<string, Vector[]>;

/** Builds the JavaScript value a `{"$js": ...}` vector input stands for. */
function realise(input: any): unknown {
    if (Array.isArray(input)) return input.map(realise);
    if (input && typeof input === 'object' && !('$js' in input)) {
        return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, realise(v)]));
    }
    if (!input || typeof input !== 'object') return input;
    switch (input.$js) {
        case 'bigint':
            return BigInt(input.value);
        case 'number':
            return Number(input.value);
        case 'date':
            return new Date(input.value);
        case 'bytes':
            return input.base64 !== undefined
                ? new Uint8Array(Buffer.from(input.base64, 'base64'))
                : Buffer.alloc(input.length, input.fill ?? 0);
        case 'nan':
            return NaN;
        case 'infinity':
            return Infinity;
        case '-infinity':
            return -Infinity;
        case 'decimal': {
            class Decimal128 {
                constructor(private readonly text: string) {}
                toString(): string {
                    return this.text;
                }
            }
            return new Decimal128(input.value);
        }
        default:
            throw new Error(`unknown vector input ${input.$js}`);
    }
}

/** `{"$repeatBase64Of": byte, "length": n}` stands for the base64 of n copies of the byte. */
function expandExpected(value: any): any {
    if (Array.isArray(value)) return value.map(expandExpected);
    if (value && typeof value === 'object') {
        if ('$repeatBase64Of' in value) return Buffer.alloc(value.length, value.$repeatBase64Of).toString('base64');
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandExpected(v)]));
    }
    return value;
}

describe('parseMongoQuery vectors', () => {
    for (const v of file.mongoQueries) {
        it(v.name, () => {
            const result = parseMongoQuery(v.input);
            if (v.error) {
                expect(result).toHaveProperty('error');
                expect(typeof (result as { error: string }).error).toBe('string');
            } else {
                expect(result).toEqual(v.expected);
            }
        });
    }

    it('names the supported operations when one is unknown', () => {
        const result = parseMongoQuery('db.users.drop()') as { error: string };
        for (const op of [...MONGO_READ_OPERATIONS, ...MONGO_WRITE_OPERATIONS]) expect(result.error).toContain(op);
    });
});

describe('parseRelaxedJson vectors', () => {
    for (const v of file.relaxedJson) {
        it(v.name, () => {
            if (v.error) expect(() => parseRelaxedJson(v.input)).toThrow(SyntaxError);
            else expect(parseRelaxedJson(v.input)).toEqual(v.expected);
        });
    }

    it('reports the position of the error', () => {
        expect(() => parseRelaxedJson('{a: 1, b: @}')).toThrow(/position 10/);
    });

    it('does not let a __proto__ key change the prototype', () => {
        const value = parseRelaxedJson('{"__proto__": {"polluted": true}}') as any;
        expect(value.polluted).toBeUndefined();
        expect(({} as any).polluted).toBeUndefined();
        expect(Object.keys(value)).toEqual(['__proto__']);
    });

    it('refuses nesting deeper than the limit instead of overflowing the stack', () => {
        expect(() => parseRelaxedJson('['.repeat(5000) + ']'.repeat(5000))).toThrow(SyntaxError);
    });
});

describe('normalizeValue vectors', () => {
    for (const v of file.values) {
        it(v.name, () => {
            expect(normalizeValue(realise(v.input))).toEqual(expandExpected(v.expected));
        });
    }

    it('does not change its input', () => {
        const input = { a: 10n ** 20n, list: [new Date(0), { b: Buffer.from('x') }] };
        const before = { a: input.a, list0: input.list[0], list1: input.list[1], inner: (input.list[1] as any).b };
        const out = normalizeValue(input).value as any;
        expect(out).not.toBe(input);
        expect(input.a).toBe(before.a);
        expect(input.list[0]).toBe(before.list0);
        expect(input.list[1]).toBe(before.list1);
        expect((input.list[1] as any).b).toBe(before.inner);
        expect(() => JSON.stringify(out)).not.toThrow();
    });

    it('returns instances of other classes and values deeper than 32 levels as they are', () => {
        class Point {
            x = 10n;
        }
        const point = new Point();
        expect(normalizeValue({ p: point }).value).toEqual({ p: point });
        let deep: any = { v: 10n ** 20n };
        for (let i = 0; i < 40; i++) deep = { n: deep };
        expect(() => normalizeValue(deep)).not.toThrow();
    });

    it('turns a value that holds itself into null where it repeats', () => {
        const node: any = { name: 'a', list: [] as unknown[] };
        node.self = node;
        node.list.push(node, { inner: node });
        const out = normalizeValue(node).value as any;
        expect(out.name).toBe('a');
        expect(out.self).toBeNull();
        expect(out.list).toEqual([null, { inner: null }]);
        expect(() => JSON.stringify(out)).not.toThrow();
        const array: any[] = [1];
        array.push(array);
        expect(normalizeValue(array).value).toEqual([1, null]);
    });

    it('keeps a part shared by two places in both of them', () => {
        const shared = { n: 10n ** 20n };
        expect(normalizeValue({ a: shared, b: [shared] }).value).toEqual({ a: { n: '100000000000000000000' }, b: [{ n: '100000000000000000000' }] });
    });

    const sharedParts = (): any => {
        // Each level holds the level below twice: 2^22 paths to the bottom
        let level: any = { leaf: 10n ** 20n };
        for (let i = 0; i < 22; i++) level = { a: level, b: level };
        return level;
    };

    // Wall-clock bound: outside CI only
    itTiming('does not slow down on parts that are shared many times', () => {
        const level = sharedParts();
        // The fastest of three runs under a bound: a load spike cannot fail it, the 2^22 paths of a walk that does not share can
        let best = Infinity;
        let out = normalizeValue(level);
        for (let i = 0; i < 3; i++) {
            const start = performance.now();
            out = normalizeValue(level);
            best = Math.min(best, performance.now() - start);
        }
        expect(best).toBeLessThan(5000);
        expect(out.type).toBe('object');
    });

    it('completes on parts that are shared many times', { timeout: COMPLETE_GUARD_MS }, () => {
        expect(normalizeValue(sharedParts()).type).toBe('object');
    });

    it('stops after 100,000 visited values and returns the rest as it is', () => {
        const raw = { n: 10n ** 20n };
        const list = [...Array.from({ length: 100_000 }, () => 1), raw, { later: raw }];
        const out = normalizeValue(list).value as unknown[];
        expect(out).toHaveLength(100_002);
        // The list itself is the first visit: the 100,000 numbers use the rest of the budget, what follows stays as it was
        expect(out[100_000]).toBe(raw);
        expect(out[100_001]).toEqual({ later: raw });
    });

    it('maps undefined to null', () => {
        expect(normalizeValue(undefined)).toEqual({ value: null, type: 'null' });
    });

    it('maps an invalid date to null', () => {
        expect(normalizeValue(new Date('nope'))).toEqual({ value: null, type: 'date' });
    });
});

describe('operation lists', () => {
    it('are the lists the Mongo provider supports', () => {
        expect([...MONGO_READ_OPERATIONS]).toEqual([
            'find',
            'findOne',
            'aggregate',
            'countDocuments',
            'estimatedDocumentCount',
            'distinct',
        ]);
        expect([...MONGO_WRITE_OPERATIONS]).toEqual([
            'insertOne',
            'insertMany',
            'updateOne',
            'updateMany',
            'deleteOne',
            'deleteMany',
        ]);
    });
});
