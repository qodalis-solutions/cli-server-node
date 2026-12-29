import {
    registerPluginHealth,
    type QdConnectionChange,
    type QdConnectionRecord,
    type QdEventRelay,
    type QdPluginHealthHandle,
    type QdResolvedConnection,
    type IQdAuditStore,
    type IQdEventBus,
} from '@qodalis/server-abstractions';
import type { QdSqlConnection } from './connection';
import type { QdMigrationSource } from './sources';
import { QdEventOutbox, type QdEventOutboxOptions } from './outbox';
import { QdMigrationError, QdMigrationRunner, type QdMigrationRun, type QdMigrationRunOptions } from './runner';
import { collectDatabaseStats, databaseSizeOn, type QdDatabaseStats } from './stats';

/** A database in the list (`GET /api/v1/qd/databases`). */
export interface QdDatabaseSummary {
    name: string;
    dialect: string;
    sources: string[];
    applied: number;
    pending: number;
    /** Migrations `changed`, `missing` or `failed`. */
    problems: number;
    lastRun?: Pick<QdMigrationRun, 'id' | 'direction' | 'status' | 'startedAt' | 'finishedAt' | 'actor' | 'trigger' | 'error'>;
    /** Its size in bytes, when the database tells. */
    sizeBytes?: number;
    /** Set when the database could not be read (down, wrong credentials). */
    error?: string;
    /** False for a SQL connection nobody looked into yet: it is listed by name, its migration counts are not read (it is opened when someone opens it). */
    opened?: boolean;
}

/** What the plugin needs of the server's connections (`context.connections` plus `list` and `registerExternal`). */
export interface QdDatabasesConnections {
    resolve(name?: string, options?: { kind?: string; types?: string[] }): QdResolvedConnection | undefined;
    defaultOf(kind: string): QdConnectionRecord | undefined;
    list(filter?: { kind?: string }): { items: QdConnectionRecord[]; total: number };
    onChange(listener: (name: string, change: QdConnectionChange) => void): () => void;
    registerExternal(record: { name: string; type: string; kind: string; origin: 'code' | 'plugin'; opaque?: boolean }): void;
}

/** Opens a stored connection with its driver (the plugin's `openConnection`, synchronous: a pool connects when first used). */
export type QdDatabasesOpener = (resolved: QdResolvedConnection) => { connection: QdSqlConnection; close: () => Promise<unknown> };

/** A SQL connection as the list shows it. */
export interface QdSqlConnectionListing {
    name: string;
    dialect: string;
    /** Registered as a live object in code. */
    opaque: boolean;
    /** A runner exists (registered, or opened by a first call). */
    opened: boolean;
    isDefault: boolean;
}

/** The event published after every migration run (audience `databases:read`). */
export const MIGRATION_RUN_EVENT = 'databases:migration-run';

/** The registered databases: their stats, migrations and what happens around a run (event, audit entry). */
const DIALECT_LABELS: Record<string, string> = { postgres: 'PostgreSQL', mysql: 'MySQL', mssql: 'SQL Server', sqlite: 'SQLite' };

export class QdDatabases {
    private readonly runners = new Map<string, QdMigrationRunner>();
    private readonly healthHandles = new Map<string, QdPluginHealthHandle>();
    private eventBus?: IQdEventBus;
    private auditStore?: IQdAuditStore;
    private eventRelay?: QdEventRelay;
    private readonly outboxes = new Map<string, QdEventOutbox>();
    private logWarn?: (message: string, error?: unknown) => void;
    private connections?: QdDatabasesConnections;
    private opener?: QdDatabasesOpener;
    private healthServices?: { get<T = unknown>(name: string): T | undefined };
    /** The runners opened from stored connections: how to close them. */
    private readonly opened = new Map<string, () => Promise<unknown>>();
    /** Migration sources a stored connection's runner gets whenever it is (re)opened. */
    private readonly pendingSources = new Map<string, QdMigrationSource[]>();
    private unsubscribe?: () => void;

    add(runner: QdMigrationRunner): void {
        if (this.runners.has(runner.name)) throw new Error(`migration database already added: ${runner.name}`);
        this.runners.set(runner.name, runner);
        this.watch(runner);
        if (this.healthServices) this.registerHealth(runner);
        this.announce(runner);
    }

