/**
 * The parity run of the data explorer: the request list `2026-12-26-data-explorer-parity.json` (spec folder of the
 * web-cli worktree, or the file named by `DX_PARITY_LIST`) is run against every real database whose `DX_IT_*` variable
 * is set, through the routes, with the three standard sources (`ro`, `rw`, `restricted`). The .NET and Python servers run
 * the same list; `2026-12-26-data-explorer-parity-diff.js` compares what each wrote.
 *
 * Without `DX_PARITY_OUT` the test only asserts that every request succeeds or fails as the list says. With it, the
 * normalised answers are written to that file (`{ "<database>/<request id>": { status, body } }`).
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { EJSON } from 'bson';
import { MongoClient } from 'mongodb';
import Redis from 'ioredis';
import { DataExplorerLanguage } from '@qodalis/cli-server-abstractions';
import { PostgresDataExplorerProvider } from '../../../plugins/data-explorer-postgres/postgres-data-explorer-provider';
import { MysqlDataExplorerProvider } from '../../../plugins/data-explorer-mysql/mysql-data-explorer-provider';
import { MongoDataExplorerProvider } from '../../../plugins/data-explorer-mongo/mongo-data-explorer-provider';
import { RedisDataExplorerProvider } from '../../../plugins/data-explorer-redis/redis-data-explorer-provider';
import { ElasticsearchDataExplorerProvider } from '../../../plugins/data-explorer-elasticsearch/elasticsearch-data-explorer-provider';
import { startRealServer, RealServer } from './dx-real-helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const LIST = process.env.DX_PARITY_LIST ?? resolve(__dirname, '../../../../wt-dx-web-cli/docs/superpowers/specs/2026-12-26-data-explorer-parity.json');
const OUT = process.env.DX_PARITY_OUT;
const ALWAYS_DROPPED = ['executionTime'];

interface ParityRequest {
    id: string;
    method: 'GET' | 'POST';
    route: string;
    query?: Record<string, unknown>;
    body?: Record<string, unknown>;
    setup?: boolean;
    expectStatus?: number;
    expectSuccess?: boolean;
    expectAny?: boolean;
    ignoreKeys?: string[];
    sortRows?: boolean;
    ignoreError?: boolean;
    pick?: string[];
}
interface ParityDatabase {
    seed?: any;
    setup: ParityRequest[];
    requests: ParityRequest[];
    teardown: ParityRequest[];
}

const canon = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value as object).sort().map((k) => `${JSON.stringify(k)}:${canon((value as any)[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
};

/** The answer as the parity files hold it: volatile parts dropped, rows sorted when the database gives no order. */
export function normalise(status: number, body: any, request: ParityRequest): { status: number; body: unknown } {
    const dropped = new Set([...ALWAYS_DROPPED, ...(request.ignoreKeys ?? [])]);
    const walk = (value: any, key?: string): any => {
        if (Array.isArray(value)) {
            const items = value.map((v) => walk(v));
            return request.sortRows && (key === 'rows' || key === 'items') ? items.sort((a, b) => (canon(a) < canon(b) ? -1 : canon(a) > canon(b) ? 1 : 0)) : items;
        }
        if (value && typeof value === 'object') {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(value)) if (!dropped.has(k)) out[k] = walk(v, k);
            return out;
        }
        // Elasticsearch's own text of an answer holds the time it took
        return typeof value === 'string' ? value.replace(/"took":\d+/g, '"took":0') : value;
    };
    let result = walk(body);
    if (result && typeof result === 'object' && !Array.isArray(result)) {
        if (request.ignoreError && 'error' in result) result.error = '<error>';
        if (result.estimated === true) {
            delete result.count;
            delete result.total;
        }
        if (request.pick) result = Object.fromEntries(request.pick.filter((k) => k in result).map((k) => [k, result[k]]));
    }
    return { status, body: result };
}

const argument = (value: unknown): string | Buffer => (value && typeof value === 'object' && '$hex' in (value as object) ? Buffer.from((value as any).$hex, 'hex') : String(value));

