import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { join } from 'path';
import { CliDatabasesBuilder, mysqlConnection, postgresConnection, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { CONTENT_TABLES } from '../../../plugins/content/index';
import { CliContentBuilder, type CliContentPluginResult, type ContentJobScheduler } from '../../../plugins/content/index';
import { createCliServer, type CliServerResult } from '../../create-cli-server';

export const ADMIN = '/api/v1/qcli/content';
export const PUBLIC = '/api/qcli/content/public';
/**
 * The stores the content tests run on: memory and SQLite always; PostgreSQL and MySQL when `CONTENT_TEST_PG` /
 * `CONTENT_TEST_MYSQL` hold a connection string (`postgres://postgres:pw@localhost:55432/content`,
 * `mysql://root:pw@localhost:55306/content`): each test gets tables of its own (a random prefix), dropped afterwards.
 */
export const STORES = ['memory', 'sqlite', ...(process.env.CONTENT_TEST_PG ? (['postgres'] as const) : []), ...(process.env.CONTENT_TEST_MYSQL ? (['mysql'] as const) : [])] as ReadonlyArray<'memory' | 'sqlite' | 'postgres' | 'mysql'>;
export type StoreKind = 'memory' | 'sqlite' | 'postgres' | 'mysql';

export const fixture = (name: string): string => readFileSync(join(__dirname, '..', 'fixtures', 'content', name), 'utf8');

/** A fetcher answering from recorded feeds by URL (never the network); an unknown URL is a 404. */
export function recordedFeeds(feeds: Record<string, string | number>) {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetcher = async (url: string, init: { headers: Record<string, string> }) => {
        calls.push({ url, headers: init.headers });
        const feed = feeds[url];
        if (typeof feed === 'number') return { ok: false, status: feed, text: async () => '' };
        if (feed === undefined) return { ok: false, status: 404, text: async () => '' };
        return { ok: true, status: 200, text: async () => feed };
    };
    return { fetcher, calls };
}

export interface Harness {
    cli: CliServerResult;
    plugin: CliContentPluginResult;
    db?: Database.Database;
    clock: { now: Date };
    audit: Array<Record<string, any>>;
    notes: { notify: any[]; resolve: string[] };
    dispose(): Promise<void>;
}

export interface HarnessOptions {
    configure?: (builder: CliContentBuilder, h: { db?: Database.Database }) => void;
    jobs?: ContentJobScheduler;
    server?: Parameters<typeof createCliServer>[0];
    noNotifications?: boolean;
}

/** A server with the content plugin on the store of `kind`, a controllable clock, a recording audit and notifications. */
export async function startContent(kind: StoreKind, options: HarnessOptions = {}): Promise<Harness> {
    const cli = createCliServer(options.server ?? {});
    const clock = { now: new Date() };
    const audit: Array<Record<string, any>> = [];
    const notes = { notify: [] as any[], resolve: [] as string[] };
    const builder = new CliContentBuilder()
        .setClock(() => clock.now)
        .setAudit(async (entry) => {
            audit.push(entry);
        })
        .setConsoleDir(false);
    if (!options.noNotifications) {
        builder.setNotifications({
            notify: (input: any) => {
                notes.notify.push(input);
                return input;
            },
            resolve: (key: string) => {
                notes.resolve.push(key);
                return true;
            },
            resolveMissing: () => 0,
            get: () => undefined,
        } as any);
    }
    let db: Database.Database | undefined;
    let closeRemote: (() => Promise<void>) | undefined;
    if (kind === 'postgres' || kind === 'mysql') {
        const tablePrefix = `T${Math.random().toString(36).slice(2, 10)}`;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const driver = kind === 'postgres' ? require('pg') : require('mysql2/promise');
        const pool = kind === 'postgres' ? new driver.Pool({ connectionString: process.env.CONTENT_TEST_PG, max: 4 }) : driver.createPool({ uri: process.env.CONTENT_TEST_MYSQL, connectionLimit: 4 });
        builder.useConnection(kind === 'postgres' ? postgresConnection(pool) : mysqlConnection(pool), { tablePrefix });
        closeRemote = async () => {
            const quote = (n: string) => (kind === 'postgres' ? `"${n}"` : `\`${n}\``);
            for (const base of [...CONTENT_TABLES].reverse().concat(['Migrations', 'MigrationRuns'] as any)) {
                await pool.query(`DROP TABLE IF EXISTS ${quote(`${tablePrefix}${base}`)}`);
            }
            await (kind === 'postgres' ? pool.end() : pool.end());
        };
    }
    if (kind === 'sqlite') {
        db = new Database(':memory:');
        const databases = new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build();
        builder.useDatabase(databases, 'main');
    }
    if (options.jobs) builder.useJobs(options.jobs);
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
        async dispose() {
            plugin.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            db?.close();
            await closeRemote?.();
        },
    };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
