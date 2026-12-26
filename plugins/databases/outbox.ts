import { randomUUID } from 'crypto';
import { MAX_SCHEDULED_DATA_BYTES, qcliTableName, resolveEventDelay, type CliEventAudience, type CliEventPublishOptions, type CliEventRelay } from '@qodalis/cli-server-abstractions';
import type { CliSqlDialect, CliSqlSession } from './connection';
import { acquireLock, quoteIdent, quoteTable, releaseLock, tableExists } from './dialects';
import { CliMigrationRunner } from './runner';
import { codeSource, type CliMigrationSource } from './sources';

/** The migration source of the outbox table (`qcli-events-outbox`), added to a database the first time its outbox is used. */
export const OUTBOX_MIGRATION_SOURCE = 'qcli-events-outbox';

const TYPES: Record<CliSqlDialect, { key: string; short: string; long: string; time: string }> = {
    postgres: { key: 'varchar(64)', short: 'varchar(200)', long: 'text', time: 'varchar(30)' },
    mysql: { key: 'varchar(64)', short: 'varchar(200)', long: 'longtext', time: 'varchar(30)' },
    mssql: { key: 'nvarchar(64)', short: 'nvarchar(200)', long: 'nvarchar(max)', time: 'varchar(30)' },
    sqlite: { key: 'TEXT', short: 'TEXT', long: 'TEXT', time: 'TEXT' },
};

type TableOptions = Pick<NonNullable<ConstructorParameters<typeof CliMigrationRunner>[1]>, 'tablePrefix' | 'schema' | 'tables'>;

/** `QcliEventOutbox`: the events written in the transaction of a change and not yet relayed. */
export function outboxMigrations(options: TableOptions = {}): CliMigrationSource {
    const table = qcliTableName('EventOutbox', options);
    const schema = options.schema;
    return codeSource(OUTBOX_MIGRATION_SOURCE, [
        {
            id: '1',
            name: 'event outbox',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                if (await tableExists(db, table, schema)) return;
                const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                await db.exec(
                    `CREATE TABLE ${quoteTable(d, table, schema)} (${[col('Id', t.short), col('Type', t.short), col('DataJson', t.long), col('AudienceJson', t.long), col('OptionsJson', t.long), col('CreatedAt', t.time), `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${q('Id')})`].join(', ')})`,
                );
                await db.exec(`CREATE INDEX ${q(`IX_${table}_CreatedAt`)} ON ${quoteTable(d, table, schema)} (${q('CreatedAt')})`);
            },
            down: async (db) => {
                await db.exec(`DROP TABLE IF EXISTS ${quoteTable(db.dialect, table, schema)}`);
            },
        },
    ]);
}

/** What a caller may set on an outbox event besides its audience: the envelope fields and the source the event is published as. */
export interface CliEventOutboxEnqueueOptions extends CliEventPublishOptions {
    /**
     * Deliver the event after this many seconds (at most 7 days). The outbox stores the absolute time (`notBefore`, computed here), so an outage of the
     * relay does not push the event later: a row relayed after its time is published at once; before it, the event waits in the scheduled events store (contract 28.1).
     */
    delaySeconds?: number;
}

export interface CliEventOutboxOptions {
    /** How often rows are relayed (default 1,000 ms). */
    relayMs?: number;
    /** Rows relayed per cycle (default 100). */
    batch?: number;
    onError?: (message: string, error?: unknown) => void;
}

let lastStamp = 0;
/** ISO times that never repeat inside this process, so rows enqueued in one millisecond keep their order. */
const stamp = (): string => {
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    return new Date(lastStamp).toISOString();
};

/**
 * The outbox of one database (contract section 7): `enqueue(session, ...)` writes the event in the caller's transaction, a relay
 * publishes the rows to the events transport in order and deletes them. One relay at a time per database (the migration lock
 * `qcli-outbox:<database>`, held while relaying; SQLite has one writer and needs none). A row stays when the transport refuses.
 */
export class CliEventOutbox {
    private readonly table: string;
    private readonly schema?: string;
    private _ready!: Promise<void>;
    private readyFailed = false;
    private makeReady!: () => Promise<void>;
    private lastRelayError = 0;
    private timer?: ReturnType<typeof setInterval>;
    private relaying?: Promise<number>;
    /** Rows the scheduled store refused as full: id -> when to try again (they are skipped meanwhile, so they do not hold up the rows behind them). */
    private readonly deferred = new Map<string, number>();
    /** Rows removed since the start because the bus refused them for good (the stamped source does not own the type, a limit, too many hops). */
    refused = 0;