    /** The connections service a mounted set announces its databases to (a set mounted from code has no opener: it only lists its databases). */
    private announcer?: Pick<QdDatabasesConnections, 'registerExternal'>;

    /**
     * Lists the databases added in code as connections without opening stored ones (the set was mounted from code, not loaded as the plugin): a stored
     * connection of the same name is refused, so a plugin that resolved to the database never moves.
     */
    announceTo(connections: Pick<QdDatabasesConnections, 'registerExternal'>): void {
        this.announcer = connections;
        for (const runner of this.runners.values()) this.announce(runner);
    }

    /** A database added in code is listed as an opaque `sql` connection of its dialect (no fields: it is a live object). */
    private announce(runner: QdMigrationRunner): void {
        const target = this.connections ?? this.announcer;
        if (!target || this.opened.has(runner.name)) return;
        try {
            target.registerExternal({ name: runner.name, type: runner.dialect, kind: 'sql', origin: 'code', opaque: true });
        } catch (err) {
            this.logWarn?.(`the database ${runner.name} could not be listed as a connection`, err);
        }
    }

    /**
     * Opens the server's SQL connections through this service: `database(name)` opens a stored one on first use with `open` and keeps it,
     * a change of the connection closes it (the next call opens it again), and the databases added in code are announced as opaque connections.
     */
    useConnections(connections: QdDatabasesConnections, open: QdDatabasesOpener): void {
        this.unsubscribe?.();
        this.connections = connections;
        this.opener = open;
        for (const runner of this.runners.values()) this.announce(runner);
        this.unsubscribe = connections.onChange((name, change) => {
            if ((change === 'updated' || change === 'deleted') && this.opened.has(name)) void this.closeOpened(name);
        });
    }

    /** Sources a stored connection's runner gets when it is opened (and now, when it already is). */
    setSources(name: string, sources: QdMigrationSource[]): void {
        this.pendingSources.set(name, sources);
        const runner = this.opened.has(name) ? this.runners.get(name) : undefined;
        if (runner) for (const source of sources) if (!runner.sourceNames.includes(source.name)) runner.addSource(source);
    }

    private registerHealth(runner: QdMigrationRunner): void {
        if (this.healthHandles.has(runner.name) || !this.healthServices) return;
        this.healthHandles.set(runner.name, registerPluginHealth(this.healthServices, `databases:${runner.name}`, `Database: ${runner.name}`, DIALECT_LABELS[runner.dialect] ?? runner.dialect));
    }

    /** Drops the runner opened for a stored connection that changed or went away (its pool is closed). */
    private async closeOpened(name: string): Promise<void> {
        const close = this.opened.get(name);
        this.opened.delete(name);
        this.runners.delete(name);
        this.healthHandles.get(name)?.unregister();
        this.healthHandles.delete(name);
        this.outboxes.get(name)?.stop();
        this.outboxes.delete(name);
        try {
            await close?.();
        } catch (err) {
            this.logWarn?.(`closing the database ${name} failed`, err);
        }
    }

    /** The runner of a stored connection, opened now. Undefined when the connection is not a stored SQL one; throws when the driver fails to open it. */
    private open(name: string): QdMigrationRunner | undefined {
        if (!this.connections || !this.opener) return undefined;
        const resolved = this.connections.resolve(name, { kind: 'sql' });
        if (!resolved || resolved.opaque) return undefined;
        if (!resolved.connectionString) throw new QdMigrationError(`the connection ${name} has no connection string to open`, 500);
        let opened: ReturnType<QdDatabasesOpener>;
        try {
            opened = this.opener(resolved);
        } catch (err) {
            throw new QdMigrationError(`could not open the database ${name}: ${err instanceof Error ? err.message : String(err)}`, 500);
        }
        const runner = new QdMigrationRunner(name, { connection: opened.connection });
        for (const source of this.pendingSources.get(name) ?? []) runner.addSource(source);
        this.runners.set(name, runner);
        this.opened.set(name, opened.close);
        this.watch(runner);
        this.registerHealth(runner);
        return runner;
    }

