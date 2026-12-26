import { randomUUID } from 'crypto';
import {
    DEFAULT_EVENT_ATTEMPTS,
    DEFAULT_EVENT_PARALLEL,
    EVENT_HANDLER_TIMEOUT_MS,
    cliEventPatternMatches,
    EventTokenBucket,
    eventRetryDelay,
    qcliTableName,
    type CliEvent,
    type CliEventDeadLetter,
    type CliEventGroup,
    type CliEventGroupDeclaration,
    type CliEventGroupStats,
    type CliEventTransportHost,
    type CliEventTransportStats,
    type CliTableNameOptions,
    type ICliEventTransport,
} from '@qodalis/cli-server-abstractions';
import {
    CliMigrationRunner,
    DatabaseScheduledEventStore,
    createScheduledEventsTable,
    codeSource,
    columnExists,
    quoteIdent,
    quoteTable,
    tableExists,
    type CliMigrationSource,
    type CliSqlConnection,
    type CliSqlDialect,
    type CliSqlSession,
} from '@qodalis/cli-server-plugin-databases';
import { isDeadlock, isUniqueViolation } from './db-errors';

/** The migration source of the events tables (`qcli-events`). */
export const EVENTS_MIGRATION_SOURCE = 'qcli-events';

/** Base names of the tables; the full name is the prefix (default `Qcli`) + `Events`, `EventGroups`, `EventDeliveries`. */
export const EVENTS_TABLES = ['Events', 'EventGroups', 'EventDeliveries'] as const;
type TableBase = (typeof EVENTS_TABLES)[number];

export interface EventsTableOptions extends Pick<CliTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {}

const TYPES: Record<CliSqlDialect, { key: string; short: string; long: string; time: string; int: string }> = {
    postgres: { key: 'varchar(64)', short: 'varchar(200)', long: 'text', time: 'varchar(30)', int: 'integer' },
    mysql: { key: 'varchar(64)', short: 'varchar(200)', long: 'longtext', time: 'varchar(30)', int: 'int' },
    mssql: { key: 'nvarchar(64)', short: 'nvarchar(200)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int' },
    sqlite: { key: 'TEXT', short: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER' },
};

const TX: Record<CliSqlDialect, { begin: string; commit: string; rollback: string }> = {
    postgres: { begin: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mysql: { begin: 'START TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mssql: { begin: 'BEGIN TRANSACTION', commit: 'COMMIT TRANSACTION', rollback: 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION' },
    sqlite: { begin: 'BEGIN IMMEDIATE', commit: 'COMMIT', rollback: 'ROLLBACK' },
};

function tableNames(options: EventsTableOptions): Record<TableBase, string> {
    return Object.fromEntries(EVENTS_TABLES.map((base) => [base, qcliTableName(base, options)])) as Record<TableBase, string>;
}

/** The events tables as migrations (source `qcli-events`, migration `1`). */
export function eventsMigrations(options: EventsTableOptions = {}): CliMigrationSource {
    const names = tableNames(options);
    const schema = options.schema;
    return codeSource(EVENTS_MIGRATION_SOURCE, [
        {
            id: '1',
            name: 'events tables',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const qt = (base: TableBase) => quoteTable(d, names[base], schema);
                const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                const create = async (base: TableBase, columns: string[], primaryKey: string[], indexes: string[] = []) => {
                    const table = names[base];
                    if (await tableExists(db, table, schema)) return;
                    await db.exec(`CREATE TABLE ${qt(base)} (${[...columns, `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${primaryKey.map(q).join(', ')})`].join(', ')})`);
                    for (const statement of indexes) await db.exec(statement);
                };
                await create(
                    'Events',
                    [col('Id', t.short), col('Type', t.short), col('Source', t.short), col('Timestamp', t.time), col('DataJson', t.long), col('AudienceJson', t.long), col('CorrelationId', t.short, true), col('CausationId', t.short, true), col('Hops', t.int), col('CreatedAt', t.time)],
                    ['Id'],
                    [`CREATE INDEX ${q(`IX_${names.Events}_CreatedAt`)} ON ${qt('Events')} (${q('CreatedAt')})`],
                );
                await create(
                    'EventGroups',
                    [col('Name', t.short), col('Pattern', t.short), col('Source', t.short), col('Kind', t.key), col('MaxAttempts', t.int), col('SeenAt', t.time), col('DeliveredAt', t.time, true)],
                    ['Name'],
                );
                await create(
                    'EventDeliveries',
                    [
                        col('Id', t.key), col('EventId', t.short), col('GroupName', t.short), col('Status', t.key), col('Attempts', t.int), col('AvailableAt', t.time), col('ClaimToken', t.key, true), col('LeaseUntil', t.time, true),
                        col('Error', t.long, true), col('FailedAt', t.time, true),
                    ],
                    ['Id'],
                    [
                        `CREATE UNIQUE INDEX ${q(`UX_${names.EventDeliveries}_Event_Group`)} ON ${qt('EventDeliveries')} (${q('EventId')}, ${q('GroupName')})`,
                        `CREATE INDEX ${q(`IX_${names.EventDeliveries}_Group_Status_Available`)} ON ${qt('EventDeliveries')} (${q('GroupName')}, ${q('Status')}, ${q('AvailableAt')})`,
                    ],
                );
            },
            down: async (db) => {
                for (const base of ['EventDeliveries', 'EventGroups', 'Events'] as const) await db.exec(`DROP TABLE IF EXISTS ${quoteTable(db.dialect, names[base], schema)}`);
            },
        },
        {
            id: '2',
            name: 'group state (pause)',
            up: async (db) => {
                const d = db.dialect;
                // The pause of a group (contract 28.2): read by every copy with its poll
                if (!(await columnExists(db, names.EventGroups, 'State', schema))) {
                    const add = d === 'mssql' ? 'ADD' : 'ADD COLUMN';
                    await db.exec(`ALTER TABLE ${quoteTable(d, names.EventGroups, schema)} ${add} ${quoteIdent(d, 'State')} ${TYPES[d].key} NOT NULL DEFAULT 'running'`);
                }
            },
            down: async () => undefined,
        },
        {
            id: '3',
            name: 'scheduled events and the time an event was asked for',
            up: async (db) => {
                const d = db.dialect;
                // When a delayed event was asked for, kept on the released event (contract 28.1)
                if (!(await columnExists(db, names.Events, 'RequestedAt', schema))) {
                    const add = d === 'mssql' ? 'ADD' : 'ADD COLUMN';
                    await db.exec(`ALTER TABLE ${quoteTable(d, names.Events, schema)} ${add} ${quoteIdent(d, 'RequestedAt')} ${TYPES[d].time} NULL`);
                }
                await createScheduledEventsTable(db, options);
            },
            down: async () => undefined,
        },
        {
            id: '4',
            name: 'group declaration',
            up: async (db) => {
                const d = db.dialect;
                // What the group's subscriber declared (system, purge, pauseEffect, title), kept with the group so every copy lists it the same way (contract 30)
                if (!(await columnExists(db, names.EventGroups, 'DeclarationJson', schema))) {
                    const add = d === 'mssql' ? 'ADD' : 'ADD COLUMN';
                    await db.exec(`ALTER TABLE ${quoteTable(d, names.EventGroups, schema)} ${add} ${quoteIdent(d, 'DeclarationJson')} ${TYPES[d].long} NULL`);
                }
            },
            down: async () => undefined,
        },
    ]);
}