    constructor(
        readonly database: string,
        private readonly runner: CliMigrationRunner,
        private readonly relay: () => CliEventRelay | undefined,
        private readonly options: CliEventOutboxOptions = {},
    ) {
        this.table = qcliTableName('EventOutbox', runner.options);
        this.schema = runner.options.schema;
        const source = outboxMigrations(runner.options);
        // The databases page shows the source; its own runner applies it now (the main runner would apply every pending migration)
        try {
            runner.addSource(source);
        } catch {
            // already added
        }
        const own = new CliMigrationRunner(`${database}:outbox`, { connection: runner.connection, tablePrefix: runner.options.tablePrefix, schema: runner.options.schema, tables: runner.options.tables }).addSource(source);
        this.makeReady = () => {
            const attempt = own.up({ trigger: 'startup', wait: true }).then((run) => {
                if ('status' in run && run.status === 'failed') throw new Error(`event outbox schema: ${run.error}`);
            });
            attempt.catch(() => {
                // A failed one-time setup is tried again by the next use, never remembered (contract 23)
                if (this._ready === attempt) this.readyFailed = true;
            });
            return attempt;
        };
        this._ready = this.makeReady();
    }

    /**
     * The handle of one plugin: every event it enqueues is stamped with `source`, whatever the options say, so it cannot enqueue as another
     * plugin. The relay publishes a row with the source stamped here. The host's own handle (this object) may name any source.
     */
    forSource(source: string): { readonly database: string; enqueue: CliEventOutbox['enqueue']; ready(): Promise<void> } {
        return {
            database: this.database,
            enqueue: (session, type, data, audience, options) => this.enqueue(session, type, data, audience, { ...options, source }),
            ready: () => this.ready(),
        };
    }

    ready(): Promise<void> {
        if (this.readyFailed) {
            this.readyFailed = false;
            this._ready = this.makeReady();
        }
        return this._ready;
    }

    /**
     * Writes the event in the caller's transaction (the caller owns it: the row appears with the change and goes with a rollback);
     * answers the event id. The relay publishes it as `options.source` (default `core`) with the given id.
     */
    async enqueue(session: CliSqlSession, type: string, data?: Record<string, unknown>, audience?: CliEventAudience, options?: CliEventOutboxEnqueueOptions): Promise<string> {
        const id = options?.id || randomUUID();
        const { id: _id, delaySeconds, ...rest } = options ?? {};
        if (delaySeconds !== undefined && rest.notBefore !== undefined) throw new Error('give notBefore or delaySeconds, not both');
        // The absolute time and the time it was asked for are fixed now, in the caller's transaction
        const delay = resolveEventDelay({ notBefore: rest.notBefore, delaySeconds }, Date.now());
        if (!delay.ok) throw new Error(delay.message);
        // A delayed event is small (16 KB of UTF-8): one that can never be stored is refused now, in the caller's transaction, not left in the outbox for the relay to find
        if (delay.notBefore && Buffer.byteLength(JSON.stringify(data ?? {})) > MAX_SCHEDULED_DATA_BYTES) throw new Error(`the data of a delayed event is at most ${MAX_SCHEDULED_DATA_BYTES / 1024} KB`);
        if (delay.notBefore) Object.assign(rest, { notBefore: delay.notBefore, requestedAt: new Date().toISOString() });
        else delete rest.notBefore;
        const q = (name: string) => quoteIdent(session.dialect, name);
        await session.query(`INSERT INTO ${quoteTable(session.dialect, this.table, this.schema)} (${['Id', 'Type', 'DataJson', 'AudienceJson', 'OptionsJson', 'CreatedAt'].map(q).join(', ')}) VALUES (?, ?, ?, ?, ?, ?)`, [
            id,
            type,
            JSON.stringify(data ?? {}),
            JSON.stringify(audience ?? {}),
            JSON.stringify(rest),
            stamp(),
        ]);
        return id;
    }

    /** Starts relaying every `relayMs`. */
    start(): void {
        if (this.timer) return;
        // A cycle that fails is logged (once a minute) and tried again at the next tick: the relay never stops silently
        this.timer = setInterval(
            () =>
                void this.relayOnce().catch((err) => {
                    const now = Date.now();
                    if (now - this.lastRelayError >= 60_000) {
                        this.lastRelayError = now;
                        this.options.onError?.(`the event outbox relay of ${this.database} failed, trying again: ${err instanceof Error ? err.message : String(err)}`, err);
                    }
                }),
            this.options.relayMs ?? 1000,
        );
        this.timer.unref?.();
    }