describe.skipIf(!existsSync(LIST) || !['DX_IT_POSTGRES', 'DX_IT_MYSQL', 'DX_IT_MONGO', 'DX_IT_REDIS', 'DX_IT_ELASTICSEARCH'].some((v) => process.env[v]))('data explorer parity list', () => {
    const list = existsSync(LIST) ? JSON.parse(readFileSync(LIST, 'utf8')) : { databases: {} };
    const answers: Record<string, unknown> = {};

    afterAll(() => {
        if (OUT) {
            mkdirSync(dirname(OUT), { recursive: true });
            writeFileSync(OUT, JSON.stringify(answers, null, 1));
        }
    });

    const send = async (s: RealServer, r: ParityRequest): Promise<{ status: number; body: any }> => {
        let res;
        if (r.method === 'GET') {
            const query = new URLSearchParams(Object.entries(r.query ?? {}).map(([k, v]) => [k, String(v)])).toString();
            res = await s.get(`${r.route}?${query}`);
        } else {
            res = await s.post(r.route, r.body ?? {});
            // A write is asked about first: the person's agreement is the second call with the token of the first answer
            if (r.route === '/execute' && res.body?.errorCode === 'confirmation_required' && res.body.confirmation?.token && r.body?.confirmationToken === undefined) {
                res = await s.post(r.route, { ...(r.body ?? {}), confirmationToken: res.body.confirmation.token });
            }
        }
        return { status: res.status, body: res.body };
    };

    const runDatabase = (name: string, variable: string, build: (url: string) => Parameters<typeof startRealServer>[0], seed?: (url: string, spec: any) => Promise<() => Promise<void>>) => {
        const url = process.env[variable];
        describe.skipIf(!url)(name, () => {
            it('answers every request of the list as the list says', async () => {
                const spec: ParityDatabase = list.databases[name];
                const s = startRealServer(build(url!));
                let cleanup: (() => Promise<void>) | undefined;
                const problems: string[] = [];
                try {
                    if (seed) cleanup = await seed(url!, spec.seed);
                    for (const r of spec.setup) {
                        const res = await send(s, r);
                        if (!r.expectAny) expect(res.body.success ?? res.status < 400, `${name} setup ${r.body?.query}`).toBe(true);
                    }
                    for (const r of spec.requests) {
                        const res = await send(s, r);
                        const where = `${name}/${r.id}`;
                        if (r.setup) {
                            if (!r.expectAny) expect(res.body?.success ?? res.status < 400, `${where}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(true);
                            continue;
                        }
                        // The answer is recorded before it is judged, so the parity files hold it even when the list's expectation fails
                        answers[where] = normalise(res.status, res.body, r);
                        const shown = JSON.stringify(res.body).slice(0, 300);
                        if (res.status !== (r.expectStatus ?? 200)) problems.push(`${where}: status ${res.status} ${shown}`);
                        if (res.status === 200 && r.route === '/relations') {
                            // `total` is how many objects matched before the limit cut the list (the list's `relations-narrowed` asks for 1)
                            const { total, objects, truncated } = res.body;
                            if (!Number.isInteger(total) || total < objects.length || truncated !== total > objects.length) problems.push(`${where}: total ${total} with ${objects.length} objects, truncated ${truncated}`);
                        }
                        // The parity servers are open (no permission checks), so nothing is hidden from the caller
                        if (res.status === 200 && r.route === '/access' && 'grantsHidden' in res.body) problems.push(`${where}: grantsHidden on an open server`);
                        if (r.route === '/execute' && res.body.success !== (r.expectSuccess ?? true)) problems.push(`${where}: ${shown}`);
                        else if (r.route !== '/execute' && r.expectSuccess !== undefined && 'success' in res.body && res.body.success !== r.expectSuccess) problems.push(where);
                    }
                } finally {
                    for (const r of spec.teardown) await send(s, r).catch(() => undefined);
                    if (cleanup) await cleanup().catch(() => undefined);
                    s.dispose();
                }
                expect(problems.join('\n')).toBe('');
            });
        });
    };

    runDatabase('postgres', 'DX_IT_POSTGRES', (url) => ({
        language: DataExplorerLanguage.Sql,
        dialect: 'postgres',
        make: () => new PostgresDataExplorerProvider({ connectionString: url }),
        restricted: { allowedObjects: ['it_par_items'], maskColumns: ['label'] },
    }));
    runDatabase('mysql', 'DX_IT_MYSQL', (url) => ({
        language: DataExplorerLanguage.Sql,
        dialect: 'mysql',
        make: () => new MysqlDataExplorerProvider({ connectionString: url }),
        restricted: { allowedObjects: ['it_par_items'], maskColumns: ['label'] },
    }));
    runDatabase(
        'mongo',
        'DX_IT_MONGO',
        (url) => ({
            language: DataExplorerLanguage.Json,
            make: () => new MongoDataExplorerProvider({ connectionString: url, database: 'demo' }),
            restricted: { allowedObjects: ['it_par_docs'], maskColumns: ['name'] },
        }),
        async (url, seed) => {
            const client = new MongoClient(url);
            await client.connect();
            const collection = client.db('demo').collection(seed.collection);
            await collection.drop().catch(() => undefined);
            await collection.insertMany(seed.documents.map((d: unknown) => EJSON.parse(JSON.stringify(d), { relaxed: false })));
            return async () => {
                await collection.drop().catch(() => undefined);
                await client.close();
            };
        },
    );
    runDatabase(
        'redis',
        'DX_IT_REDIS',
        (url) => ({
            language: DataExplorerLanguage.Redis,
            make: () => new RedisDataExplorerProvider({ connectionString: url }),
            restricted: { allowedObjects: ['it_par_*'], maskColumns: ['score'] },
        }),
        async (url, seed) => {
            const redis = new Redis(url);
            const wipe = async () => {
                const keys = await redis.keys('it_par_*');
                if (keys.length) await redis.del(...keys);
            };
            await wipe();
            for (const command of seed as unknown[][]) await (redis as any).callBuffer(String(command[0]), ...command.slice(1).map(argument));
            return async () => {
                await wipe();
                redis.disconnect();
            };
        },
    );
    runDatabase(
        'elasticsearch',
        'DX_IT_ELASTICSEARCH',
        (url) => ({
            language: DataExplorerLanguage.Elasticsearch,
            make: () => new ElasticsearchDataExplorerProvider({ node: url }),
            restricted: { allowedObjects: ['it_par_*'], maskColumns: ['name'] },
        }),
        async (url, seed) => {
            // Plain HTTP with the exact body text (the explorer parses and prints a body, which would change `1.0`)
            const call = async (request: { method: string; path: string; body?: string; ignoreFailure?: boolean }) => {
                const res = await fetch(`${url}${request.path}`, { method: request.method, headers: { 'content-type': 'application/json' }, body: request.body });
                if (!res.ok && !request.ignoreFailure) throw new Error(`${request.method} ${request.path}: ${res.status} ${await res.text()}`);
            };
            for (const request of seed) await call(request);
            return async () => call({ method: 'DELETE', path: '/it_par_idx', ignoreFailure: true });
        },
    );
});
