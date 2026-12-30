/**
 * The logs-seq plugin installed from its entry point (`builder.addPlugin`): without a Seq URL it is needs-configuration and intercepts nothing; with one
 * the console capture is installed, the store is published as the plugin service `logs.store` (unless `readHistory` is off) and the Console's Logs routes
 * read from it, and a graceful shutdown takes the capture off and sends what is queued. The package.json block follows the entry.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import request from 'supertest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { LOGS_STORE_SERVICE, type QdLogStore } from '@qodalis/server-abstractions';
import * as logsSeqEntry from '../../plugins/logs-seq/plugin';
import { QdAdminBuilder } from '../../plugins/admin/index';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import { expectedQodalisBlock } from '../../scripts/sync-plugin-config';

const ROOT = resolve(__dirname, '..', '..');
const SEQ = 'http://seq.test:5341';
const V1 = '/api/v1/qd';
const dirs: string[] = [];
const servers: QdServerResult[] = [];
let saved: { log: typeof console.log; warn: typeof console.warn; error: typeof console.error };

beforeEach(() => {
    saved = { log: console.log, warn: console.warn, error: console.error };
    console.log = () => undefined;
    console.warn = () => undefined;
    console.error = () => undefined;
});
afterEach(async () => {
    for (const s of servers.splice(0)) {
        await s.restart.shutdown();
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    Object.assign(console, saved);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dataDir(): string {
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qd-logs-seq-entry-'));
    dirs.push(dir);
    return dir;
}

/** A fetch standing in for Seq: ingests are recorded, `/api/events` answers one event. */
function fakeSeq() {
    const ingested: string[] = [];
    const fetchFn = (async (input: string, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/ingest/clef')) {
            ingested.push(String(init?.body));
            return new Response(null, { status: 201 });
        }
        if (url.includes('/api/events')) {
            return Response.json([{ Timestamp: '2026-11-05T20:07:13.0000000Z', Level: 'Warning', RenderedMessage: 'from seq', Properties: [{ Name: 'Service', Value: 'ratebell-jobs' }] }]);
        }
        return Response.json({ Rows: [['ratebell-jobs']] });
    }) as unknown as typeof fetch;
    return { fetch: fetchFn, ingested };
}

async function start(options: Record<string, unknown> | undefined, admin = false): Promise<QdServerResult> {
    const cli = createQdServer({
        dataDir: dataDir(),
        allowAnonymousAdmin: true,
        configure: (b) => {
            b.addPlugin(logsSeqEntry, options);
        },
    });
    servers.push(cli);
    if (admin) {
        const plugin = new QdAdminBuilder().setCredentials('admin', 'pass').setJwtSecret('secret').build({
            registry: cli.registry,
            eventSocketManager: cli.eventSocketManager,
            builder: cli.builder,
            executor: cli.executor,
            broadcastFn: () => {},
        });
        plugin.statusSampler.stop();
        cli.mountPlugin(plugin);
    }
    await cli.serverPlugins.ready();
    return cli;
}

describe('logs-seq plugin entry', () => {
    it('without a Seq URL it is needs-configuration, intercepts nothing and publishes no store', async () => {
        const before = [console.log, console.warn, console.error];

        const cli = await start(undefined);

        expect(cli.serverPlugins.states().find((s) => s.name === 'logs-seq')).toMatchObject({ status: 'needs-configuration', missing: ['settings.serverUrl'] });
        expect([console.log, console.warn, console.error]).toEqual(before);
        expect(cli.builder.pluginServices.has(LOGS_STORE_SERVICE)).toBe(false);
    });

    it('with a URL it ships the console output, publishes the store and the Logs routes read from it', async () => {
        const seq = fakeSeq();
        const cli = await start({ serverUrl: SEQ, serviceName: 'ratebell-api', flushIntervalMs: 0, fetch: seq.fetch }, true);

        expect(cli.serverPlugins.states().find((s) => s.name === 'logs-seq')).toMatchObject({ status: 'loaded', package: '@qodalis/server-plugin-logs-seq' });
        const store = cli.builder.pluginServices.get<QdLogStore>(LOGS_STORE_SERVICE);
        expect(store).toMatchObject({ name: 'seq', persistent: true });

        console.warn('shipped line');
        await new Promise((r) => setTimeout(r, 20));
        const events = seq.ingested.flatMap((b) => b.split('\n')).map((l) => JSON.parse(l));
        expect(events).toContainEqual(expect.objectContaining({ '@m': 'shipped line', '@l': 'Warning', Service: 'ratebell-api', SourceContext: 'console' }));

        const login = await request(cli.app).post(`${V1}/auth/login`).send({ username: 'admin', password: 'pass' });
        const res = await request(cli.app).get(`${V1}/logs?limit=5`).set('Authorization', `Bearer ${login.body.token}`).expect(200);
        expect(res.body).toMatchObject({
            entries: [{ timestamp: '2026-11-05T20:07:13.000Z', level: 'WARN', message: 'from seq', service: 'ratebell-jobs', exception: null }],
            total: null,
            hasMore: false,
            store: 'seq',
            persistent: true,
            services: ['ratebell-api', 'ratebell-jobs'],
        });
    });

    it('with readHistory off it only writes: no store is published', async () => {
        const seq = fakeSeq();
        const cli = await start({ serverUrl: SEQ, readHistory: false, flushIntervalMs: 0, fetch: seq.fetch });

        expect(cli.builder.pluginServices.has(LOGS_STORE_SERVICE)).toBe(false);
        console.warn('still shipped');
        await new Promise((r) => setTimeout(r, 20));
        expect(seq.ingested.join('\n')).toContain('still shipped');
    });

    it('a graceful shutdown takes the capture off and sends what was queued', async () => {
        const seq = fakeSeq();
        const installed = console.warn;
        const cli = await start({ serverUrl: SEQ, flushIntervalMs: 300_000, fetch: seq.fetch });
        expect(console.warn).not.toBe(installed);

        console.warn('last words');
        expect(seq.ingested).toEqual([]);
        await cli.restart.shutdown();

        expect(console.warn).toBe(installed);
        expect(seq.ingested.join('\n')).toContain('last words');
    });

    it('uses the host package name as the service when none is set', async () => {
        const seq = fakeSeq();
        await start({ serverUrl: SEQ, flushIntervalMs: 0, fetch: seq.fetch });

        console.warn('named');
        await new Promise((r) => setTimeout(r, 20));
        expect(JSON.parse(seq.ingested[0].split('\n')[0]).Service).toEqual(expect.any(String));
        expect(JSON.parse(seq.ingested[0].split('\n')[0]).Service).not.toBe('');
    });

    it('the package.json block follows the entry', () => {
        const pkg = JSON.parse(readFileSync(join(ROOT, 'plugins', 'logs-seq', 'package.json'), 'utf8'));

        expect(pkg.qodalis).toEqual(expectedQodalisBlock(pkg.qodalis, logsSeqEntry));
        expect(pkg.qodalis).toMatchObject({ plugin: 'logs-seq', order: 50, title: 'Logs on Seq', config: { needsConfiguration: true } });
    });
});
