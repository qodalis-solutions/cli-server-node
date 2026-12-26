/** The step result cache and the cache.invalidate step (contract 35.6, vectors 35.8): key derivation, what is stored, validation. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { FlowStepError, type FlowStepContext, type FlowStepResult, type ICliCache } from '@qodalis/cli-server-abstractions';
import { CliCache, CliCachePluginService } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';
import { FlowStepRegistry, registerBuiltInSteps } from '../../plugins/flows/steps/registry';
import { createHash } from 'crypto';
import { StepCacheKey } from '../../plugins/flows/steps/step-cache-key';
import { canonicalJson, stepCacheEntryKey, stepCacheRequest, stepCacheTag, withStepCache } from '../../plugins/flows/steps/step-cache';
import { createCacheInvalidateStep } from '../../plugins/flows/steps/cache-invalidate';
import { validateDefinition } from '../../plugins/flows/validate';
import type { FlowDefinition } from '../../plugins/flows/model';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-cache-one-mechanism-vectors.json'), 'utf8')) as {
    stepCache: {
        keys: Array<{ flowId: string; version: number; nodeId: string; key: string; kind: 'http' | 'command'; config: Record<string, unknown>; request: string; requestDigest: string; secret: string; hash: string; entryKey: string; tag: string }>;
        behaviour: Array<{ name: string; calls: Array<Record<string, any>> }>;
        validation: Case[];
    };
    cacheInvalidate: { validation: Case[] };
};
interface Case {
    name: string;
    type: string;
    config: Record<string, unknown>;
    issues: Array<{ code: string; field: string }>;
    permissions?: string[];
    cacheNamespaces?: string[];
}

/** `{ "$repeat": { text, count } }` in a vector stands for the text repeated. */
const expand = (value: any): any => {
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === 'object') {
        if (value.$repeat) return String(value.$repeat.text).repeat(value.$repeat.count);
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
    }
    return value;
};

describe('the key of a cached step result', () => {
    for (const k of vectors.stepCache.keys) {
        it(`${k.flowId} v${k.version} ${k.nodeId} with the key ${JSON.stringify(k.key)} and ${k.kind} ${JSON.stringify(k.config)}`, () => {
            const request = stepCacheRequest(k.kind, k.config);
            expect(request).toBe(k.request);
            expect(createHash('sha256').update(request, 'utf8').digest('hex')).toBe(k.requestDigest);
            expect(Buffer.from(k.secret, 'base64').length).toBe(32);
            expect(stepCacheEntryKey(k.flowId, k.version, k.nodeId, k.key, request, Buffer.from(k.secret, 'base64'))).toBe(k.entryKey);
            expect(k.entryKey.endsWith(`:${k.hash}`)).toBe(true);
            expect(stepCacheTag(k.flowId)).toBe(k.tag);
        });
    }

    it('canonical JSON: keys sorted by their UTF-8 bytes, recursively, no whitespace, undefined left out, array order kept', () => {
        expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null }, u: undefined })).toBe('{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
        // U+FF5E sorts before U+1F600 by code point (UTF-8), though not by UTF-16 code units
        expect(canonicalJson({ '\u{1F600}': 1, '\uFF5E': 2 })).toBe('{"\uFF5E":2,"\u{1F600}":1}');
    });
});

function rig() {
    let now = Date.now();
    const cache = new CliCache({ store: new MemoryCacheStore({ now: () => now }), now: () => now });
    const service = new CliCachePluginService(cache);
    const steps = service.namespace('flows.steps');
    const stepKey = new StepCacheKey(() => service.namespace('flows.steps-key', { private: true }));
    const deps = { cache: () => steps as ICliCache | undefined, key: () => stepKey.get() };
    return { cache, service, steps, stepKey, deps, advance: (s: number) => void (now += s * 1000) };
}

const ctx = (config: Record<string, unknown>, flowId: string, nodeId: string, debug: boolean, version = 1): FlowStepContext =>
    ({
        config,
        context: {},
        idempotencyKey: 'r:n:1',
        signal: new AbortController().signal,
        caller: { userId: 'flow:x', userName: 'flow:x', permissions: [] },
        logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
        now: () => new Date(),
        flow: { id: flowId, name: 'x', version },
        runId: 'r',
        nodeId,
        ...(debug ? { debug: true } : {}),
    }) as unknown as FlowStepContext;

