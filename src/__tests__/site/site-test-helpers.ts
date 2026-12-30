import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { createRequire } from 'module';
import { join } from 'path';
import request from 'supertest';
import { QdDatabasesBuilder, sqliteConnection } from '@qodalis/server-plugin-databases';
import { QdSiteBuilder, type QdSitePluginResult } from '../../../plugins/site/index';
import { createQdServer, type QdServerResult } from '../../create-qd-server';

export const ADMIN = '/api/v1/qd/site';
export const PUBLIC = '/api/qd/site/public';
/** The stores the site tests run on: memory and SQLite. */
export const STORES = ['memory', 'sqlite'] as const;
export type StoreKind = (typeof STORES)[number];

export const engineVector = (name: string): any => JSON.parse(readFileSync(join(__dirname, '..', '..', '..', '..', 'site-engine', 'vectors', name), 'utf8'));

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
}

export interface HarnessOptions {
    configure?: (builder: QdSiteBuilder, h: { db?: Database.Database }) => void;
    server?: Parameters<typeof createQdServer>[0];
}

/** A server with the site plugin on the store of `kind`, a controllable clock, a recording audit and notifications. */
export async function startSite(kind: StoreKind, options: HarnessOptions = {}): Promise<Harness> {
    const cli = createQdServer(options.server ?? {});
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
        .setConsoleDir(false);
    let db: Database.Database | undefined;
    if (kind === 'sqlite') {
        db = new Database(':memory:');
        const databases = new QdDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build();
        builder.useDatabase(databases, 'main');
    }
    options.configure?.(builder, { db });
    const plugin = builder.build();
    await plugin.ready;
    cli.mountPlugin(plugin);
    return {
        cli,
        plugin,
        db,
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

/** The client path of publishing: bundle, build with the engine, upload. Returns the response of `POST /versions`. */
export async function publishOnClient(a: ReturnType<typeof api>, siteId: string, pages: string[] = [], unpublish: string[] = [], note?: string) {
    const bundleRes = await a.post(`/sites/${siteId}/bundle`, { publish: pages, unpublish });
    if (bundleRes.status !== 200) throw new Error(`bundle: ${bundleRes.status} ${JSON.stringify(bundleRes.body)}`);
    const { bundle, stamp } = bundleRes.body;
    const built = engine.buildSite(bundle);
    return a.post(`/sites/${siteId}/versions`, { stamp, publish: pages, unpublish, ...(note ? { note } : {}), files: built.files, routes: built.routes });
}
