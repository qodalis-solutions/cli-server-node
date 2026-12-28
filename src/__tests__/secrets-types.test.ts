/**
 * Secret names as paths, the six types and their fields, canonical JSON, addressing a field (`secret://name#field`) and
 * the update of fields: every case of the shared fixture sections `secretPaths` and `secretFields`.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    CLI_SECRET_RESERVED_NAMES,
    SecretFieldsError,
    SecretTooLargeError,
    isValidSecretName,
    parseSecretReference,
    secretFolderOf,
    secretLeafOf,
    type CliSecretType,
} from '@qodalis/cli-server-abstractions';
import { buildSecretContent, canonicalJson, readSecretField, secretSealedLimit } from '../secrets/secret-types';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '2026-12-28-connections-and-secrets-vectors.json'), 'utf8'));
const paths = fixture.secretPaths;
const fields = fixture.secretFields;

/** Expands the fixture's `{ repeat, times }`, `{ join, with }`, `{ base64Of, times }` and `{ generate }` shorthands. */
function build(x: any): any {
    if (Array.isArray(x)) return x.map(build);
    if (x && typeof x === 'object') {
        if ('repeat' in x) return String(x.repeat).repeat(x.times);
        if ('join' in x) return x.join.map(build).join(x.with);
        if ('base64Of' in x) return Buffer.from(String(x.base64Of).repeat(x.times)).toString('base64');
        if ('generate' in x) return Object.fromEntries(Array.from({ length: x.generate.keys }, (_, i) => [`${x.generate.prefix}${i}`, 'v']));
        return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, build(v)]));
    }
    return x;
}

/** The sealed string of a case the way the vault makes it, for addressing cases (no validation). */
const sealedOf = (type: CliSecretType, f: Record<string, unknown>): string => (type === 'text' ? String(f.value) : type === 'json' ? canonicalJson(f.$) : canonicalJson(f));

describe('secret names are paths', () => {
    for (const c of paths.cases) {
        const name = build(c.name);
        const label = typeof name === 'string' && name.length > 40 ? `${name.slice(0, 20)}… (${name.length} characters)` : JSON.stringify(name);
        it(`${c.valid ? 'accepts' : 'refuses'} ${label}`, () => {
            expect(isValidSecretName(name), c.why ?? c.note ?? '').toBe(c.valid);
        });
    }
    it('anything that is not a string is refused', () => {
        for (const v of [undefined, null, 5, {}, []]) expect(isValidSecretName(v)).toBe(false);
    });
    it('folder and leaf of a name', () => {
        for (const f of paths.folders) {
            expect(secretFolderOf(f.name)).toBe(f.folder);
            expect(secretLeafOf(f.name)).toBe(f.leaf);
        }
    });
    it('lists the names that are routes of the API', () => {
        expect([...CLI_SECRET_RESERVED_NAMES]).toEqual(paths.reservedNames);
    });
});

describe('canonical JSON', () => {
    for (const [i, c] of fields.canonicalJson.cases.entries()) {
        it(`fields case ${i + 1}`, () => expect(canonicalJson(c.fields)).toBe(c.canonical));
    }
    for (const [i, c] of fields.canonicalJson.json.entries()) {
        it(`json document case ${i + 1}`, () => expect(canonicalJson(c.doc)).toBe(c.canonical));
    }
    it('keeps the order of the keys and never adds whitespace', () => {
        expect(canonicalJson({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe('{"b":1,"a":[1,{"d":2,"c":3}]}');
    });
});

describe('the fields of each type', () => {
    it('knows the limits of the fixture', () => {
        for (const [type, limit] of Object.entries(fields.limits)) expect(secretSealedLimit(type as CliSecretType)).toBe(limit);
    });

    for (const [i, c] of fields.types.entries()) {
        const input = build(c.fields);
        const label = `${c.type} case ${i + 1}: ${c.valid ? 'valid' : c.tooLarge ? 'too large' : `invalid (${(c.invalidFields ?? []).map((f: unknown) => String(f).slice(0, 20)).join(', ')})`}${c.note ? ` - ${c.note}` : ''}`;
        it(label, () => {
            const run = () => buildSecretContent(c.type, input);
            if (c.valid) {
                const content = run();
                if (c.sealed !== undefined) expect(content.sealed).toBe(build(c.sealed));
                if (c.certificate) expect(content.certificate).toEqual(c.certificate);
                else expect(content.certificate).toBeUndefined();
                if (c.file) expect(content.file).toEqual(c.file);
                return;
            }
            let error: unknown;
            try {
                run();
            } catch (err) {
                error = err;
            }
            if (c.tooLarge) {
                expect(error).toBeInstanceOf(SecretTooLargeError);
                return;
            }
            expect(error).toBeInstanceOf(SecretFieldsError);
            expect(Object.keys((error as SecretFieldsError).fields).sort()).toEqual([...c.invalidFields].sort());
            // an error names fields and never repeats a value
            expect(JSON.stringify((error as SecretFieldsError).fields)).not.toMatch(/correct-horse|BEGIN (EC |ENCRYPTED )?PRIVATE KEY/);
        });
    }

    it('the names of the fields are what a list shows: text has none, json lists the top-level keys of an object', () => {
        expect(buildSecretContent('text', { value: 'x' }).fieldNames).toEqual([]);
        expect(buildSecretContent('login', { username: 'a', password: 'b' }).fieldNames).toEqual(['username', 'password']);
        expect(buildSecretContent('json', { $: { smtp: { user: 'u' }, list: [1] } }).fieldNames).toEqual(['smtp', 'list']);
        expect(buildSecretContent('json', { $: [1] }).fieldNames).toEqual([]);
        expect(buildSecretContent('file', { content: 'aGVsbG8=' }).fieldNames).toEqual(['content', 'fileName', 'contentType']);
    });
});

describe('updating the fields', () => {
    for (const [i, c] of fields.merge.entries()) {
        const before = build(c.before);
        it(`${c.type} update ${i + 1}: ${JSON.stringify(c.patch).slice(0, 60)}`, () => {
            if (c.after) {
                const content = buildSecretContent(c.type, build(c.patch), before);
                expect(content.fields).toEqual(build(c.after));
                // the order is part of the contract
                expect(Object.keys(content.fields as object)).toEqual(Object.keys(build(c.after)));
                return;
            }
            let error: unknown;
            try {
                buildSecretContent(c.type, build(c.patch), before);
            } catch (err) {
                error = err;
            }
            expect(error).toBeInstanceOf(SecretFieldsError);
            expect(Object.keys((error as SecretFieldsError).fields).sort()).toEqual([...c.invalidFields].sort());
        });
    }
});

describe('addressing a field', () => {
    for (const [i, c] of fields.addressing.entries()) {
        it(`${c.type} case ${i + 1}: ${c.field === undefined ? '(no field)' : `#${c.field}`} -> ${JSON.stringify(c.expected)}${c.note ? ` - ${c.note}` : ''}`, () => {
            const got = readSecretField(c.type, sealedOf(c.type, c.fields), c.field);
            expect(got ?? null).toBe(c.expected);
        });
    }
});

describe('references', () => {
    for (const c of fields.references) {
        it(`${c.reference}${c.note ? ` - ${c.note}` : ''}`, () => {
            const got = parseSecretReference(c.reference);
            if (c.notAReference) return void expect(got).toBeUndefined();
            expect(got).toEqual({ name: c.name, ...(c.field !== undefined ? { field: c.field } : {}) });
        });
    }
});