export interface DatabaseEventTransportOptions extends EventsTableOptions {
    connection: CliSqlConnection;
    /** The migration history tables when they are not named like the events tables: the databases plugin's. */
    history?: EventsTableOptions;
    /** How often a copy looks for events to deliver (default 1,000 ms); a publish in the same process wakes it at once. */
    pollMs?: number;
    /** Events older than this with no delivery left are deleted hourly (default 72). */
    retentionHours?: number;
    /**
     * What arrives within this window is one transaction, at most `batchMax` events (default 100). Default 0: written after one turn of the
     * event loop, publishes that arrive while a commit runs go in the next one (the contract says 20 ms; a window makes every awaited
     * publish wait for it, which halved the flows throughput in the smoke measurement).
     */
    batchWindowMs?: number;
    batchMax?: number;
    /** The group list read from the table is kept this long (default 5,000 ms). */
    groupCacheMs?: number;
    /** A claim is leased this long; a copy that dies leaves its deliveries to the others after it (default 120,000 ms). */
    leaseMs?: number;
    /** A handler that runs longer is a failed delivery (default 60,000 ms). */
    handlerTimeoutMs?: number;
    /** How often a copy shows it is alive and removes dead copies' instance groups (default 20,000 ms). */
    refreshMs?: number;
    /** An instance group not seen for this long belongs to a dead copy (default 120,000 ms). */
    instanceTtlMs?: number;
    /** A group nobody subscribed for this long is removed with its dead letters (default 7 days). */
    groupTtlMs?: number;
    /** How long `stop` waits for running handlers (default 10,000 ms). */
    stopWaitMs?: number;
    clock?: () => Date;
    /** Delay before the next delivery after `attempt` failed ones (default 5 s, 30 s, 3 min, 18 min, 18 min ...). */
    retryDelay?: (attempt: number) => number;
}

type Row = Record<string, unknown>;
type Table = (base: TableBase) => string;
type Quote = (name: string) => string;

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number => Number(v) || 0;
const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');
const MAX_ERROR_CHARS = 2000;
const CLAIM_MAX = 200;
const IN_CHUNK = 400;
const RETENTION_BATCH = 1000;
const HOUR_MS = 3_600_000;
const DELIVERED_AT_EVERY_MS = 5_000;
const DONE_WINDOW_MS = 10;
const DONE_BATCH = 200;
const WAKE_FREE_SLOTS = 5;
const INSTANCE_PREFIX = 'instance.';

interface GroupRow {
    name: string;
    pattern: string;
    source: string;
    kind: 'group' | 'instance';
    maxAttempts: number;
    seenAt: string;
    declaration?: CliEventGroupDeclaration;
}

interface LocalGroup {
    name: string;
    group?: CliEventGroup;
    instance: boolean;
    running: number;
    lastDeliveredAt?: string;
    deliveredWrittenAt: number;
    /** `ratePerSecond`: a claim takes only as many deliveries as there are whole tokens (contract 28.2). */
    bucket?: EventTokenBucket;
    /** The group's `State` column as this copy last read it (its own pause or resume sets it at once). */
    paused: boolean;
    /** False until the `State` column was read once: a group is never delivered to before that, so a paused group stays paused after a restart (contract 30). */
    stateKnown?: boolean;
}

interface Claimed {
    deliveryId: string;
    token: string;
    attempts: number;
    event: CliEvent;
}

interface Queued {
    events: CliEvent[];
    resolve: () => void;
    reject: (err: unknown) => void;
}

const chunks = <T>(list: T[], size: number): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
};

/**
 * Events over a database (contract section 5): the events, the groups and one delivery per event and group live in `QcliEvents`,
 * `QcliEventGroups` and `QcliEventDeliveries` (migration source `qcli-events`). Copies broadcast to each other through one instance
 * group each; a group's handler runs in one copy per event, retried at the contract's delays and dead-lettered after `maxAttempts`.
 */
export class DatabaseEventTransport implements ICliEventTransport {
    readonly name = 'database';
    readonly durable = true;
    describe(): string {
        return `database (${{ postgres: 'PostgreSQL', mysql: 'MySQL', mssql: 'SQL Server', sqlite: 'SQLite' }[this.connection.dialect] ?? this.connection.dialect})`;
    }
    readonly migrationSource: CliMigrationSource;
    readonly connection: CliSqlConnection;
    private readonly names: Record<TableBase, string>;
    private readonly schema?: string;
    private readonly _ready: Promise<void>;

    /** The delayed events of this database (contract 28.1): the bus keeps them here and releases them when due. */
    readonly scheduledEvents: DatabaseScheduledEventStore;
    private host?: CliEventTransportHost;
    private started = false;
    private stopped = false;
    private registered = false;
    private instanceName = '';
    private readonly local = new Map<string, LocalGroup>();
    /** Groups this copy registered without consuming (the row is kept, no poll takes them). */
    private readonly registerOnly = new Map<string, CliEventGroup>();
    private readonly running = new Set<Promise<void>>();
    private readonly warned = new Set<string>();
    private pollTimer?: ReturnType<typeof setTimeout>;
    private refreshTimer?: ReturnType<typeof setInterval>;
    private nextRetentionAt = 0;
    private ticking?: Promise<void>;
    private readonly wakeNames = new Set<string>();
    private cache?: { at: number; rows: GroupRow[] };
    private groupRowHits = 0;
    private groupRowMisses = 0;
    private readonly queue: Queued[] = [];
    private queued = 0;
    private flushTimer?: ReturnType<typeof setTimeout>;
    private flushDelay = 0;
    private flushing: Promise<void> = Promise.resolve();
    private failing = false;
    private readonly done: Array<{ id: string; group: LocalGroup; resolve: () => void; reject: (err: unknown) => void }> = [];
    private doneTimer?: ReturnType<typeof setTimeout>;

    constructor(private readonly options: DatabaseEventTransportOptions) {
        this.connection = options.connection;
        this.schema = options.schema;
        this.names = tableNames(options);
        this.migrationSource = eventsMigrations(options);
        const history = options.history ?? options;
        const runner = new CliMigrationRunner('events', { connection: options.connection, tablePrefix: history.tablePrefix, schema: history.schema, tables: history.tables }).addSource(this.migrationSource);
        this._ready = runner.up({ trigger: 'startup', wait: true }).then((run) => {
            if ('status' in run && run.status === 'failed') throw new Error(`events schema: ${run.error}`);
        });
        this._ready.catch(() => undefined);
        this.scheduledEvents = new DatabaseScheduledEventStore(options.connection, options, this._ready, this.options.clock ? () => this.now() : undefined);
    }

    ready(): Promise<void> {
        return this._ready;
    }

    // ------------------------------------------------------------------ plumbing

    private now(): Date {
        return this.options.clock?.() ?? new Date();
    }
    private iso(offsetMs = 0): string {
        return new Date(this.now().getTime() + offsetMs).toISOString();
    }
    private get pollMs(): number {
        return this.options.pollMs ?? 1000;
    }

    private async session<T>(fn: (db: CliSqlSession, t: Table, q: Quote) => Promise<T>): Promise<T> {
        await this._ready;
        return this.connection.session((db) => fn(db, (base) => quoteTable(db.dialect, this.names[base], this.schema), (name) => quoteIdent(db.dialect, name)));
    }

