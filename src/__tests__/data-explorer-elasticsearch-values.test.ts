/**
 * Big integers in Elasticsearch answers (found against a real cluster: a `long` of 9007199254740993 reached the
 * client as 9007199254740992, because the client reads the answer with `JSON.parse`). No cluster is used.
 */
import { describe, it, expect } from 'vitest';
import { parseJsonKeepingBigIntegers, parseRequest } from '../../plugins/data-explorer-elasticsearch/elasticsearch-support';

describe('parseJsonKeepingBigIntegers', () => {
    it('keeps an integer beyond 2^53 as its digits and leaves safe integers as numbers', () => {
        expect(parseJsonKeepingBigIntegers('{"a":9007199254740993,"b":9007199254740991,"c":-9007199254740993,"d":-9007199254740991,"e":42,"f":0}')).toEqual({
            a: '9007199254740993',
            b: 9007199254740991,
            c: '-9007199254740993',
            d: -9007199254740991,
            e: 42,
            f: 0,
        });
        expect(parseJsonKeepingBigIntegers('{"max":9223372036854775807,"min":-9223372036854775808,"u":18446744073709551615}')).toEqual({ max: '9223372036854775807', min: '-9223372036854775808', u: '18446744073709551615' });
    });

    it('reads arrays and nested documents, and leaves decimals and exponents alone', () => {
        expect(parseJsonKeepingBigIntegers('{"hits":[{"x":12345678901234567890},{"x":1.5},{"x":1e30},{"x":12345678901234567890.5}],"n":{"m":[9007199254740993]}}')).toEqual({
            hits: [{ x: '12345678901234567890' }, { x: 1.5 }, { x: 1e30 }, { x: 12345678901234567890.5 }],
            n: { m: ['9007199254740993'] },
        });
    });

    it('does not touch digits inside strings, keys or escaped quotes', () => {
        const text = '{"9007199254740993":"9007199254740993","q":"say \\"9007199254740993\\" 9007199254740993","r":9007199254740993}';
        expect(parseJsonKeepingBigIntegers(text)).toEqual({ '9007199254740993': '9007199254740993', q: 'say "9007199254740993" 9007199254740993', r: '9007199254740993' });
    });

    it('parses everything else as JSON.parse does, and fails on text that is not JSON', () => {
        const text = '{"a":[true,false,null,"x",{"b":-0.25e2}],"c":""}';
        expect(parseJsonKeepingBigIntegers(text)).toEqual(JSON.parse(text));
        expect(parseJsonKeepingBigIntegers('[]')).toEqual([]);
        expect(parseJsonKeepingBigIntegers('7')).toBe(7);
        expect(() => parseJsonKeepingBigIntegers('{"a":')).toThrow();
    });

    it('reads the body of a request the same way', () => {
        expect(parseRequest('GET /i/_search\n{"query":{"term":{"big":9007199254740993}}}').body).toEqual({ query: { term: { big: '9007199254740993' } } });
    });
});
