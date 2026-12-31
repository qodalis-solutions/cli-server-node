import Database from 'better-sqlite3';
import { ENGINE_DIR } from './engine-dir';
import { readFileSync } from 'fs';
import { createRequire } from 'module';
import { join } from 'path';
import request from 'supertest';
import { QdDatabasesBuilder, sqliteConnection } from '@qodalis/server-plugin-databases';
import { QdSiteBuilder, type QdSitePluginResult } from '../../../plugins/site/index';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { createQdServer, type QdServerResult } from '../../create-qd-server';

export const ADMIN = '/api/v1/qd/site';
export const PUBLIC = '/api/qd/site/public';
/**
 * The stores the site tests run on: memory and SQLite, and a real PostgreSQL, MySQL or SQL Server for each of QD_TEST_POSTGRES, QD_TEST_MYSQL, QD_TEST_MSSQL that is set
 * (see "Testing against real databases" in the plugin's README). Without them the suites are the same as before.
 */
export type StoreKind = 'memory' | 'sqlite' | 'postgres' | 'mysql' | 'mssql';
export const REAL_DATABASES = (['postgres', 'mysql', 'mssql'] as const).filter((k) => !!process.env[{ postgres: 'QD_TEST_POSTGRES', mysql: 'QD_TEST_MYSQL', mssql: 'QD_TEST_MSSQL' }[k]]);
export const STORES: readonly StoreKind[] = ['memory', 'sqlite', ...REAL_DATABASES];

const require_ = createRequire(__filename);
let tables = 0;

