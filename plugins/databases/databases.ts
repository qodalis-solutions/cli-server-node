import type { CliEventRelay, ICliAuditStore, ICliEventBus } from '@qodalis/cli-server-abstractions';
import { CliEventOutbox, type CliEventOutboxOptions } from './outbox';
import { CliMigrationError, CliMigrationRunner, type CliMigrationRun, type CliMigrationRunOptions } from './runner';
import { collectDatabaseStats, databaseSizeOn, type CliDatabaseStats } from './stats';

/** A database in the list (`GET /api/v1/qcli/databases`). */
export interface CliDatabaseSummary {
    name: string;
    dialect: string;
    sources: string[];
    applied: number;
    pending: number;
    /** Migrations `changed`, `missing` or `failed`. */
    problems: number;
    lastRun?: Pick<CliMigrationRun, 'id' | 'direction' | 'status' | 'startedAt' | 'finishedAt' | 'actor' | 'trigger' | 'error'>;
    /** Its size in bytes, when the database tells. */
    sizeBytes?: number;
    /** Set when the database could not be read (down, wrong credentials). */
    error?: string;
}

/** The event published after every migration run (audience `databases:read`). */
export const MIGRATION_RUN_EVENT = 'databases:migration-run';

/** The registered databases: their stats, migrations and what happens around a run (event, audit entry). */
export class CliDatabases {
    private readonly runners = new Map<string, CliMigrationRunner>();
    private eventBus?: ICliEventBus;
    private auditStore?: ICliAuditStore;
    private eventRelay?: CliEventRelay;
    private readonly outboxes = new Map<string, CliEventOutbox>();
    private logWarn?: (message: string, error?: unknown) => void;

    add(runner: CliMigrationRunner): void {
        if (this.runners.has(runner.name)) throw new Error(`migration database already added: ${runner.name}`);
        this.runners.set(runner.name, runner);
    }

    database(name: string): CliMigrationRunner | undefined {
        return this.runners.get(name);
    }

    get databases(): CliMigrationRunner[] {
        return [...this.runners.values()];
    }

    setEventBus(eventBus: ICliEventBus | undefined): void {
        this.eventBus = eventBus;
    }

    setAuditStore(store: ICliAuditStore | undefined): void {
        this.auditStore = store;
    }

    /** Where the outboxes publish (`events.relay`: the server's bus, rejecting when the transport refuses). Set by the server when the plugin is mounted. */
    setEventRelay(relay: CliEventRelay | undefined): void {
        this.eventRelay = relay;
    }

    /** Where a refused or failed relay is reported. */
    setLogger(warn: ((message: string, error?: unknown) => void) | undefined): void {
        this.logWarn = warn;
    }

    /**
     * The event outbox of a database (contract section 7): `enqueue(session, type, data?, audience?, options?)` writes the event in
     * the caller's transaction and a relay publishes it afterwards, in order, from one copy at a time. The first call adds the
     * migration source `qcli-events-outbox` to the database and starts the relay.
     */
    /** Whether this copy relays the event outboxes: null when there is none, else whether they all run (contract 29.1). */
    outboxRunning(): boolean | null {
        return this.outboxes.size ? [...this.outboxes.values()].every((o) => o.isRunning) : null;
    }

    outbox(name: string, options: CliEventOutboxOptions = {}): CliEventOutbox {
        const known = this.outboxes.get(name);
        if (known) return known;
        const runner = this.database(name);
        if (!runner) throw new CliMigrationError(`unknown database: ${name}`, 404);
        const outbox = new CliEventOutbox(name, runner, () => this.eventRelay, { onError: (message, error) => this.logWarn?.(message, error), ...options });
        this.outboxes.set(name, outbox);
        outbox.start();
        return outbox;
    }

    /** Stops the relays (the server is shutting down). */
    dispose(): void {
        for (const outbox of this.outboxes.values()) outbox.stop();
    }

    async overview(): Promise<CliDatabaseSummary[]> {
        return Promise.all(this.databases.map((db) => this.summary(db)));
    }

    /** A database's stats: size, connections, load counters, largest tables. */
    stats(name: string): Promise<CliDatabaseStats> {
        const db = this.database(name);
        if (!db) throw new CliMigrationError(`unknown database: ${name}`, 404);
        return collectDatabaseStats(db.name, db.connection);
    }

    /** One database of the list: migration counts, last run and size. */
    async summary(db: CliMigrationRunner): Promise<CliDatabaseSummary> {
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
    async run(name: string, direction: 'up' | 'down', options: CliMigrationRunOptions): Promise<CliMigrationRun> {
        const db = this.database(name);
        if (!db) throw new CliMigrationError(`unknown database: ${name}`, 404);
        const run = (direction === 'up' ? await db.up(options) : await db.down({ ...options, to: options.to! })) as CliMigrationRun;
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
