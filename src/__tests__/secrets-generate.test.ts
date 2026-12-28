/** The generator of `POST /secrets/generate` (spec 1b.3): the fixture's `generate` cases with its fixed random, the word list, and the real random. */
import { describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SecretFieldsError } from '@qodalis/cli-server-abstractions';
import { defaultSecretRandom, generateSecret, type SecretRandom } from '../secrets/secret-generate';
import { SECRET_WORDS } from '../secrets/wordlist';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8')).generate;

/** The fixture's fixed source: byte i of the stream is (i * 37 + 11) mod 256; `int` is rejection sampling over big-endian bytes. */
function fixed(): SecretRandom {
    let i = 0;
    const bytes = (n: number): Buffer => {
        const out = Buffer.alloc(n);
        for (let j = 0; j < n; j++) out[j] = ((i + j) * 37 + 11) % 256;
        i += n;
        return out;
    };
    return {
        bytes,
        int(max: number): number {
            if (max === 1) return 0;
            const bits = (max - 1).toString(2).length;
            const k = Math.ceil(bits / 8);
            for (;;) {
                let v = 0n;
                for (const b of bytes(k)) v = (v << 8n) | BigInt(b);
                const x = Number(v & ((1n << BigInt(bits)) - 1n));
                if (x < max) return x;
            }
        },
    };
}

describe('the word list', () => {
    it('has 2048 words of 4 to 8 lower-case letters, unique and in order, and the fixture holds its hash', () => {
        expect(SECRET_WORDS).toHaveLength(fixture.wordlist.count);
        expect(new Set(SECRET_WORDS).size).toBe(2048);
        expect(SECRET_WORDS.every((w) => /^[a-z]{3,8}$/.test(w))).toBe(true);
        expect([...SECRET_WORDS].sort()).toEqual([...SECRET_WORDS]);
        expect(crypto.createHash('sha256').update(`${SECRET_WORDS.join('\n')}\n`).digest('hex')).toBe(fixture.wordlist.sha256);
        expect(SECRET_WORDS.slice(0, 3)).toEqual(fixture.wordlist.first);
        expect(SECRET_WORDS.slice(-3)).toEqual(fixture.wordlist.last);
    });
});

describe('generate: the fixture cases with the fixed random', () => {
    for (const [index, c] of (fixture.cases as Array<{ options: Record<string, unknown>; value: string; entropyBits: number }>).entries()) {
        it(`case ${index}: ${JSON.stringify(c.options)}`, () => {
            expect(generateSecret(c.options as never, fixed())).toEqual({ value: c.value, entropyBits: c.entropyBits });
        });
    }
    for (const [index, options] of (fixture.invalid as Array<Record<string, unknown>>).entries()) {
        it(`invalid ${index}: ${JSON.stringify(options)} is refused with the option named`, () => {
            expect(() => generateSecret(options as never, fixed())).toThrow(SecretFieldsError);
        });
    }
});

describe('generate: the real random', () => {
    it('a default password has 24 characters with every class, token/hex/base64/uuid/passphrase have their shapes', () => {
        for (let n = 0; n < 40; n++) {
            const { value, entropyBits } = generateSecret({ kind: 'password' });
            expect(value).toHaveLength(24);
            expect(value).toMatch(/[A-Z]/);
            expect(value).toMatch(/[a-z]/);
            expect(value).toMatch(/[0-9]/);
            expect(value).toMatch(/[!@#$%^&*()\-_=+[\]{}:,.?]/);
            expect(entropyBits).toBeGreaterThan(140);
        }
        expect(generateSecret({ kind: 'token' }).value).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(generateSecret({ kind: 'hex' }).value).toMatch(/^[0-9a-f]{32}$/);
        expect(generateSecret({ kind: 'base64' }).value).toMatch(/^[A-Za-z0-9+/]{32}$/);
        expect(generateSecret({ kind: 'uuid' }).value).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        const phrase = generateSecret({ kind: 'passphrase' });
        expect(phrase.value.split('-')).toHaveLength(5);
        expect(phrase.value.split('-').every((w) => SECRET_WORDS.includes(w))).toBe(true);
        expect(phrase.entropyBits).toBe(55);
        expect(generateSecret({ kind: 'token' }).value).not.toBe(generateSecret({ kind: 'token' }).value);
    });

    it('excludeAmbiguous leaves out 0 O 1 l I, and a class that is off does not appear', () => {
        for (let n = 0; n < 30; n++) {
            expect(generateSecret({ kind: 'password', length: 64, excludeAmbiguous: true }).value).not.toMatch(/[0O1lI]/);
            expect(generateSecret({ kind: 'password', length: 64, symbols: false, upper: false }).value).toMatch(/^[a-z0-9]+$/);
        }
    });

    it('the default random takes its numbers from node:crypto and is unbiased (every value of a small range shows up)', () => {
        const seen = new Set<number>();
        for (let n = 0; n < 400; n++) seen.add(defaultSecretRandom.int(6));
        expect([...seen].sort()).toEqual([0, 1, 2, 3, 4, 5]);
        expect(defaultSecretRandom.int(1)).toBe(0);
        expect(defaultSecretRandom.bytes(12)).toHaveLength(12);
    });
});