    /** The relay is on. */
    get isRunning(): boolean {
        return this.timer !== undefined;
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    /** One relay cycle: up to `batch` rows, oldest first. Answers how many were relayed (0 when another copy holds the lock). */
    relayOnce(): Promise<number> {
        this.relaying ??= this.cycle().finally(() => {
            this.relaying = undefined;
        });
        return this.relaying;
    }

    private async cycle(): Promise<number> {
        await this.ready();
        const relay = this.relay();
        if (!relay) return 0;
        const connection = this.runner.connection;
        // SQLite: no lock, and no session held while publishing (the transport may use the same connection)
        if (connection.dialect === 'sqlite') return this.relayRows(relay, (fn) => connection.session(fn));
        return connection.session(async (db) => {
            const key = `qcli-outbox:${this.database}`;
            if (!(await acquireLock(db, key, false))) return 0;
            try {
                return await this.relayRows(relay, (fn) => fn(db));
            } finally {
                await releaseLock(db, key).catch(() => undefined);
            }
        });
    }

    private async relayRows(relay: CliEventRelay, use: <T>(fn: (db: CliSqlSession) => Promise<T>) => Promise<T>): Promise<number> {
        const batch = this.options.batch ?? 100;
        const now = Date.now();
        for (const [id, at] of this.deferred) if (at <= now) this.deferred.delete(id);
        // Deferred rows are read too and left out here, so a full store holds up nothing behind them
        const fetch = Math.min(batch + this.deferred.size, 5000);
        const read = await use(async (db) => {
            const q = (name: string) => quoteIdent(db.dialect, name);
            const paging = db.dialect === 'mssql' ? { sql: ' OFFSET 0 ROWS FETCH NEXT ? ROWS ONLY', params: [fetch] } : { sql: ' LIMIT ?', params: [fetch] };
            return db.query<Record<string, unknown>>(
                `SELECT ${['Id', 'Type', 'DataJson', 'AudienceJson', 'OptionsJson'].map(q).join(', ')} FROM ${quoteTable(db.dialect, this.table, this.schema)} ORDER BY ${q('CreatedAt')}, ${q('Id')}${paging.sql}`,
                paging.params,
            );
        });
        const rows = read.filter((r) => !this.deferred.has(String(r.Id))).slice(0, batch);
        if (rows.length === 0) return 0;
        const parse = <T>(text: unknown, fallback: T): T => {
            try {
                return JSON.parse(String(text)) as T;
            } catch {
                return fallback;
            }
        };
        // Started in order, so one transport batch keeps it; a refused row stays, the others are deleted
        const results = await Promise.allSettled(
            rows.map((r) => relay.publish(String(r.Type), parse<Record<string, unknown>>(r.DataJson, {}), parse<CliEventAudience>(r.AudienceJson, {}), { ...parse<CliEventPublishOptions>(r.OptionsJson, {}), id: String(r.Id) })),
        );
        // A row the bus refuses for good (its stamped source does not own the type, or it is over a limit) is removed, or it would block the relay for ever
        const refusedForGood = (r: PromiseSettledResult<void>) => r.status === 'rejected' && (r.reason as { refused?: boolean })?.refused === true;
        const gone = rows.filter((_, i) => refusedForGood(results[i]));
        this.refused += gone.length;
        for (let i = 0; i < rows.length; i++) {
            if (refusedForGood(results[i])) this.options.onError?.(`outbox event ${String(rows[i].Type)} (${String(rows[i].Id)}) was removed: ${((results[i] as PromiseRejectedResult).reason as Error).message}`);
        }
        // A full scheduled store (429) is "later": the row waits 30 seconds while the rows behind it go on
        const full = (r: PromiseSettledResult<void>) => r.status === 'rejected' && (r.reason as { deferred?: boolean })?.deferred === true;
        for (let i = 0; i < rows.length; i++) if (full(results[i])) this.deferred.set(String(rows[i].Id), now + 30_000);
        const done = rows.filter((_, i) => results[i].status === 'fulfilled' || refusedForGood(results[i])).map((r) => String(r.Id));
        const failed = results.filter((r) => r.status === 'rejected' && !refusedForGood(r));
        const refused = failed[0] as PromiseRejectedResult | undefined;
        if (refused) this.options.onError?.(`the events transport refused ${failed.length} outbox event(s): ${(refused.reason as Error)?.message ?? refused.reason}`, refused.reason);
        if (done.length) {
            await use(async (db) => {
                const q = (name: string) => quoteIdent(db.dialect, name);
                for (let i = 0; i < done.length; i += 400) {
                    const part = done.slice(i, i + 400);
                    await db.query(`DELETE FROM ${quoteTable(db.dialect, this.table, this.schema)} WHERE ${q('Id')} IN (${part.map(() => '?').join(', ')})`, part);
                }
            });
        }
        return done.length;
    }
}