/** A connection to the real database of `kind`, its tables prefixed uniquely; `drop()` removes the tables of the prefix and closes the pool. */
export async function realConnection(kind: 'postgres' | 'mysql' | 'mssql') {
    const prefix = `T${process.pid % 1000}${Date.now() % 100000}x${tables++}`;
    const { postgresConnection, mysqlConnection, mssqlConnection } = require_('@qodalis/server-plugin-databases');
    if (kind === 'postgres') {
        const { Pool } = require_('pg');
        const pool = new Pool({ connectionString: process.env.QD_TEST_POSTGRES, max: 6 });
        return { connection: postgresConnection(pool), prefix, pool, drop: async () => { for (const r of (await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name LIKE '${prefix}%'`)).rows) await pool.query(`DROP TABLE IF EXISTS "${r.table_name}" CASCADE`); await pool.end(); } };
    }
    if (kind === 'mysql') {
        const mysql = require_('mysql2/promise');
        const pool = mysql.createPool({ uri: process.env.QD_TEST_MYSQL, multipleStatements: true, connectionLimit: 6 });
        return { connection: mysqlConnection(pool), prefix, pool, drop: async () => { const [rows] = await pool.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE '${prefix}%'`); for (const r of rows as any[]) await pool.query(`DROP TABLE IF EXISTS \`${r.t ?? r.TABLE_NAME}\``); await pool.end(); } };
    }
    const mssql = require_('mssql');
    const pool = await new mssql.ConnectionPool(process.env.QD_TEST_MSSQL!).connect();
    return { connection: mssqlConnection(pool), prefix, pool, drop: async () => { const rows = (await pool.request().query(`SELECT TABLE_NAME AS t FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME LIKE '${prefix}%'`)).recordset; for (const r of rows) await pool.request().query(`DROP TABLE [${r.t}]`); await pool.close(); } };
}

export const engineVector = (name: string): any => JSON.parse(readFileSync(join(ENGINE_DIR, 'vectors', name), 'utf8'));

/** A 1x1 transparent PNG. */
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

export interface Harness {
    cli: QdServerResult;
    plugin: QdSitePluginResult;
    db?: Database.Database;
    clock: { now: Date };
    audit: Array<Record<string, any>>;
    notes: { notify: any[] };
    events: Array<{ type: string; data: any }>;
    http: () => request.Agent;
    dispose(): Promise<void>;
    /** The real database's pool and table prefix (PostgreSQL, MySQL, SQL Server runs). */
    real?: Awaited<ReturnType<typeof realConnection>>;
}

export interface HarnessOptions {
    configure?: (builder: QdSiteBuilder, h: { db?: Database.Database }) => void;
    server?: Parameters<typeof createQdServer>[0];
}

/** A server with the site plugin on the store of `kind`, a controllable clock, a recording audit and notifications. */
export async function startSite(kind: StoreKind, options: HarnessOptions = {}): Promise<Harness> {
    // The media of a site are files of Files: every test server has a file storage (in memory, writable) unless the test brings its own
    const cli = createQdServer({ configure: (b) => b.setFileStorageProvider(new InMemoryFileStorageProvider()), ...(options.server ?? {}) });
    const clock = { now: new Date() };
    const audit: Array<Record<string, any>> = [];
    const notes = { notify: [] as any[] };
    const events: Array<{ type: string; data: any }> = [];
    const builder = new QdSiteBuilder()
        .setClock(() => clock.now)
        .setAudit(async (entry) => {
            audit.push(entry);
        })
        .setNotifications({ notify: (input: any) => (notes.notify.push(input), input), resolve: () => true, resolveMissing: () => 0, get: () => undefined } as any)
        .background(false)
        .textRebuildSeconds(0)
        .setConsoleDir(false)
        // The ten bundled themes are installed only by the tests that are about them
        .setBundledThemesDir(false);
    let db: Database.Database | undefined;
    if (kind === 'sqlite') {
        db = new Database(':memory:');
        const databases = new QdDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build();
        builder.useDatabase(databases, 'main');
    }
    let real: Awaited<ReturnType<typeof realConnection>> | undefined;
    if (kind === 'postgres' || kind === 'mysql' || kind === 'mssql') {
        real = await realConnection(kind);
        builder.useConnection(real.connection, { tablePrefix: real.prefix });
    }
    options.configure?.(builder, { db });
    const plugin = builder.build();
    await plugin.ready;
    cli.mountPlugin(plugin);
    return {
        cli,
        plugin,
        db,
        real,
        clock,
        audit,
        notes,
        events,
        http: () => request.agent(cli.app),
        async dispose() {
            plugin.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            db?.close();
            const toDrop = real;
            real = undefined;
            await toDrop?.drop();
        },
    };
}

/** Sign-in-less server: the caller is the system caller. Helpers for the usual calls. */
export function api(h: Harness) {
    const agent = request(h.cli.app);
    return {
        agent,
        get: (path: string) => agent.get(`${ADMIN}${path}`),
        post: (path: string, body?: unknown) => agent.post(`${ADMIN}${path}`).send(body as object),
        put: (path: string, body?: unknown) => agent.put(`${ADMIN}${path}`).send(body as object),
        del: (path: string) => agent.delete(`${ADMIN}${path}`),
        async site(body: Record<string, unknown> = {}): Promise<any> {
            const res = await agent.post(`${ADMIN}/sites`).send({ name: 'Demo', pathPrefix: '/demo', ...body });
            if (res.status !== 201) throw new Error(`create site: ${res.status} ${JSON.stringify(res.body)}`);
            return res.body;
        },
        async page(siteId: string, body: Record<string, unknown> = {}): Promise<any> {
            const res = await agent.post(`${ADMIN}/sites/${siteId}/pages`).send({ title: 'Page', ...body });
            if (res.status !== 201) throw new Error(`create page: ${res.status} ${JSON.stringify(res.body)}`);
            return res.body;
        },
    };
}

/** A page document with rich text blocks (`id` -> body). */
export const doc = (...blocks: Array<[id: string, body: string]>) => ({
    version: 1,
    blocks: blocks.map(([id, body]) => ({ id, type: 'richText', settings: { body } })),
});
export const imageBlock = (id: string, mediaId: string) => ({ id, type: 'image', settings: { image: mediaId } });
export const formBlock = (id: string, formId: string) => ({ id, type: 'form', settings: { form: formId } });

/** A publishing shortcut: publishes the named pages (server render). */
export async function publish(a: ReturnType<typeof api>, siteId: string, pages: string[] = [], unpublish: string[] = []) {
    const res = await a.post(`/sites/${siteId}/publish`, { publish: pages, unpublish });
    if (res.status !== 201) throw new Error(`publish: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
}

/** A multipart upload of `bytes` (field `file`) with an alt text. */
export function upload(a: ReturnType<typeof api>, siteId: string, bytes: Buffer, fileName = 'pic.png', fields: Record<string, string> = { alt: 'A picture' }) {
    const req = a.agent.post(`${ADMIN}/sites/${siteId}/media`);
    for (const [k, val] of Object.entries(fields)) req.field(k, val);
    return req.attach('file', bytes, { filename: fileName, contentType: 'application/octet-stream' });
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const engine: typeof import('@qodalis/site-engine') = createRequire(join(__dirname, '..', '..', '..', 'plugins', 'site', 'package.json'))('@qodalis/site-engine');

/** What a client does with the bundle answer: the base64 files of its theme become bytes again. */
export function reviveBundle(bundle: any): any {
    const revive = (f: any) => (f.encoding === 'base64' ? { path: f.path, content: new Uint8Array(Buffer.from(f.content, 'base64')) } : f);
    return {
        ...bundle,
        ...(bundle.theme ? { theme: { ...bundle.theme, files: bundle.theme.files.map(revive) } } : {}),
        ...(bundle.packs ? { packs: bundle.packs.map((p: any) => ({ ...p, files: p.files.map(revive) })) } : {}),
    };
}

/** The client path of publishing: bundle, build with the engine, upload. Returns the response of `POST /versions`. */
export async function publishOnClient(a: ReturnType<typeof api>, siteId: string, pages: string[] = [], unpublish: string[] = [], note?: string) {
    const bundleRes = await a.post(`/sites/${siteId}/bundle`, { publish: pages, unpublish });
    if (bundleRes.status !== 200) throw new Error(`bundle: ${bundleRes.status} ${JSON.stringify(bundleRes.body)}`);
    const { bundle, stamp } = bundleRes.body;
    const built = engine.buildSite(reviveBundle(bundle));
    return a.post(`/sites/${siteId}/versions`, { stamp, publish: pages, unpublish, ...(note ? { note } : {}), files: built.files, routes: built.routes });
}