    private async tx<T>(fn: (db: CliSqlSession, t: Table, q: Quote) => Promise<T>): Promise<T> {
        return this.session(async (db, t, q) => {
            const tx = TX[db.dialect];
            await db.exec(tx.begin);
            try {
                const result = await fn(db, t, q);
                await db.exec(tx.commit);
                return result;
            } catch (err) {
                await db.exec(tx.rollback).catch(() => undefined);
                throw err;
            }
        });
    }

    private static paging(dialect: CliSqlDialect, size: number, skip = 0): { sql: string; params: number[] } {
        if (dialect === 'mssql') return { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', params: [skip, size] };
        return { sql: ' LIMIT ? OFFSET ?', params: [size, skip] };
    }

    private healthy(ok: boolean, message?: string): void {
        if (ok && this.failing) {
            this.failing = false;
            this.host?.health.ok();
        } else if (!ok && !this.failing) {
            this.failing = true;
            this.host?.health.failing(message ?? 'the events database failed');
        }
    }

    private warnOnce(key: string, message: string): void {
        if (this.warned.has(key)) return;
        this.warned.add(key);
        this.host?.log.warn(message);
    }

    // ------------------------------------------------------------------ start and stop

    async start(host: CliEventTransportHost): Promise<void> {
        this.host = host;
        this.stopped = false;
        this.started = true;
        this.instanceName = `${INSTANCE_PREFIX}${host.instanceId}`;
        this.local.set(this.instanceName, { name: this.instanceName, instance: true, running: 0, deliveredWrittenAt: 0, paused: false, stateKnown: true });
        try {
            await this.register();
            host.health.ok();
        } catch (err) {
            // The database may be down for a moment: the refresh loop registers again; publishes reject meanwhile
            this.healthy(false, `events database: ${(err as Error)?.message ?? err}`);
            host.log.warn('the events database is not ready; trying again', err);
        }
        this.refreshTimer = setInterval(() => void this.maintain().catch(() => undefined), this.options.refreshMs ?? 20_000);
        this.refreshTimer.unref?.();
        this.schedulePoll(this.pollMs);
    }

    async stop(): Promise<void> {
        this.stopped = true;
        this.started = false;
        if (this.pollTimer) clearTimeout(this.pollTimer);
        if (this.refreshTimer) clearInterval(this.refreshTimer);
        if (this.flushTimer) clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
        // What waits for its batch is never written now: its publishers fail instead of waiting for ever
        this.queued = 0;
        for (const q of this.queue.splice(0)) q.reject(new Error('the events database transport is stopped'));
        const wait = this.options.stopWaitMs ?? 10_000;
        await Promise.race([Promise.allSettled([...this.running]), new Promise((resolve) => setTimeout(resolve, wait).unref?.())]);
        // This copy leaves: the others write no more deliveries for it
        if (this.registered) {
            await this.session(async (db, t, q) => {
                await db.query(`DELETE FROM ${t('EventDeliveries')} WHERE ${q('GroupName')} = ?`, [this.instanceName]);
                await db.query(`DELETE FROM ${t('EventGroups')} WHERE ${q('Name')} = ?`, [this.instanceName]);
            }).catch(() => undefined);
            this.registered = false;
        }
    }

    /** Writes this copy's instance group and the groups it subscribed. */
    private async register(): Promise<void> {
        await this.upsertGroup({ name: this.instanceName, pattern: '*', source: 'core', kind: 'instance', maxAttempts: 1 });
        for (const local of this.local.values()) if (local.group) await this.upsertGroup({ name: local.name, pattern: local.group.pattern, source: local.group.source, kind: 'group', maxAttempts: local.group.maxAttempts, declaration: local.group.declaration });
        for (const group of this.registerOnly.values()) await this.upsertGroup({ name: group.name, pattern: group.pattern, source: group.source, kind: 'group', maxAttempts: group.maxAttempts, declaration: group.declaration });
        this.registered = true;
        this.cache = undefined;
    }

    private async upsertGroup(row: Omit<GroupRow, 'seenAt'>): Promise<void> {
        const seenAt = this.iso();
        for (let attempt = 0; attempt < 3; attempt++) {
            const existing = await this.session((db, t, q) => db.query<Row>(`SELECT ${q('Pattern')}, ${q('SeenAt')} FROM ${t('EventGroups')} WHERE ${q('Name')} = ?`, [row.name]));
            try {
                if (existing.length === 0) {
                    await this.session((db, t, q) =>
                        db.query(`INSERT INTO ${t('EventGroups')} (${q('Name')}, ${q('Pattern')}, ${q('Source')}, ${q('Kind')}, ${q('MaxAttempts')}, ${q('SeenAt')}, ${q('DeclarationJson')}) VALUES (?, ?, ?, ?, ?, ?, ?)`, [row.name, row.pattern, row.source, row.kind, row.maxAttempts, seenAt, row.declaration ? JSON.stringify(row.declaration) : null]),
                    );
                    return;
                }
                const stored = String(existing[0].Pattern);
                const live = Date.parse(String(existing[0].SeenAt)) > this.now().getTime() - (this.options.instanceTtlMs ?? 120_000);
                if (stored !== row.pattern && live) {
                    // A configuration error: the row keeps the pattern of the copy that wrote it; each copy keeps what it asked for
                    this.warnOnce(`pattern:${row.name}`, `the event group ${row.name} is subscribed with the pattern ${row.pattern} here and ${stored} by another copy`);
                    await this.session((db, t, q) => db.query(`UPDATE ${t('EventGroups')} SET ${q('SeenAt')} = ? WHERE ${q('Name')} = ?`, [seenAt, row.name]));
                } else {
                    await this.session((db, t, q) =>
                        db.query(`UPDATE ${t('EventGroups')} SET ${q('Pattern')} = ?, ${q('Source')} = ?, ${q('MaxAttempts')} = ?, ${q('SeenAt')} = ?${row.declaration ? `, ${q('DeclarationJson')} = ?` : ''} WHERE ${q('Name')} = ?`, [row.pattern, row.source, row.maxAttempts, seenAt, ...(row.declaration ? [JSON.stringify(row.declaration)] : []), row.name]),
                    );
                }
                return;
            } catch (err) {
                // Another copy inserted the same group at the same moment: look again
                if (!isUniqueViolation(err) || attempt === 2) throw err;
            }
        }
    }

    async addGroup(group: CliEventGroup): Promise<void> {
        const known = this.local.get(group.name);
        // Registered without consuming (contract 28.2): the row says the group exists, no poll of this copy takes its deliveries
        if (group.consume === false) {
            this.registerOnly.set(group.name, group);
            if (!this.started || !this.registered) return;
            await this.upsertGroup({ name: group.name, pattern: group.pattern, source: group.source, kind: 'group', maxAttempts: group.maxAttempts, declaration: group.declaration });
            this.cache = undefined;
            return;
        }
        this.registerOnly.delete(group.name);
        const paused = known?.paused ?? false;
        const bucket = group.ratePerSecond ? (known?.bucket?.ratePerSecond === group.ratePerSecond ? known.bucket : new EventTokenBucket(group.ratePerSecond, this.now().getTime())) : undefined;
        this.local.set(group.name, { name: group.name, group, instance: false, running: known?.running ?? 0, lastDeliveredAt: known?.lastDeliveredAt, deliveredWrittenAt: known?.deliveredWrittenAt ?? 0, paused, stateKnown: known?.stateKnown, ...(bucket ? { bucket } : {}) });
        if (!this.started || !this.registered) return;
        await this.upsertGroup({ name: group.name, pattern: group.pattern, source: group.source, kind: 'group', maxAttempts: group.maxAttempts, declaration: group.declaration });
        this.cache = undefined;
        this.wake([group.name]);
    }

    async removeGroup(name: string): Promise<void> {
        // This copy stops consuming; the group row and its deliveries stay for the other copies, or for this one after a restart
        this.local.delete(name);
    }

    // ------------------------------------------------------------------ publish

    async publish(events: CliEvent[]): Promise<void> {
        if (events.length === 0) return;
        // A publish that was not stored fails (contract 22): the outbox keeps its row and tries again
        if (this.stopped) throw new Error('the events database transport is stopped');
        await new Promise<void>((resolve, reject) => {
            this.queue.push({ events, resolve, reject });
            this.queued += events.length;
            if (this.queued >= (this.options.batchMax ?? 100)) this.flushSoon(0);
            else this.flushSoon(this.options.batchWindowMs ?? 0);
        });
    }

    private flushSoon(delayMs: number): void {
        if (this.flushTimer) {
            // A timer is set already: a longer wait keeps it, an immediate flush (a full batch) replaces it
            if (delayMs > 0 || this.flushDelay === 0) return;
            clearTimeout(this.flushTimer);
        }
        this.flushDelay = delayMs;
        this.flushTimer = setTimeout(() => {
            this.flushTimer = undefined;
            this.flushing = this.flushing.then(() => this.flush()).catch(() => undefined);
        }, delayMs);
        // Not unref'd: a publish waiting for its batch must keep the process alive
    }

    /** One transaction for what was queued (at most `batchMax` events; the rest goes in the next). */
    private async flush(): Promise<void> {
        if (this.queue.length === 0) return;
        const max = this.options.batchMax ?? 100;
        const take: Queued[] = [];
        let count = 0;
        while (this.queue.length && (take.length === 0 || count + this.queue[0].events.length <= max)) {
            const next = this.queue.shift()!;
            take.push(next);
            count += next.events.length;
        }
        this.queued -= count;
        if (this.queue.length) this.flushSoon(0);
        try {
            const woken = await this.writeBatch(take.flatMap((q) => q.events));
            this.healthy(true);
            for (const q of take) q.resolve();
            // A publish in this process wakes the polls of the groups it matched
            this.wake(woken);
        } catch (err) {
            // One bad event must not cost the others their delivery (contract 21.3): the events are written one by one and only those that fail are refused
            const single = take.length === 1 && take[0].events.length === 1;
            if (single) {
                this.healthy(false, `events database: ${(err as Error)?.message ?? err}`);
                take[0].reject(err);
                return;
            }
            let wrote = false;
            let lastError: unknown = err;
            const woken: string[] = [];
            for (const q of take) {
                const failures: unknown[] = [];
                for (const event of q.events) {
                    try {
                        woken.push(...(await this.writeBatch([event])));
                        wrote = true;
                    } catch (one) {
                        failures.push(one);
                        lastError = one;
                    }
                }
                if (failures.length) q.reject(failures[0]);
                else q.resolve();
            }
            if (wrote) {
                this.healthy(true);
                this.wake(woken);
            } else {
                this.healthy(false, `events database: ${(lastError as Error)?.message ?? lastError}`);
            }
        }
    }

    /** The numbers of the group rows this copy keeps for a few seconds (the plugin shows them on the Cache tab; the transport itself never uses the cache service). */
    groupRowStats(): { entries: number; hits: number; misses: number } {
        return { entries: this.cache?.rows.length ?? 0, hits: this.groupRowHits, misses: this.groupRowMisses };
    }

    private async groupRows(): Promise<GroupRow[]> {
        const ttl = this.options.groupCacheMs ?? 5000;
        const nowMs = Date.now();
        if (this.cache && nowMs - this.cache.at < ttl) {
            this.groupRowHits++;
            return this.cache.rows;
        }
        this.groupRowMisses++;
        const rows = await this.session((db, t, q) => db.query<Row>(`SELECT ${q('Name')}, ${q('Pattern')}, ${q('Source')}, ${q('Kind')}, ${q('MaxAttempts')}, ${q('SeenAt')} FROM ${t('EventGroups')}`));
        const mapped = rows.map((r) => ({ name: String(r.Name), pattern: String(r.Pattern), source: String(r.Source), kind: (String(r.Kind) === 'instance' ? 'instance' : 'group') as 'group' | 'instance', maxAttempts: num(r.MaxAttempts) || DEFAULT_EVENT_ATTEMPTS, seenAt: String(r.SeenAt) }));
        this.cache = { at: nowMs, rows: mapped };
        return mapped;
    }

    /** Inserts the events and one delivery per matching group and per other live copy; an id that exists already is skipped. Answers the local groups it woke. */
    private async writeBatch(events: CliEvent[]): Promise<string[]> {
        const groups = await this.groupRows();
        const liveSince = this.iso(-(this.options.instanceTtlMs ?? 120_000));
        const unique = new Map<string, CliEvent>();
        for (const e of events) if (!unique.has(e.id)) unique.set(e.id, e);
        for (let attempt = 0; ; attempt++) {
            try {
                return await this.tx(async (db, t, q) => {
                    const ids = [...unique.keys()];
                    const existing = new Set<string>();
                    for (const part of chunks(ids, IN_CHUNK)) {
                        for (const r of await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Events')} WHERE ${q('Id')} IN (${marks(part.length)})`, part)) existing.add(String(r.Id));
                    }
                    const now = this.iso();
                    const eventRows: unknown[][] = [];
                    const deliveryRows: unknown[][] = [];
                    const woken = new Set<string>();
                    for (const event of unique.values()) {
                        if (existing.has(event.id)) continue;
                        let any = false;
                        for (const g of groups) {
                            const take = g.kind === 'group' ? cliEventPatternMatches(event.type, g.pattern) : g.name !== this.instanceName && g.seenAt >= liveSince;
                            if (!take) continue;
                            any = true;
                            if (g.kind === 'group' && this.local.has(g.name)) woken.add(g.name);
                            deliveryRows.push([randomUUID(), event.id, g.name, 'pending', 0, now]);
                        }
                        // An event nobody takes is not stored
                        if (any) eventRows.push([event.id, event.type, event.source, event.timestamp, JSON.stringify(event.data ?? {}), JSON.stringify(event.audience ?? {}), event.correlationId ?? null, event.causationId ?? null, event.hops ?? 0, now, event.requestedAt ?? null]);
                    }
                    const insert = async (table: TableBase, columns: string[], rows: unknown[][]) => {
                        for (const part of chunks(rows, Math.max(1, Math.floor(1800 / columns.length)))) {
                            await db.query(`INSERT INTO ${t(table)} (${columns.map(q).join(', ')}) VALUES ${part.map(() => `(${marks(columns.length)})`).join(', ')}`, part.flat());
                        }
                    };
                    await insert('Events', ['Id', 'Type', 'Source', 'Timestamp', 'DataJson', 'AudienceJson', 'CorrelationId', 'CausationId', 'Hops', 'CreatedAt', 'RequestedAt'], eventRows);
                    await insert('EventDeliveries', ['Id', 'EventId', 'GroupName', 'Status', 'Attempts', 'AvailableAt'], deliveryRows);
                    return [...woken];
                });
            } catch (err) {
                // Another copy stored the same id meanwhile (publishing is idempotent by id), or a deadlock: look again
                if ((isUniqueViolation(err) || isDeadlock(err)) && attempt < 3) continue;
                throw err;
            }
        }
    }

    // ------------------------------------------------------------------ consume

    private schedulePoll(delayMs: number): void {
        if (this.stopped) return;
        if (this.pollTimer) clearTimeout(this.pollTimer);
        this.pollTimer = setTimeout(() => {
            void this.tick(true).finally(() => this.schedulePoll(this.pollMs));
        }, delayMs);
        this.pollTimer.unref?.();
    }

    /** Looks for deliveries soon: the named groups (a publish or a finished delivery in this process). */
    private wake(names: string[]): void {
        if (!this.started || this.stopped || names.length === 0) return;
        for (const n of names) this.wakeNames.add(n);
        setImmediate(() => void this.tick(false));
    }

    /** One pass at a time (the poll looks at every group of this copy, a wake only at the named ones). */
    private tick(all: boolean): Promise<void> {
        const mine = (this.ticking ?? Promise.resolve()).then(() => this.pass(all)).catch(() => undefined);
        this.ticking = mine;
        void mine.finally(() => {
            if (this.ticking === mine) this.ticking = undefined;
        });
        return mine;
    }

    private async pass(all: boolean): Promise<void> {
        const only = new Set(this.wakeNames);
        this.wakeNames.clear();
        if (this.stopped || !this.started) return;
        if (!this.registered) {
            try {
                await this.register();
                this.healthy(true);
            } catch (err) {
                this.healthy(false, `events database: ${(err as Error)?.message ?? err}`);
                return;
            }
        }
        if (all) await this.refreshStates();
        const targets = [...this.local.values()].filter((g) => (all || only.has(g.name)) && (g.instance || g.group));
        // A group whose state was never read (a new copy, a group just added) is read now, before anything is claimed for it
        const unread = targets.filter((g) => !g.instance && !g.stateKnown).map((g) => g.name);
        if (unread.length) await this.refreshStates(unread);
        for (const g of targets) {
            // A broadcast (an instance group) is never rationed: every pending one is taken at each poll, in pages, so a kick, a revocation or a cache
            // drop is not delayed behind a backlog or a stuck handler (contract 22). A group is limited by `parallel`; a batch group has one call at a time.
            // A paused group starts nothing new (a broadcast group is never paused)
            if (g.paused && !g.instance) continue;
            if (!g.instance && !g.stateKnown) continue;
            for (;;) {
                let capacity = g.instance ? CLAIM_MAX : g.group?.batch ? (g.running === 0 ? g.group.batch.maxBatch : 0) : Math.min(CLAIM_MAX, DatabaseEventTransport.parallelOf(g) - g.running);
                // A claim counts an attempt and leases the delivery: take only what can start now, or a low rate would let leases run out
                // and dead-letter deliveries that never ran (contract 28.2)
                if (g.bucket) capacity = Math.min(capacity, g.bucket.available(this.now().getTime()));
                if (capacity <= 0) break;
                let claimed: Claimed[];
                try {
                    claimed = await this.claim(g, capacity);
                    this.healthy(true);
                } catch (err) {
                    this.healthy(false, `events database: ${(err as Error)?.message ?? err}`);
                    this.host?.log.warn(`reading the deliveries of ${g.name} failed`, err);
                    break;
                }
                g.bucket?.take(claimed.length, this.now().getTime());
                // Paused between the claim and the start: the claim is given back, and it was not an attempt
                if (claimed.length && g.paused && !g.instance) {
                    // If the release fails the lease runs out and the claim counts as an attempt; the other groups of this pass are still served
                    await this.releaseClaims(claimed).catch((err) => this.host?.log.warn(`giving back the claimed deliveries of ${g.name} failed; they are delivered when their lease runs out`, err));
                    break;
                }
                if (claimed.length && g.group?.batch) this.runBatch(g, claimed);
                else for (const c of claimed) this.run(g, c);
                if (!g.instance || claimed.length < capacity) break;
            }
        }
    }

    private async claim(g: LocalGroup, limit: number): Promise<Claimed[]> {
        const now = this.iso();
        const token = randomUUID();
        const lease = this.iso(this.options.leaseMs ?? 120_000);
        const maxAttempts = g.instance ? Number.MAX_SAFE_INTEGER : g.group!.maxAttempts;
        return this.session(async (db, t, q) => {
            const p = DatabaseEventTransport.paging(db.dialect, limit);
            const due = `${q('Status')} = 'pending' AND ${q('AvailableAt')} <= ? AND (${q('LeaseUntil')} IS NULL OR ${q('LeaseUntil')} < ?)`;
            const candidates = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('EventDeliveries')} WHERE ${q('GroupName')} = ? AND ${due} ORDER BY ${q('AvailableAt')}, ${q('Id')}${p.sql}`, [g.name, now, now, ...p.params]);
            if (candidates.length === 0) return [];
            const ids = candidates.map((r) => String(r.Id));
            // One conditional update: a delivery another copy took meanwhile no longer matches; the claim counts as an attempt (a copy that dies mid-handler ends dead-lettered)
            await db.query(`UPDATE ${t('EventDeliveries')} SET ${q('ClaimToken')} = ?, ${q('LeaseUntil')} = ?, ${q('Attempts')} = ${q('Attempts')} + 1 WHERE ${q('Id')} IN (${marks(ids.length)}) AND ${due}`, [token, lease, ...ids, now, now]);
            const rows = await db.query<Row>(
                `SELECT d.${q('Id')} AS ${q('DeliveryId')}, d.${q('Attempts')}, e.${q('Id')} AS ${q('EventId')}, e.${q('Type')}, e.${q('Source')}, e.${q('Timestamp')}, e.${q('DataJson')}, e.${q('AudienceJson')}, e.${q('CorrelationId')}, e.${q('CausationId')}, e.${q('Hops')}, e.${q('RequestedAt')} ` +
                    `FROM ${t('EventDeliveries')} d INNER JOIN ${t('Events')} e ON e.${q('Id')} = d.${q('EventId')} WHERE d.${q('ClaimToken')} = ? AND d.${q('GroupName')} = ? ORDER BY d.${q('AvailableAt')}, d.${q('Id')}`,
                [token, g.name],
            );
            const out: Claimed[] = [];
            const exhausted: Claimed[] = [];
            for (const r of rows) {
                const claimed: Claimed = { deliveryId: String(r.DeliveryId), token, attempts: num(r.Attempts), event: DatabaseEventTransport.eventOf(r) };
                (claimed.attempts > maxAttempts ? exhausted : out).push(claimed);
            }
            // A delivery whose claim was cut short `maxAttempts` times is dead: it is not run again
            for (const c of exhausted) await this.markDead(db, t, q, c, 'the copy that delivered it stopped before it finished');
            return out;
        });
    }

    /** The group states of the table, for the groups this copy consumes: a pause or resume by any copy takes effect within a poll. */
    private async refreshStates(only?: string[]): Promise<void> {
        const names = only ?? [...this.local.values()].filter((g) => !g.instance).map((g) => g.name);
        if (names.length === 0) return;
        try {
            const rows = await this.session((db, t, q) => db.query<Row>(`SELECT ${q('Name')}, ${q('State')} FROM ${t('EventGroups')} WHERE ${q('Name')} IN (${marks(names.length)})`, names));
            for (const r of rows) {
                const g = this.local.get(String(r.Name));
                if (g) {
                    g.paused = String(r.State) === 'paused';
                    g.stateKnown = true;
                }
            }
        } catch (err) {
            this.healthy(false, `events database: ${(err as Error)?.message ?? err}`);
        }
    }

    /** Gives claimed deliveries back (`ClaimToken` and lease cleared, `Attempts` as before the claim): none of them started. */
    private async releaseClaims(claimed: Claimed[]): Promise<void> {
        await this.session(async (db, t, q) => {
            for (const part of chunks(claimed, IN_CHUNK)) {
                await db.query(`UPDATE ${t('EventDeliveries')} SET ${q('ClaimToken')} = NULL, ${q('LeaseUntil')} = NULL, ${q('Attempts')} = ${q('Attempts')} - 1 WHERE ${q('ClaimToken')} = ? AND ${q('Id')} IN (${marks(part.length)})`, [part[0].token, ...part.map((c) => c.deliveryId)]);
            }
        });
    }

    /**
     * Drops the group's pending deliveries that nobody holds (`pending` and not under a live lease, which includes the ones waiting for a retry), in pages of
     * 1,000 so a large backlog does not lock the table. The events stay for the other groups (and for retention); in flight and dead letters are not touched.
     */
    async purgeGroup(name: string): Promise<number> {
        let total = 0;
        for (;;) {
            const deleted = await this.session(async (db, t, q) => {
                const p = DatabaseEventTransport.paging(db.dialect, RETENTION_BATCH);
                const now = this.iso();
                const rows = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('EventDeliveries')} WHERE ${q('GroupName')} = ? AND ${q('Status')} = 'pending' AND (${q('LeaseUntil')} IS NULL OR ${q('LeaseUntil')} < ?) ORDER BY ${q('AvailableAt')}, ${q('Id')}${p.sql}`, [name, now, ...p.params]);
                const ids = rows.map((r) => String(r.Id));
                // The lease condition again: a delivery another copy claimed since the select is in flight now and stays
                for (const part of chunks(ids, IN_CHUNK)) await db.query(`DELETE FROM ${t('EventDeliveries')} WHERE ${q('Status')} = 'pending' AND (${q('LeaseUntil')} IS NULL OR ${q('LeaseUntil')} < ?) AND ${q('Id')} IN (${marks(part.length)})`, [now, ...part]);
                return ids.length;
            });
            total += deleted;
            if (deleted < RETENTION_BATCH) break;
        }
        return total;
    }

    /** Pauses or resumes a group (contract 28.2): the column is read by every copy with its poll, this copy applies it at once. Survives a restart. */
    async setGroupState(name: string, state: 'running' | 'paused'): Promise<{ durable: boolean }> {
        await this.session((db, t, q) => db.query(`UPDATE ${t('EventGroups')} SET ${q('State')} = ? WHERE ${q('Name')} = ? AND ${q('Kind')} = 'group'`, [state, name]));
        const local = this.local.get(name);
        if (local) {
            local.paused = state === 'paused';
            local.stateKnown = true;
            if (!local.paused) this.wake([name]);
        }
        return { durable: true };
    }

    /** Deliveries of a group this copy runs at once: the group's `parallel` (a broadcast instance group: the default). */
    private static parallelOf(g: LocalGroup): number {
        // A batch group has one call at a time
        if (g.group?.batch) return 1;
        return g.group?.parallel ?? DEFAULT_EVENT_PARALLEL;
    }

    private static eventOf(r: Row): CliEvent {
        const parse = <T>(text: unknown, fallback: T): T => {
            try {
                return text === null || text === undefined ? fallback : (JSON.parse(String(text)) as T);
            } catch {
                return fallback;
            }
        };
        return {
            id: String(r.EventId),
            type: String(r.Type),
            source: String(r.Source),
            timestamp: String(r.Timestamp),
            data: parse<Record<string, unknown>>(r.DataJson, {}),
            audience: parse(r.AudienceJson, {}),
            hops: num(r.Hops),
            ...(r.CorrelationId ? { correlationId: String(r.CorrelationId) } : {}),
            ...(r.CausationId ? { causationId: String(r.CausationId) } : {}),
            ...(r.RequestedAt ? { requestedAt: String(r.RequestedAt) } : {}),
        };
    }

    private run(g: LocalGroup, c: Claimed): void {
        g.running++;
        const job = (async () => {
            let failure: unknown;
            let failed = false;
            try {
                await this.handle(g, c);
            } catch (err) {
                failed = true;
                failure = err;
            }
            // The slot is free once the handler ended; the claim of more waits until a few slots are (fewer, larger claims)
            g.running--;
            if (g.running === 0 || DatabaseEventTransport.parallelOf(g) - g.running >= Math.min(WAKE_FREE_SLOTS, DatabaseEventTransport.parallelOf(g))) this.wake([g.name]);
            try {
                if (!failed) await this.complete(g, c);
                else await this.fail(g, c, failure);
            } catch (err) {
                // The lease runs out and the delivery comes again
                this.host?.log.warn(`recording the delivery of ${c.event.type} to ${g.name} failed`, err);
            }
        })().finally(() => this.running.delete(job));
        this.running.add(job);
    }

    /** One call of a batch group's handler with everything claimed: it succeeds or fails as a whole. */
    private runBatch(g: LocalGroup, claimed: Claimed[]): void {
        g.running++;
        const job = (async () => {
            let failure: unknown;
            let failed = false;
            try {
                await this.withTimeout(() => g.group!.batch!.handler(claimed.map((c) => c.event)));
            } catch (err) {
                failed = true;
                failure = err;
            }
            g.running--;
            this.wake([g.name]);
            try {
                await Promise.all(claimed.map((c) => (failed ? this.fail(g, c, failure) : this.complete(g, c))));
            } catch (err) {
                this.host?.log.warn(`recording the deliveries to ${g.name} failed`, err);
            }
        })().finally(() => this.running.delete(job));
        this.running.add(job);
    }

    private async withTimeout(call: () => void | Promise<void>): Promise<void> {
        const timeoutMs = this.options.handlerTimeoutMs ?? EVENT_HANDLER_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                Promise.resolve().then(call),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`the handler took more than ${timeoutMs / 1000} seconds`)), timeoutMs);
                    timer.unref?.();
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private async handle(g: LocalGroup, c: Claimed): Promise<void> {
        if (g.instance) return this.host!.deliverBroadcast(c.event);
        const timeoutMs = this.options.handlerTimeoutMs ?? EVENT_HANDLER_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                Promise.resolve().then(() => g.group!.handler(c.event)),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`the handler took more than ${timeoutMs / 1000} seconds`)), timeoutMs);
                    timer.unref?.();
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /** A delivery that was handled is deleted: with the others that finished within a few milliseconds, in one statement. */
    private complete(g: LocalGroup, c: Claimed): Promise<void> {
        if (!g.instance) {
            g.lastDeliveredAt = this.iso();
            this.host?.observe?.(g.name, 'delivered', c.event);
        }
        return new Promise<void>((resolve, reject) => {
            this.done.push({ id: c.deliveryId, group: g, resolve, reject });
            if (this.done.length >= DONE_BATCH) this.flushDone(0);
            else this.flushDone(DONE_WINDOW_MS);
        });
    }

    private flushDone(delayMs: number): void {
        if (this.doneTimer) {
            if (delayMs > 0) return;
            clearTimeout(this.doneTimer);
        }
        this.doneTimer = setTimeout(() => {
            this.doneTimer = undefined;
            void this.deleteDone();
        }, delayMs);
    }

    private async deleteDone(): Promise<void> {
        const batch = this.done.splice(0, DONE_BATCH);
        if (batch.length === 0) return;
        if (this.done.length) this.flushDone(0);
        try {
            await this.session(async (db, t, q) => {
                const ids = batch.map((d) => d.id);
                for (const part of chunks(ids, IN_CHUNK)) await db.query(`DELETE FROM ${t('EventDeliveries')} WHERE ${q('Id')} IN (${marks(part.length)})`, part);
                // The group's last delivery time, written at most every few seconds (it is for the stats, not the hot path)
                for (const g of new Set(batch.map((d) => d.group))) {
                    if (g.instance || !g.lastDeliveredAt || Date.now() - g.deliveredWrittenAt < DELIVERED_AT_EVERY_MS) continue;
                    g.deliveredWrittenAt = Date.now();
                    await db.query(`UPDATE ${t('EventGroups')} SET ${q('DeliveredAt')} = ? WHERE ${q('Name')} = ?`, [g.lastDeliveredAt, g.name]).catch(() => undefined);
                }
            });
            for (const d of batch) d.resolve();
        } catch (err) {
            for (const d of batch) d.reject(err);
        }
    }

    private async fail(g: LocalGroup, c: Claimed, err: unknown): Promise<void> {
        const message = String((err as Error)?.message ?? err).slice(0, MAX_ERROR_CHARS);
        if (g.instance) {
            // Broadcast: one attempt, no dead letters
            this.host?.log.warn(`a broadcast subscriber failed for ${c.event.type}: ${message}`);
            await this.complete(g, c);
            return;
        }
        this.host?.observe?.(g.name, 'failed', c.event, message);
        this.host?.observe?.(g.name, c.attempts >= g.group!.maxAttempts ? 'dead' : 'retried', c.event);
        await this.session(async (db, t, q) => {
            if (c.attempts >= g.group!.maxAttempts) {
                await this.markDead(db, t, q, c, message);
                this.host?.log.error(`event ${c.event.type} (${c.event.id}) is a dead letter of ${g.name}: ${message}`);
            } else {
                const retry = (this.options.retryDelay ?? eventRetryDelay)(c.attempts);
                await db.query(`UPDATE ${t('EventDeliveries')} SET ${q('AvailableAt')} = ?, ${q('Error')} = ?, ${q('ClaimToken')} = NULL, ${q('LeaseUntil')} = NULL WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ?`, [this.iso(retry), message, c.deliveryId, c.token]);
            }
        });
    }

    private async markDead(db: CliSqlSession, t: Table, q: Quote, c: Claimed, message: string): Promise<void> {
        await db.query(`UPDATE ${t('EventDeliveries')} SET ${q('Status')} = 'dead', ${q('Error')} = ?, ${q('FailedAt')} = ?, ${q('ClaimToken')} = NULL, ${q('LeaseUntil')} = NULL WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ?`, [message, this.iso(), c.deliveryId, c.token]);
    }

    async idle(): Promise<void> {
        while (this.running.size) await Promise.allSettled([...this.running]);
    }

    // ------------------------------------------------------------------ maintenance

    /** The copy shows it is alive, dead copies' instance groups go, and (hourly) old events and forgotten groups are deleted. */
    async maintain(options: { retention?: boolean } = {}): Promise<void> {
        if (!this.started || this.stopped) return;
        const names = [...this.local.values()].map((g) => g.name).concat([...this.registerOnly.keys()]);
        try {
            if (!this.registered) {
                await this.register();
            } else if (names.length) {
                await this.session((db, t, q) => db.query(`UPDATE ${t('EventGroups')} SET ${q('SeenAt')} = ? WHERE ${q('Name')} IN (${marks(names.length)})`, [this.iso(), ...names]));
                // Another copy removes the instance group of a copy it thought dead (a stall of more than the ttl), and the retention a group nobody
                // subscribed for long: the update above then touches no row. Registered again at once, or this copy would get no broadcast ever again
                const present = await this.session((db, t, q) => db.query<Row>(`SELECT ${q('Name')} FROM ${t('EventGroups')} WHERE ${q('Name')} IN (${marks(names.length)})`, names));
                if (present.length < names.length) {
                    this.registered = false;
                    this.healthy(false, 'events database: this copy was removed by another copy; registering again');
                    await this.register();
                }
            }
            await this.removeDeadCopies();
            if (options.retention || this.now().getTime() >= this.nextRetentionAt) {
                this.nextRetentionAt = this.now().getTime() + HOUR_MS;
                await this.retention();
            }
            this.healthy(true);
        } catch (err) {
            this.healthy(false, `events database: ${(err as Error)?.message ?? err}`);
            this.host?.log.warn('events database maintenance failed', err);
        }
    }

    /** Instance groups not seen for the ttl belong to dead copies: they go with their deliveries. */
    async removeDeadCopies(): Promise<number> {
        const cutoff = this.iso(-(this.options.instanceTtlMs ?? 120_000));
        return this.session(async (db, t, q) => {
            const dead = await db.query<Row>(`SELECT ${q('Name')} FROM ${t('EventGroups')} WHERE ${q('Kind')} = 'instance' AND ${q('SeenAt')} < ? AND ${q('Name')} <> ?`, [cutoff, this.instanceName]);
            for (const r of dead) {
                await db.query(`DELETE FROM ${t('EventDeliveries')} WHERE ${q('GroupName')} = ?`, [String(r.Name)]);
                await db.query(`DELETE FROM ${t('EventGroups')} WHERE ${q('Name')} = ? AND ${q('Kind')} = 'instance' AND ${q('SeenAt')} < ?`, [String(r.Name), cutoff]);
            }
            this.cache = undefined;
            return dead.length;
        });
    }

    /** Events older than the retention that no group has left to deliver, 1,000 per statement; groups nobody subscribed for a week with their dead letters. */
    async retention(): Promise<number> {
        const cutoff = this.iso(-(this.options.retentionHours ?? 72) * HOUR_MS);
        const groupCutoff = this.iso(-(this.options.groupTtlMs ?? 7 * 24 * HOUR_MS));
        let total = 0;
        for (;;) {
            const deleted = await this.session(async (db, t, q) => {
                const p = DatabaseEventTransport.paging(db.dialect, RETENTION_BATCH);
                const old = await db.query<Row>(
                    `SELECT e.${q('Id')} FROM ${t('Events')} e WHERE e.${q('CreatedAt')} < ? AND NOT EXISTS (SELECT 1 FROM ${t('EventDeliveries')} d WHERE d.${q('EventId')} = e.${q('Id')}) ORDER BY e.${q('CreatedAt')}, e.${q('Id')}${p.sql}`,
                    [cutoff, ...p.params],
                );
                const ids = old.map((r) => String(r.Id));
                for (const part of chunks(ids, IN_CHUNK)) await db.query(`DELETE FROM ${t('Events')} WHERE ${q('Id')} IN (${marks(part.length)})`, part);
                return ids.length;
            });
            total += deleted;
            if (deleted < RETENTION_BATCH) break;
        }
        await this.session(async (db, t, q) => {
            const forgotten = await db.query<Row>(`SELECT ${q('Name')} FROM ${t('EventGroups')} WHERE ${q('Kind')} = 'group' AND ${q('SeenAt')} < ?`, [groupCutoff]);
            for (const r of forgotten) {
                await db.query(`DELETE FROM ${t('EventDeliveries')} WHERE ${q('GroupName')} = ?`, [String(r.Name)]);
                await db.query(`DELETE FROM ${t('EventGroups')} WHERE ${q('Name')} = ? AND ${q('SeenAt')} < ?`, [String(r.Name), groupCutoff]);
            }
        });
        this.cache = undefined;
        return total;
    }

    // ------------------------------------------------------------------ stats, dead letters

    async stats(): Promise<CliEventTransportStats> {
        return this.session(async (db, t, q) => {
            const now = this.iso();
            const groupRows = await db.query<Row>(`SELECT ${q('Name')}, ${q('Pattern')}, ${q('Source')}, ${q('Kind')}, ${q('MaxAttempts')}, ${q('State')}, ${q('SeenAt')}, ${q('DeliveredAt')}, ${q('DeclarationJson')} FROM ${t('EventGroups')}`);
            const byStatus = await db.query<Row>(`SELECT ${q('GroupName')}, ${q('Status')}, COUNT(*) AS ${q('N')} FROM ${t('EventDeliveries')} GROUP BY ${q('GroupName')}, ${q('Status')}`);
            const live = await db.query<Row>(`SELECT ${q('GroupName')}, COUNT(*) AS ${q('N')} FROM ${t('EventDeliveries')} WHERE ${q('Status')} = 'pending' AND ${q('LeaseUntil')} >= ? GROUP BY ${q('GroupName')}`, [now]);
            const count = (rows: Row[], group: string, status?: string): number => rows.filter((r) => String(r.GroupName) === group && (status === undefined || String(r.Status) === status)).reduce((n, r) => n + num(r.N), 0);
            const liveSince = this.iso(-(this.options.instanceTtlMs ?? 120_000));
            const groups: CliEventGroupStats[] = groupRows
                .filter((r) => String(r.Kind) === 'group')
                .map((r) => {
                    const name = String(r.Name);
                    const inFlight = count(live, name);
                    const delivered = this.local.get(name)?.lastDeliveredAt ?? str(r.DeliveredAt);
                    let declared: CliEventGroupDeclaration | undefined;
                    try {
                        declared = r.DeclarationJson ? (JSON.parse(String(r.DeclarationJson)) as CliEventGroupDeclaration) : undefined;
                    } catch {
                        declared = undefined;
                    }
                    return { group: name, pattern: String(r.Pattern), source: String(r.Source), pending: Math.max(0, count(byStatus, name, 'pending') - inFlight), inFlight, dead: count(byStatus, name, 'dead'), maxAttempts: num(r.MaxAttempts) || DEFAULT_EVENT_ATTEMPTS, ...(String(r.State) === 'paused' ? { state: 'paused' as const } : {}), pauseDurable: true, ...(declared ? { declaration: declared } : {}), ...(delivered ? { lastDeliveredAt: delivered } : {}) };
                })
                .sort((a, b) => a.group.localeCompare(b.group));
            const instances = groupRows.filter((r) => String(r.Kind) === 'instance' && String(r.SeenAt) >= liveSince).length;
            return { name: this.name, durable: this.durable, instances, groups };
        });
    }

    async deadLetters(group: string, page: number, size: number): Promise<{ items: CliEventDeadLetter[]; total: number }> {
        return this.session(async (db, t, q) => {
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('EventDeliveries')} WHERE ${q('GroupName')} = ? AND ${q('Status')} = 'dead'`, [group]))[0]?.N);
            const p = DatabaseEventTransport.paging(db.dialect, size, (Math.max(page, 1) - 1) * size);
            const rows = await db.query<Row>(
                `SELECT d.${q('Attempts')}, d.${q('Error')}, d.${q('FailedAt')}, e.${q('Id')} AS ${q('EventId')}, e.${q('Type')}, e.${q('Source')}, e.${q('Timestamp')}, e.${q('DataJson')}, e.${q('AudienceJson')}, e.${q('CorrelationId')}, e.${q('CausationId')}, e.${q('Hops')}, e.${q('RequestedAt')} ` +
                    `FROM ${t('EventDeliveries')} d INNER JOIN ${t('Events')} e ON e.${q('Id')} = d.${q('EventId')} WHERE d.${q('GroupName')} = ? AND d.${q('Status')} = 'dead' ORDER BY d.${q('FailedAt')} DESC, d.${q('Id')}${p.sql}`,
                [group, ...p.params],
            );
            return {
                total,
                items: rows.map((r) => ({ id: String(r.EventId), group, event: DatabaseEventTransport.eventOf(r), attempts: num(r.Attempts), error: String(r.Error ?? '').slice(0, MAX_ERROR_CHARS), failedAt: String(r.FailedAt ?? '') })),
            };
        });
    }

    /** The event ids of a group's dead deliveries, the chosen ones when `ids` is given. */
    private async deadIds(group: string, ids?: string[], limit?: number, before?: string): Promise<string[]> {
        return this.session(async (db, t, q) => {
            if (!ids) {
                const p = limit ? DatabaseEventTransport.paging(db.dialect, limit) : undefined;
                const cut = before ? ` AND ${q('FailedAt')} < ?` : '';
                return (await db.query<Row>(`SELECT ${q('EventId')} FROM ${t('EventDeliveries')} WHERE ${q('GroupName')} = ? AND ${q('Status')} = 'dead'${cut} ORDER BY ${q('FailedAt')}, ${q('Id')}${p?.sql ?? ''}`, [group, ...(before ? [before] : []), ...(p?.params ?? [])])).map((r) => String(r.EventId));
            }
            const found: string[] = [];
            for (const part of chunks(ids, IN_CHUNK)) {
                found.push(...(await db.query<Row>(`SELECT ${q('EventId')} FROM ${t('EventDeliveries')} WHERE ${q('GroupName')} = ? AND ${q('Status')} = 'dead' AND ${q('EventId')} IN (${marks(part.length)})`, [group, ...part])).map((r) => String(r.EventId)));
            }
            return found.slice(0, limit ?? found.length);
        });
    }

    async replay(group: string, ids?: string[], limit?: number, before?: string): Promise<number> {
        const chosen = await this.deadIds(group, ids, limit, before);
        await this.session(async (db, t, q) => {
            for (const part of chunks(chosen, IN_CHUNK)) {
                await db.query(
                    `UPDATE ${t('EventDeliveries')} SET ${q('Status')} = 'pending', ${q('Attempts')} = 0, ${q('AvailableAt')} = ?, ${q('Error')} = NULL, ${q('FailedAt')} = NULL, ${q('ClaimToken')} = NULL, ${q('LeaseUntil')} = NULL WHERE ${q('GroupName')} = ? AND ${q('Status')} = 'dead' AND ${q('EventId')} IN (${marks(part.length)})`,
                    [this.iso(), group, ...part],
                );
            }
        });
        if (chosen.length) this.wake([group]);
        return chosen.length;
    }

    async discard(group: string, ids?: string[], limit?: number, before?: string): Promise<number> {
        const chosen = await this.deadIds(group, ids, limit, before);
        await this.session(async (db, t, q) => {
            for (const part of chunks(chosen, IN_CHUNK)) {
                await db.query(`DELETE FROM ${t('EventDeliveries')} WHERE ${q('GroupName')} = ? AND ${q('Status')} = 'dead' AND ${q('EventId')} IN (${marks(part.length)})`, [group, ...part]);
            }
        });
        return chosen.length;
    }
}
