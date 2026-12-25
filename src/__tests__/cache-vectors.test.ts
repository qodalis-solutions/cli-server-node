/** The cache sections of the shared vectors (2026-12-25 events-transport-and-cache design, section 16). */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
    cacheKeyProblem,
    cacheNamespaceOf,
    cliEtag,
    cliNotModified,
    cliResponseCacheKey,
    cliResponseNotStoredReason,
    cliResponseUncacheable,
} from '@qodalis/cli-server-abstractions';

const file = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-25-events-cache-vectors.json'), 'utf8'));

/** `{"$repeat":[text,n]}` stands for the text repeated n times, anywhere in a value. */
function expand<T>(value: T): T {
    if (Array.isArray(value)) return value.map(expand) as T;
    if (value && typeof value === 'object') {
        const repeat = (value as { $repeat?: [string, number] }).$repeat;
        if (repeat) return repeat[0].repeat(repeat[1]) as T;
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)])) as T;
    }
    return value;
}
const label = (v: unknown) => JSON.stringify(v)?.slice(0, 70);

describe('cacheKeys', () => {
    it.each(file.cacheKeys.valid.map((c: { key: unknown }) => [label(c.key), expand(c)]))('valid %s', (_l, c: { key: string; namespace: string }) => {
        expect(cacheKeyProblem(c.key)).toBeUndefined();
        expect(cacheNamespaceOf(c.key)).toBe(c.namespace);
    });
    it.each(file.cacheKeys.invalid.map((k: unknown) => [label(k), expand(k)]))('invalid %s', (_l, k) => expect(cacheKeyProblem(k)).toBeDefined());
});

describe('etag', () => {
    it.each(file.etag.map((c: { body: unknown }) => [label(c.body), expand(c)]))('%s', (_l, c: { body: string; etag: string }) => expect(cliEtag(c.body)).toBe(c.etag));
});

describe('notModified', () => {
    it.each(file.notModified.map((c: unknown, i: number) => [`${i}: ${label(c)}`, c]))('%s', (_l, c: { headers: Record<string, string>; validators: Record<string, string | number>; result: boolean }) =>
        expect(cliNotModified(c.headers, c.validators)).toBe(c.result),
    );
});

describe('responseCacheKeys', () => {
    it.each(file.responseCacheKeys.map((c: unknown, i: number) => [`${i}: ${label(c)}`, c]))('%s', (_l, c: { host?: string; path: string; query: string; headers: Record<string, string>; vary?: string[]; scope?: string; key: string }) =>
        expect(cliResponseCacheKey(c)).toBe(c.key),
    );
});

describe('responseCacheable', () => {
    it.each(file.responseCacheable.requests.map((c: unknown, i: number) => [`request ${i}: ${label(c)}`, c]))('%s', (_l, c: { method: string; headers: Record<string, string>; principal?: boolean; afterGuard?: boolean; uncacheable: boolean }) =>
        expect(cliResponseUncacheable({ method: c.method, headers: c.headers }, c.principal, c.afterGuard ?? false)).toBe(c.uncacheable),
    );
    it.each(file.responseCacheable.responses.map((c: unknown, i: number) => [`response ${i}: ${label(c)}`, c]))('%s', (_l, c: { status: number; headers: Record<string, string>; bytes: number; maxEntryBytes?: number; reason: string | null }) =>
        expect(cliResponseNotStoredReason({ status: c.status, headers: c.headers, bytes: c.bytes }, c.maxEntryBytes) ?? null).toBe(c.reason),
    );
});