describe('what a step stores and when it answers from the cache', () => {
    for (const c of vectors.stepCache.behaviour) {
        it(c.name, async () => {
            const { deps, steps, advance } = rig();
            let executed = 0;
            let next: Record<string, any> = {};
            const execute = async (): Promise<FlowStepResult> => {
                executed++;
                if (next.error) throw new FlowStepError(next.error.code, 'failed');
                return { port: 'out', output: expand(next.output) };
            };
            for (const call of c.calls) {
                if (call.op === 'advance') advance(call.seconds);
                else if (call.op === 'invalidateFlow') await steps.deleteByTag(stepCacheTag(call.flowId));
                else if (call.op === 'together') {
                    // `count` calls start at once (each execution takes about 20 ms); the n-th execution gets results[min(n, len-1)]
                    let executions = 0;
                    const slow = async (): Promise<FlowStepResult> => {
                        const result = call.results[Math.min(executions++, call.results.length - 1)];
                        await new Promise((r) => setTimeout(r, 20));
                        if (result.error) throw new FlowStepError(result.error, 'failed');
                        return { port: 'out', output: expand(result.output) };
                    };
                    const keys: string[] = call.keys ?? [call.key];
                    const wrapped = withStepCache(slow, deps, call.kind ?? 'http');
                    const outcomes = await Promise.allSettled(Array.from({ length: call.count }, (_, i) => wrapped(ctx({ cache: { key: keys[i % keys.length], ttlSeconds: call.ttlSeconds } }, call.flowId, call.nodeId, false, call.version ?? 1))));
                    expect(executions, `${c.name}: executed`).toBe(call.expect.executed);
                    expect(outcomes.filter((o) => o.status === 'fulfilled' && (o.value as any).output?.cached === true).length, `${c.name}: cached`).toBe(call.expect.cached);
                    expect(outcomes.filter((o) => o.status === 'rejected').length, `${c.name}: failed`).toBe(call.expect.failed);
                }
                else {
                    next = call.result;
                    const before = executed;
                    const wrapped = withStepCache(execute, deps, call.kind ?? 'http');
                    const result = (await wrapped(ctx({ ...(call.config ?? {}), cache: { key: call.key, ttlSeconds: call.ttlSeconds } }, call.flowId, call.nodeId, call.debug === true, call.version ?? 1)).catch((e) => e)) as any;
                    if (result instanceof Error) {
                        expect(call.expect.executed).toBe(true);
                        continue;
                    }
                    expect(executed - before === 1, `${c.name}: executed`).toBe(call.expect.executed);
                    expect(result.output?.cached === true, `${c.name}: cached`).toBe(call.expect.cached);
                    expect(result.port).toBe('out');
                    if (call.expect.cached) expect(result.output.status).toBe(200);
                }
            }
        });
    }

    it('without a cache service the step simply runs; a cache that fails does not fail the step', async () => {
        let runs = 0;
        const execute = async (): Promise<FlowStepResult> => ({ port: 'out', output: { n: ++runs } });
        const config = { cache: { key: 'k', ttlSeconds: 10 } };
        const none = withStepCache(execute, { cache: () => undefined, key: async () => undefined });
        expect(((await none(ctx(config, 'f', 'n', false))) as any).output).toEqual({ n: 1 });
        const broken = { get: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); }, getOrCreate: async () => { throw new Error('down'); } } as never;
        const wrapped = withStepCache(execute, { cache: () => broken, key: async () => Buffer.alloc(32, 1) });
        expect(((await wrapped(ctx(config, 'f', 'n', false))) as any).output).toEqual({ n: 2 });
        // a step without the option is untouched
        expect(((await wrapped(ctx({}, 'f', 'n', false))) as any).output).toEqual({ n: 3 });
    });
});

const registry = new FlowStepRegistry();
registerBuiltInSteps(registry);

function issuesOf(c: Case): Array<{ code: string; field: string }> {
    const definition: FlowDefinition = {
        schema: 1,
        nodes: [
            { id: 'trigger', type: 'trigger.manual', config: {} },
            { id: 'step', type: c.type, config: expand(c.config) },
            { id: 'done', type: 'control.end', config: {} },
        ],
        edges: [
            { id: 'e1', from: 'trigger', to: 'step', port: 'out' },
            { id: 'e2', from: 'step', to: 'done', port: 'out' },
        ],
        permissions: c.permissions ?? [],
    };
    const context = { hasPermission: () => true, cacheNamespaces: c.cacheNamespaces ?? [] };
    return validateDefinition(definition, registry, context)
        .filter((i) => i.nodeId === 'step' && i.severity === 'error')
        .map((i) => ({ code: i.code, field: i.field ?? '' }));
}

describe('validation vectors', () => {
    for (const c of [...vectors.stepCache.validation.map((x) => ({ ...x, group: 'step cache' })), ...vectors.cacheInvalidate.validation.map((x) => ({ ...x, group: 'cache.invalidate' }))]) {
        it(`${c.group}: ${c.name}`, () => {
            const sort = (a: Array<{ code: string; field: string }>) => [...a].sort((x, y) => (x.code + x.field).localeCompare(y.code + y.field));
            expect(sort(issuesOf(c))).toEqual(sort(c.issues));
        });
    }
});

