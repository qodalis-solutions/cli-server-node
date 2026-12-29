import Database from 'better-sqlite3';
import { QdDatabasesBuilder, mysqlConnection, postgresConnection, sqliteConnection } from '@qodalis/server-plugin-databases';
import {
    QdMessagingBuilder,
    MESSAGING_TABLES,
    ProviderError,
    type QdMessagingPluginResult,
    type IQdMessageProvider,
    type OutboundMessage,
    type ProviderSendResult,
    type ProviderWebhookEvent,
    type ProviderWebhookRequest,
} from '../../../plugins/messaging/index';
import { createQdServer, type QdServerResult } from '../../create-qd-server';

export const ADMIN = '/api/v1/qd/messaging';
export const PUBLIC = '/api/qd/messaging';

/** Memory and SQLite always; PostgreSQL and MySQL when `MESSAGING_TEST_PG` / `MESSAGING_TEST_MYSQL` hold a connection string. */
export const STORES = ['memory', 'sqlite', ...(process.env.MESSAGING_TEST_PG ? (['postgres'] as const) : []), ...(process.env.MESSAGING_TEST_MYSQL ? (['mysql'] as const) : [])] as ReadonlyArray<'memory' | 'sqlite' | 'postgres' | 'mysql'>;
export type StoreKind = 'memory' | 'sqlite' | 'postgres' | 'mysql';

export type Outcome = ProviderSendResult | ProviderError | Error;

/** A provider that answers from a script (one outcome per attempt; the last repeats) and records what it was given. */
export class FakeProvider implements IQdMessageProvider {
    readonly type = 'fake';
    /** Set to true for a provider that sends attachments. */
    attachments?: boolean;
    readonly sent: OutboundMessage[] = [];
    webhookEvents: ProviderWebhookEvent[] = [];
    webhookRequests: ProviderWebhookRequest[] = [];
    constructor(
        readonly id: string,
        readonly channels: IQdMessageProvider['channels'] = ['email'],
        public script: Outcome[] = [{ providerMessageId: 'ok', status: 'sent' }],
    ) {}
    async send(m: OutboundMessage): Promise<ProviderSendResult> {
        this.sent.push(m);
        const outcome = this.script[Math.min(this.sent.length - 1, this.script.length - 1)];
        if (outcome instanceof Error) throw outcome;
        return { ...outcome, providerMessageId: `${outcome.providerMessageId}-${this.sent.length}` };
    }
    parseWebhook(request: ProviderWebhookRequest): ProviderWebhookEvent[] {
        this.webhookRequests.push(request);
        return this.webhookEvents;
    }
}

export interface Harness {
    cli: QdServerResult;
    plugin: QdMessagingPluginResult;
    db?: Database.Database;
    clock: { now: Date };
    audit: Array<Record<string, any>>;
    events: Array<{ type: string; data: any; audience: any }>;
    advance(seconds: number): void;
    dispose(): Promise<void>;
}

export interface HarnessOptions {
    configure?: (builder: QdMessagingBuilder, h: { db?: Database.Database; clock: { now: Date } }) => void;
    server?: Parameters<typeof createQdServer>[0];
}

/** A server with the messaging plugin on the store of `kind`, a controllable clock (the worker's timer is off: tests call `service.tick()`). */
export async function startMessaging(kind: StoreKind, options: HarnessOptions = {}): Promise<Harness> {
    const cli = createQdServer(options.server ?? {});
    const clock = { now: new Date('2026-12-14T10:00:00.000Z') };
    const audit: Array<Record<string, any>> = [];
    const events: Harness['events'] = [];
    const builder = new QdMessagingBuilder()
        .tickMs(0)
        // One at a time unless a test says otherwise: scripted providers answer by call order
        .concurrency(1)
        .setClock(() => clock.now)
        .setAudit(async (entry) => {
            audit.push(entry);
        })
        .secret('test-secret')
        .publicUrl('https://api.example.com')
        .setConsoleDir(false);
    let db: Database.Database | undefined;
    let closeRemote: (() => Promise<void>) | undefined;
    if (kind === 'postgres' || kind === 'mysql') {
        const tablePrefix = `M${Math.random().toString(36).slice(2, 10)}`;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const driver = kind === 'postgres' ? require('pg') : require('mysql2/promise');
        const pool = kind === 'postgres' ? new driver.Pool({ connectionString: process.env.MESSAGING_TEST_PG, max: 4 }) : driver.createPool({ uri: process.env.MESSAGING_TEST_MYSQL, connectionLimit: 4 });
        builder.useConnection(kind === 'postgres' ? postgresConnection(pool) : mysqlConnection(pool), { tablePrefix });
        closeRemote = async () => {
            const quote = (n: string) => (kind === 'postgres' ? `"${n}"` : `\`${n}\``);
            for (const base of [...MESSAGING_TABLES].reverse().concat(['Migrations', 'MigrationRuns'] as any)) await pool.query(`DROP TABLE IF EXISTS ${quote(`${tablePrefix}${base}`)}`);
            await pool.end();
        };
    }
    if (kind === 'sqlite') {
        db = new Database(':memory:');
        const databases = new QdDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build();
        builder.useDatabase(databases, 'main');
    }
    options.configure?.(builder, { db, clock });
    const plugin = builder.build();
    await plugin.ready;
    cli.mountPlugin(plugin);
    cli.eventBus.subscribe('*', (e) => {
        events.push({ type: e.type, data: e.data, audience: e.audience });
    });
    return {
        cli,
        plugin,
        db,
        clock,
        audit,
        events,
        advance(seconds) {
            clock.now = new Date(clock.now.getTime() + seconds * 1000);
        },
        async dispose() {
            await plugin.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            db?.close();
            await closeRemote?.();
        },
    };
}
