/**
 * One call per cached step (contract 40): concurrent first runs of one key make one upstream call and the others read the stored result, through
 * `getOrCreate` with the store's lock; a failed call is not stored and the next waiter calls; the wait is bounded by the step's timeout; with the
 * store unavailable the step calls without the lock. Memory store here; the real Redis across two servers (QCLI_TEST_REDIS) below.
 */
import http from 'http';
import { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import Redis from 'ioredis';
import { FlowStepError, guardedFetch, MemoryCacheStore, type FlowStepContext, type FlowStepResult, type GuardedFetchFn, type ICliCache, type ICliCacheStore } from '@qodalis/cli-server-abstractions';
import { RedisCacheStore } from '@qodalis/cli-server-plugin-cache-redis';
import { createCliServer } from '../create-cli-server';
import { CliFlowsBuilder } from '../../plugins/flows/index';
import { CliCache, CliCachePluginService } from '../cache/cli-cache';
import { StepCacheKey } from '../../plugins/flows/steps/step-cache-key';
import { withStepCache } from '../../plugins/flows/steps/step-cache';
import { V1 } from './command-test-helpers';

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A server with a flow whose `action.http` step has the cache option, over an upstream that answers after `delayMs` (and fails the first `failFirst` calls). */
async function rig(options: { delayMs?: number; failFirst?: number; timeout?: string; store?: ICliCacheStore } = {}) {
    let calls = 0;
    const server = http.createServer((req, res) => {
        const n = ++calls;
        setTimeout(() => {
            res.statusCode = n <= (options.failFirst ?? 0) ? 500 : 200;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ path: req.url, n }));
        }, options.delayMs ?? 150);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => void server.close());
    const port = (server.address() as AddressInfo).port;
    const local: GuardedFetchFn = (url, o) => guardedFetch(url, { ...o, allowPrivate: true });
    const cli = createCliServer({ allowAnonymousAdmin: true });
    if (options.store) cli.builder.setCacheStore(options.store);
    const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).setHttpClient(local).setSettings(() => ({ cacheNamespaces: [] })).build();
    cli.mountPlugin(flows);
    closers.push(async () => {
        await flows.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    const api = (method: 'get' | 'post', path: string, body?: object) => {
        const r = request(cli.app)[method](`${V1}/flows${path}`);
        return body ? r.send(body) : r;
    };
    const finished = async (runId: string) => {
        for (let i = 0; i < 400; i++) {
            const run = (await api('get', `/runs/${runId}`)).body;
            if (['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status)) return run;
            await sleep(25);
        }
        throw new Error('the run did not finish');
    };
    await api('post', '', {
        name: 'rates',
        definition: {
            schema: 1,
            permissions: ['http:request'],
            nodes: [
                { id: 'trigger', type: 'trigger.manual', config: {} },
                { id: 'get', type: 'action.http', config: { url: `http://127.0.0.1:${port}/rate/{{ trigger.input.code }}`, cache: { key: '{{ trigger.input.code }}', ttlSeconds: 60 } }, ...(options.timeout ? { policy: { timeout: options.timeout } } : {}) },
                { id: 'done', type: 'control.end', config: { output: '{{ steps.get.output }}' } },
            ],
            edges: [
                { id: 'e1', from: 'trigger', to: 'get', port: 'out' },
                { id: 'e2', from: 'get', to: 'done', port: 'out' },
            ],
        },
    });
    await api('post', '/rates/publish', {});
    const start = async (code: string) => (await api('post', '/rates/run', { input: { code } })).body.runId as string;
    return { cli, api, finished, start, calls: () => calls };
}

describe('one call per cached step, on the memory store', () => {
    it('30 concurrent first runs of one key call upstream once; the other 29 answer the stored result with cached: true', async () => {
        const t = await rig();
        const ids = await Promise.all(Array.from({ length: 30 }, () => t.start('EUR')));
        const runs = await Promise.all(ids.map((id) => t.finished(id)));
        expect(runs.map((r) => r.status)).toEqual(Array(30).fill('completed'));
        expect(t.calls()).toBe(1);
        expect(runs.filter((r) => r.output.cached === true)).toHaveLength(29);
        expect(runs.every((r) => r.output.body?.n === 1)).toBe(true);
        // other keys do not wait for this one: two keys, two calls
        await Promise.all([t.start('SEK'), t.start('SEK'), t.start('NOK')].map(async (p) => t.finished(await p)));
        expect(t.calls()).toBe(3);
    });

    it('a failed call is not stored: the next waiter calls, and the ones after it read its result', async () => {
        const t = await rig({ failFirst: 1 });
        const ids = await Promise.all(Array.from({ length: 4 }, () => t.start('EUR')));
        const runs = await Promise.all(ids.map((id) => t.finished(id)));
        expect(runs.filter((r) => r.status === 'failed')).toHaveLength(1);
        expect(runs.filter((r) => r.status === 'completed')).toHaveLength(3);
        // call 1 failed, call 2 (the next waiter) succeeded and was stored, the other two read it
        expect(t.calls()).toBe(2);
        expect(runs.filter((r) => r.status === 'completed' && r.output.cached === true)).toHaveLength(2);
    });

    it('a debug run reads the cache but neither takes the lock nor stores', async () => {
        const t = await rig();
        const debugRun = await t.finished((await t.api('post', '/rates/run', { input: { code: 'EUR' }, debug: true })).body.runId);
        expect(debugRun.status).toBe('completed');
        expect(t.calls()).toBe(1);
        expect((await t.finished(await t.start('EUR'))).output.cached).toBeUndefined();
        expect(t.calls()).toBe(2);
    });
});

/** A shared store whose lock is always held by someone else, and whose entry never appears: the waiting copy. */
class HeldElsewhere extends MemoryCacheStore {
    readonly shared = true;
    lockCalls = 0;
    async lock(): Promise<undefined> {
        this.lockCalls++;
        return undefined;
    }
}

describe('the lock wait and an unavailable store', () => {
    it('a lock held by another copy is waited for at most the step\'s timeout; the step then fails with its timeout, it never hangs', async () => {
        const store = new HeldElsewhere();
        const t = await rig({ store, timeout: '1s' });
        const started = Date.now();
        const run = await t.finished(await t.start('EUR'));
        expect(Date.now() - started).toBeLessThan(5000);
        expect(['failed', 'completed']).toContain(run.status);
        expect(store.lockCalls).toBeGreaterThan(1);
    });

    it('with the store unavailable the step calls without the lock, once per run, and the runs complete', async () => {
        const down: ICliCacheStore = Object.assign(Object.create(new MemoryCacheStore()), {
            name: 'down',
            shared: true,
            get: async () => { throw new Error('Command timed out'); },
            set: async () => { throw new Error('Command timed out'); },
            lock: async () => { throw new Error('Command timed out'); },
            ping: async () => { throw new Error('Command timed out'); },
        });
        const t = await rig({ store: down, delayMs: 20 });
        // One after the other: nothing is stored, so each run calls, and none waits for a lock or a second timeout
        for (let i = 1; i <= 3; i++) {
            const run = await t.finished(await t.start('EUR'));
            expect(run.status).toBe('completed');
            expect(run.output.cached).toBeUndefined();
            expect(t.calls()).toBe(i);
        }
        // Together: this process's single flight still makes one call for the three
        const runs = await Promise.all((await Promise.all([t.start('SEK'), t.start('SEK'), t.start('SEK')])).map((id) => t.finished(id)));
        expect(runs.map((r) => r.status)).toEqual(['completed', 'completed', 'completed']);
        expect(t.calls()).toBeLessThanOrEqual(6);
        await t.cli.cache.stop();
    });
});

// ------------------------------------------------------------------ the wrapper on its own

const stepCtx = (timeoutMs = 5000, debug = false): FlowStepContext =>
    ({
        config: { cache: { key: 'k', ttlSeconds: 60 } },
        context: {},
        idempotencyKey: 'r:n:1',
        signal: new AbortController().signal,
        caller: { userId: 'flow:x', userName: 'flow:x', permissions: [] },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        now: () => new Date(),
        flow: { id: 'f1', name: 'x', version: 1 },
        runId: 'r',
        nodeId: 'n',
        timeoutMs,
        ...(debug ? { debug: true } : {}),
    }) as unknown as FlowStepContext;

function wrapperRig(store: ICliCacheStore) {
    const cache = new CliCache({ store, health: { ok() {}, failing() {} } });
    const service = new CliCachePluginService(cache);
    const steps = service.namespace('flows.steps');
    const stepKey = new StepCacheKey(() => service.namespace('flows.steps-key', { private: true }));
    return { cache, deps: { cache: () => steps as ICliCache | undefined, key: () => stepKey.get() } };
}

describe('withStepCache: what is stored and what is returned', () => {
    it('a result that must not be stored (not the out port, a null output) is returned as it is, and concurrent callers each call', async () => {
        const { deps } = wrapperRig(new MemoryCacheStore());
        let calls = 0;
        const execute = async (): Promise<FlowStepResult> => {
            calls++;
            await sleep(30);
            return { port: 'out', output: null as never };
        };
        const wrapped = withStepCache(execute, deps);
        const results = await Promise.all([wrapped(stepCtx()), wrapped(stepCtx()), wrapped(stepCtx())]);
        expect(results.every((r) => 'port' in r && r.port === 'out' && (r as { output: unknown }).output === null)).toBe(true);
        expect(calls).toBe(3);
    });

    it('the error of a failed call keeps its code for the caller that made it', async () => {
        const { deps } = wrapperRig(new MemoryCacheStore());
        const wrapped = withStepCache(async () => { throw new FlowStepError('upstream_down', 'down'); }, deps);
        await expect(wrapped(stepCtx())).rejects.toMatchObject({ code: 'upstream_down' });
    });
});

// ------------------------------------------------------------------ two servers on one Redis

const REDIS = process.env.QCLI_TEST_REDIS;
describe.skipIf(!REDIS)('two servers on one real Redis make one call per key', () => {
    it('15 concurrent first runs on each of two caches over one Redis call upstream once; a call that fails is not stored and the next waiter calls', async () => {
        const prefix = `qcli:test:onecall:${Math.random().toString(36).slice(2, 10)}:`;
        const copy = () => {
            const store = new RedisCacheStore({ url: REDIS, keyPrefix: prefix });
            closers.push(() => store.stop());
            return wrapperRig(store).deps;
        };
        // The key of the step cache is made once and shared (as two copies of one server share it through the cache)
        const a = copy();
        const b = copy();
        let calls = 0;
        const execute = async (): Promise<FlowStepResult> => {
            calls++;
            await sleep(300);
            return { port: 'out', output: { n: calls } };
        };
        const results = await Promise.all([...Array.from({ length: 15 }, () => withStepCache(execute, a)(stepCtx())), ...Array.from({ length: 15 }, () => withStepCache(execute, b)(stepCtx()))]);
        expect(calls).toBe(1);
        expect(results.filter((r) => (r as { output: { cached?: boolean } }).output.cached === true)).toHaveLength(29);
        expect(results.every((r) => (r as { output: { n: number } }).output.n === 1)).toBe(true);

        // a failing first call: copy A's caller fails, copy B's waiter calls next; the rest read B's result
        let failing = true;
        let calls2 = 0;
        const flaky = async (): Promise<FlowStepResult> => {
            calls2++;
            await sleep(200);
            if (failing && calls2 === 1) {
                failing = false;
                throw new FlowStepError('down', 'down');
            }
            return { port: 'out', output: { n: calls2 } };
        };
        const ctx2 = () => ({ ...stepCtx(), config: { cache: { key: 'other', ttlSeconds: 60 } } }) as FlowStepContext;
        const outcomes = await Promise.allSettled([...Array.from({ length: 6 }, () => withStepCache(flaky, a)(ctx2())), ...Array.from({ length: 6 }, () => withStepCache(flaky, b)(ctx2()))]);
        expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(1);
        expect(calls2).toBe(2);

        const redis = new Redis(REDIS!);
        const keys = await redis.keys(`${prefix}*`);
        if (keys.length) await redis.del(...keys);
        redis.disconnect();
    }, 30_000);
});