describe('the cache.invalidate step at run time', () => {
    const run = (config: Record<string, unknown>, namespaces: string[] = []) => {
        const r = rig();
        const step = createCacheInvalidateStep({ cache: () => r.service, namespaces: () => namespaces });
        return { r, run: () => step(ctx(config, 'f1', 'n', false)) };
    };

    it('deletes by tag and by key in the namespace and answers how many', async () => {
        const { r, run: go } = run({ namespace: 'flows.steps', tags: ['flow:f1'], keys: ['f2:n:x'] });
        await r.steps.set('f1:n:a', 1, { tags: ['flow:f1'] });
        await r.steps.set('f1:n:b', 2, { tags: ['flow:f1'] });
        await r.steps.set('f2:n:x', 3);
        await r.steps.set('f3:n:y', 4);
        expect(await go()).toEqual({ port: 'out', output: { namespace: 'flows.steps', deleted: 3 } });
        expect(await r.steps.get('f3:n:y')).toBe(4);
        expect(await r.steps.get('f1:n:a')).toBeUndefined();
    });

    it('refuses a namespace that is not flows.steps or in the option, even when the definition predates it', async () => {
        const { run: go } = run({ namespace: 'content', tags: ['a'] });
        await expect(go()).rejects.toMatchObject({ code: 'namespace_not_allowed' });
        const allowed = run({ namespace: 'content', tags: ['a'] }, ['content']);
        await expect(allowed.run()).resolves.toMatchObject({ port: 'out' });
    });

    it('is unavailable without a cache service', () => {
        const r = new FlowStepRegistry();
        registerBuiltInSteps(r, { deps: { stepCache: () => undefined, cacheService: () => undefined, cacheNamespaces: () => [] } as never });
        expect(r.isAvailable('cache.invalidate')).toBe(false);
    });
});

describe('the key of the step cache (contract 39)', () => {
    const config = { url: 'https://rates.example/eur', cache: { key: 'EUR', ttlSeconds: 600 } };
    const counted = () => {
        let runs = 0;
        return { runs: () => runs, execute: async (): Promise<FlowStepResult> => ({ port: 'out', output: { status: 200, n: ++runs } }) };
    };

    it('the entry key under flows.steps carries a hex HMAC, not the sha256 of the old scheme', async () => {
        const { deps, steps, stepKey } = rig();
        const { execute } = counted();
        await withStepCache(execute, deps)(ctx(config, 'f1', 'get', false));
        const secret = (await stepKey.get())!;
        const expected = stepCacheEntryKey('f1', 1, 'get', 'EUR', stepCacheRequest('http', config), secret);
        expect(await steps.get(expected)).toMatchObject({ status: 200, n: 1 });
        const old = `f1:1:get:${createHash('sha256').update(`EUR\u0000${createHash('sha256').update(stepCacheRequest('http', config), 'utf8').digest('hex')}`, 'utf8').digest('hex')}`;
        expect(expected).not.toBe(old);
        expect(await steps.get(old)).toBeUndefined();
    });

    it('a lost key entry: a new key is made and the old results are never hit (they expire by their TTL)', async () => {
        const { deps, steps, service, stepKey, advance } = rig();
        const step = counted();
        const wrapped = withStepCache(step.execute, deps);
        const first = (await wrapped(ctx(config, 'f1', 'get', false))) as any;
        expect(first.output.cached).toBeUndefined();
        expect(((await wrapped(ctx(config, 'f1', 'get', false))) as any).output.cached).toBe(true);
        const oldKey = (await stepKey.get())!;
        // the entry is lost (a clear everywhere, an eviction) and the event that says so reaches the process
        expect(await service.namespace('flows.steps-key').delete('key')).toBe(true);
        stepKey.invalidated({ origin: 'b', namespace: 'flows.steps-key', keys: ['flows.steps-key:key'] });
        const again = (await wrapped(ctx(config, 'f1', 'get', false))) as any;
        expect(again.output.cached).toBeUndefined();
        expect(step.runs()).toBe(2);
        const newKey = (await stepKey.get())!;
        expect(newKey.equals(oldKey)).toBe(false);
        // the old result is still stored, under the old key's name, and nothing reads it
        const oldName = stepCacheEntryKey('f1', 1, 'get', 'EUR', stepCacheRequest('http', config), oldKey);
        expect(await steps.get(oldName)).toMatchObject({ n: 1 });
        expect(((await wrapped(ctx(config, 'f1', 'get', false))) as any).output).toMatchObject({ n: 2, cached: true });
        advance(601);
        expect(await steps.get(oldName)).toBeUndefined();
    });

    it('a key that cannot be had never fails the step and never reaches the log: the step runs, uncached', async () => {
        const warnings: string[] = [];
        const step = counted();
        const wrapped = withStepCache(step.execute, { cache: () => ({}) as never, key: async () => { throw new Error('the cache is down'); } });
        const c = { ...ctx(config, 'f1', 'get', false), logger: { debug: () => undefined, info: () => undefined, warn: (m: string) => void warnings.push(m), error: () => undefined } } as FlowStepContext;
        expect(((await wrapped(c)) as any).output.n).toBe(1);
        expect(((await wrapped(c)) as any).output.n).toBe(2);
        expect(warnings).toHaveLength(2);
        expect(warnings.join('\n')).toContain('the cache is down');
    });
});