    /** The name of the default SQL connection; without one, the only database there is. */
    defaultName(): string | undefined {
        const fromConnections = this.connections?.defaultOf('sql')?.name;
        if (fromConnections) return fromConnections;
        const names = this.sqlConnections().map((c) => c.name);
        return names.length === 1 ? names[0] : undefined;
    }

    /** Every SQL connection by name, without opening any: stored ones, the ones registered in code and the runners added directly. */
    sqlConnections(): QdSqlConnectionListing[] {
        const records = new Map((this.connections?.list({ kind: 'sql' }).items ?? []).map((r) => [r.name, r]));
        const out = new Map<string, QdSqlConnectionListing>();
        // The databases added in code first, in the order they were added; then the stored connections by name
        for (const runner of this.runners.values()) {
            if (this.opened.has(runner.name)) continue;
            out.set(runner.name, { name: runner.name, dialect: runner.dialect, opaque: true, opened: true, isDefault: records.get(runner.name)?.isDefault === true });
        }
        for (const rec of records.values()) {
            if (!out.has(rec.name)) out.set(rec.name, { name: rec.name, dialect: rec.type, opaque: rec.opaque === true, opened: this.runners.has(rec.name), isDefault: rec.isDefault });
        }
        return [...out.values()];
    }

    /**
     * Lists every database as `databases:<name>` in the health list (contract 37): `unknown` until a session was opened, `ok` after a session
     * was opened, `failing` when opening one failed (the connection, not a query that went wrong inside a session).
     */
    setHealthServices(services: { get<T = unknown>(name: string): T | undefined }): void {
        this.healthServices = services;
        for (const runner of this.runners.values()) this.registerHealth(runner);
    }

    /**
     * Wraps the connection of a database when it is added, so every user of it (the stores of the jobs, flows, reports, content and messaging
     * plugins, the events transport) is seen, whenever they took the connection: the handle is looked up per session.
     */
    private watch(runner: QdMigrationRunner): void {
        runner.wrapConnection((connection) => ({
            ...connection,
            session: async (fn) => {
                const handle = this.healthHandles.get(runner.name);
                let opened = false;
                try {
                    return await connection.session((db) => {
                        opened = true;
                        handle?.ok();
                        return fn(db);
                    });
                } catch (err) {
                    if (!opened) handle?.failing(err);
                    throw err;
                }
            },
        }));
    }

    /** Takes the entries out of the health list (the plugin stops). */
    clearHealth(): void {
        for (const handle of this.healthHandles.values()) handle.unregister();
        this.healthHandles.clear();
    }

    /**
     * The migration runner of a database: one added in code, or a stored SQL connection opened now (on first call, then kept). No name: the
     * default SQL connection. Undefined for an unknown name; throws when the connection's driver cannot open it.
     */
    database(name?: string): QdMigrationRunner | undefined {
        const target = name ?? this.defaultName();
        if (!target) return undefined;
        return this.runners.get(target) ?? this.open(target);
    }

    /** The runners there are now: the ones added in code and the stored connections opened so far (see {@link sqlConnections} for all). */
    get databases(): QdMigrationRunner[] {
        return [...this.runners.values()];
    }

    setEventBus(eventBus: IQdEventBus | undefined): void {
        this.eventBus = eventBus;
    }

    setAuditStore(store: IQdAuditStore | undefined): void {
        this.auditStore = store;
    }

    /** Where the outboxes publish (`events.relay`: the server's bus, rejecting when the transport refuses). Set by the server when the plugin is mounted. */
    setEventRelay(relay: QdEventRelay | undefined): void {
        this.eventRelay = relay;
    }

    /** Where a refused or failed relay is reported. */
    setLogger(warn: ((message: string, error?: unknown) => void) | undefined): void {
        this.logWarn = warn;
    }

    /**
     * The event outbox of a database (contract section 7): `enqueue(session, type, data?, audience?, options?)` writes the event in
     * the caller's transaction and a relay publishes it afterwards, in order, from one copy at a time. The first call adds the
     * migration source `qd-events-outbox` to the database and starts the relay.
     */
    /** Whether this copy relays the event outboxes: null when there is none, else whether they all run (contract 29.1). */
    outboxRunning(): boolean | null {
        return this.outboxes.size ? [...this.outboxes.values()].every((o) => o.isRunning) : null;
    }

    outbox(name: string, options: QdEventOutboxOptions = {}): QdEventOutbox {
        const known = this.outboxes.get(name);
        if (known) return known;
        const runner = this.database(name);
        if (!runner) throw new QdMigrationError(`unknown database: ${name}`, 404);
        const outbox = new QdEventOutbox(name, runner, () => this.eventRelay, { onError: (message, error) => this.logWarn?.(message, error), ...options });
        this.outboxes.set(name, outbox);
        outbox.start();
        return outbox;
    }

    /** Stops the relays (the server is shutting down). */
    dispose(): void {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        this.clearHealth();
        for (const outbox of this.outboxes.values()) outbox.stop();
        for (const name of [...this.opened.keys()]) void this.closeOpened(name);
    }

    /** Every SQL connection: the opened ones with their migration counts, the others by name only. */
    async overview(): Promise<QdDatabaseSummary[]> {
        return Promise.all(
            this.sqlConnections().map(async (c) => {
                const runner = this.runners.get(c.name);
                return runner ? this.summary(runner) : ({ name: c.name, dialect: c.dialect, sources: [], applied: 0, pending: 0, problems: 0, opened: false } as QdDatabaseSummary);
            }),
        );
    }

    /** A database's stats: size, connections, load counters, largest tables. */
    stats(name: string): Promise<QdDatabaseStats> {
        const db = this.database(name);
        if (!db) throw new QdMigrationError(`unknown database: ${name}`, 404);
        return collectDatabaseStats(db.name, db.connection);
    }

    /** One database of the list: migration counts, last run and size. */
    async summary(db: QdMigrationRunner): Promise<QdDatabaseSummary> {
        const base = {
            name: db.name,
            dialect: db.dialect,
            sources: db.sourceNames,
        };
        try {
            const { states, lastRun: last, more: sizeBytes } = await db.overview(databaseSizeOn);
            return {
                ...base,
                ...(sizeBytes !== undefined ? { sizeBytes } : {}),
                applied: states.filter((s) => s.status === 'applied').length,
                pending: states.filter((s) => s.status === 'pending' || s.status === 'failed').length,
                problems: states.filter((s) => s.status === 'changed' || s.status === 'missing' || s.status === 'failed').length,
                ...(last
                    ? {
                          lastRun: {
                              id: last.id,
                              direction: last.direction,
                              status: last.status,
                              startedAt: last.startedAt,
                              trigger: last.trigger,
                              ...(last.finishedAt ? { finishedAt: last.finishedAt } : {}),
                              ...(last.actor ? { actor: last.actor } : {}),
                              ...(last.error ? { error: last.error } : {}),
                          },
                      }
                    : {}),
            };
        } catch (err) {
            return {
                ...base,
                applied: 0,
                pending: 0,
                problems: 0,
                error: err instanceof Error ? err.message : String(err),
            };
        }
    }

    /** Runs up or down on a database, then publishes the event and writes the audit entry. */
    async run(name: string, direction: 'up' | 'down', options: QdMigrationRunOptions): Promise<QdMigrationRun> {
        const db = this.database(name);
        if (!db) throw new QdMigrationError(`unknown database: ${name}`, 404);
        const run = (direction === 'up' ? await db.up(options) : await db.down({ ...options, to: options.to! })) as QdMigrationRun;
        const summary = run.applied.map((a) => `${a.source}:${a.id}`).join(', ') || 'nothing to do';
        await this.eventBus?.publish(
            MIGRATION_RUN_EVENT,
            {
                database: name,
                run: run.id,
                direction,
                status: run.status,
                count: run.applied.length,
                ...(run.error ? { error: run.error } : {}),
            },
            { permission: 'databases:read' },
        );
        await this.auditStore
            ?.log({
                timestamp: Date.now(),
                event: `migrations.${direction}`,
                username: run.actor ?? run.trigger,
                ...(run.actor ? { actor: run.actor } : {}),
                target: `database:${name}`,
                details: run.status === 'failed' ? `${summary}; failed: ${run.error}` : summary,
                properties: {
                    run: run.id,
                    status: run.status,
                    trigger: run.trigger,
                    applied: run.applied.length,
                },
            })
            .catch(() => undefined);
        return run;
    }
}
