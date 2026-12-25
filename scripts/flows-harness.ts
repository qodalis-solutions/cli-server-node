/**
 * A flows server on a SQLite file store that counts every statement, for the performance tests
 * (`src/__tests__/flows-performance.test.ts`) and the smoke measurement (`npm run smoke:flows`).
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Router } from 'express';
import { postgresConnection, sqliteConnection, type CliSqlConnection, type CliSqlSession } from '@qodalis/cli-server-plugin-databases';
import { DatabaseEventTransport, EVENTS_TABLES } from '../plugins/events-database/database-event-transport';
import { RabbitEventTransport, RETRY_SUFFIXES } from '../plugins/events-rabbitmq/rabbit-event-transport';
import { createCliServer, type CliServerResult } from '../src/create-cli-server';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../plugins/flows/index';

export interface Counter {
    statements: string[];
    /** Milliseconds spent per statement shape (the first 70 characters), for the smoke measurement. */
    timings: Map<string, { calls: number; ms: number }>;
    /** Statements sent by kind (SELECT, INSERT, ...), kept even when the texts are not (`keepStatements: false`). */
    kinds: Record<string, number>;
    reset(): void;
}

export function counting(inner: CliSqlConnection, keepStatements = true): { connection: CliSqlConnection } & Counter {
    const statements: string[] = [];
    const kinds: Record<string, number> = {};
    const count = (sql: string): void => {
        const k = sql.trim().split(/\s+/)[0].toUpperCase();
        kinds[k] = (kinds[k] ?? 0) + 1;
        if (keepStatements) statements.push(sql);
    };
    const timings = new Map<string, { calls: number; ms: number }>();
    const timed = async <T>(sql: string, run: () => Promise<T>): Promise<T> => {
        const start = process.hrtime.bigint();
        try {
            return await run();
        } finally {
            const key = sql.replace(/\s+/g, ' ').trim().slice(0, 70);
            const entry = timings.get(key) ?? { calls: 0, ms: 0 };
            entry.calls++;
            entry.ms += Number(process.hrtime.bigint() - start) / 1e6;
            timings.set(key, entry);
        }
    };
    const wrap = (session: CliSqlSession): CliSqlSession => ({
        dialect: session.dialect,
        query: async (sql, params) => (count(sql), timed(sql, () => session.query(sql, params))),
        exec: async (script) => (count(script), session.exec(script)),
    });
    return {
        connection: { dialect: inner.dialect, database: inner.database, session: (fn) => inner.session((s) => fn(wrap(s))) },
        statements,
        timings,
        kinds,
        reset: () => {
            statements.splice(0, statements.length);
            timings.clear();
            for (const k of Object.keys(kinds)) delete kinds[k];
        },
    };
}

export interface FlowsRig extends Counter {
    cli: CliServerResult;
    flows: CliFlowsPluginResult;
    dir: string;
    publish(name: string, definition: object, enable?: boolean): Promise<{ id: string }>;
    /** Resolves when no run is queued, running or waiting; rejects after `timeoutMs`. */
    idle(timeoutMs?: number): Promise<void>;
    /** Resolves when every group of the events transport delivered what it was given (a database transport's backlog; memory: at once). */
    drain(timeoutMs?: number): Promise<void>;
    /** The statements the events transport sent (database transport only). */
    eventKinds: Record<string, number>;
    close(): Promise<void>;
}

export interface RigEvents {
    /** The events transport: `memory` (default) or `database` on its own SQLite file or PostgreSQL (`url`). */
    transport?: 'memory' | 'database' | 'rabbitmq';
    dialect?: 'sqlite' | 'postgres';
    url?: string;
    /** RabbitMQ: the broker url (QCLI_TEST_RABBITMQ). */
    brokerUrl?: string;
    /** The database transport's batch window in ms (default 20, the contract's). */
    batchWindowMs?: number;
}

export async function startFlowsRig(options: { maxParallelRuns?: number; workerIntervalMs?: number; keepStatements?: boolean; configure?: (b: CliFlowsBuilder) => void; events?: RigEvents } = {}): Promise<FlowsRig> {
    const dir = mkdtempSync(join(tmpdir(), 'flows-rig-'));
    const db = new Database(join(dir, 'flows.db'));
    db.pragma('journal_mode = WAL');
    const rec = counting(sqliteConnection(db), options.keepStatements ?? true);
    const cli = createCliServer({ allowAnonymousAdmin: true });
    // The events transport: memory, or a database of its own (its statements are counted apart from the flows')
    const eventCounter = counting(sqliteConnection(new Database(':memory:')), false);
    let closeEvents: () => Promise<void> = async () => undefined;
    if (options.events?.transport === 'database') {
        let inner: CliSqlConnection;
        let prefix = 'Qcli';
        if (options.events.dialect === 'postgres') {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const { Pool } = require('pg') as typeof import('pg');
            const pool = new Pool({ connectionString: options.events.url, max: 10 });
            prefix = `S${Math.random().toString(36).slice(2, 8)}`;
            inner = postgresConnection(pool as never);
            closeEvents = async () => {
                for (const table of [...EVENTS_TABLES].reverse().concat(['MigrationRuns', 'Migrations'] as never)) await pool.query(`DROP TABLE IF EXISTS "${prefix}${table}"`);
                await pool.end();
            };
        } else {
            const events = new Database(join(dir, 'events.db'));
            events.pragma('journal_mode = WAL');
            inner = sqliteConnection(events);
            closeEvents = async () => void events.close();
        }
        const counted = counting(inner, false);
        Object.assign(eventCounter, { kinds: counted.kinds });
        const transport = new DatabaseEventTransport({ connection: counted.connection, tablePrefix: prefix, ...(options.events.batchWindowMs !== undefined ? { batchWindowMs: options.events.batchWindowMs } : {}) });
        await transport.ready();
        cli.mountPlugin({ prefix: '/events-database', router: Router(), eventTransport: transport } as never);
        await cli.startEvents();
    }
    if (options.events?.transport === 'rabbitmq') {
        const exchange = `smoke${Math.random().toString(36).slice(2, 8)}`;
        const transport = new RabbitEventTransport({ url: options.events.brokerUrl!, secret: 'smoke-secret-that-is-at-least-32-characters', exchange });
        cli.mountPlugin({ prefix: '/events-rabbitmq', router: Router(), eventTransport: transport } as never);
        await cli.startEvents();
        closeEvents = async () => {
            const groups = (await transport.stats().catch(() => ({ groups: [] as Array<{ group: string }> }))).groups.map((g) => g.group);
            await cli.eventBus.stop().catch(() => undefined);
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const amqp = require('amqplib') as typeof import('amqplib');
            const connection = await amqp.connect(options.events!.brokerUrl!);
            const channel = await connection.createChannel();
            for (const g of groups) for (const q of [`${exchange}.${g}`, `${exchange}.${g}.dead`, ...RETRY_SUFFIXES.map((s) => `${exchange}.${g}.retry.${s}`)]) await channel.deleteQueue(q).catch(() => undefined);
            await connection.close();
            const again = await amqp.connect(options.events!.brokerUrl!);
            await (await again.createChannel()).deleteExchange(exchange).catch(() => undefined);
            await again.close();
        };
    }
    const b = new CliFlowsBuilder()
        .useConnection(rec.connection)
        .setConsoleDir(false)
        // As the demo does: published events have their declarations (a flow triggered by a scoped type must hold its permission)
        .setEventCatalog(() => cli.builder.pluginServices.get('events.catalog'))
        .setNotifications(() => cli.notifications)
        .setSettings(() => ({ maxParallelRuns: options.maxParallelRuns ?? 10, workerIntervalMs: options.workerIntervalMs ?? 200 }));
    options.configure?.(b);
    const flows = b.build();
    cli.mountPlugin(flows);
    await flows.ready;
    const rig: FlowsRig = {
        cli,
        flows,
        dir,
        statements: rec.statements,
        timings: rec.timings,
        kinds: rec.kinds,
        eventKinds: eventCounter.kinds,
        reset: rec.reset,
        async publish(name, definition, enable = true) {
            const flow = await flows.service.create(SYSTEM_CALLER, { name, definition });
            await flows.service.publish(SYSTEM_CALLER, flow.id, {});
            if (enable) {
                await flows.service.setEnabled(SYSTEM_CALLER, flow.id, true);
                const end = Date.now() + 5000;
                while (!flows.triggers.index.get(flow.id) && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
            }
            return { id: flow.id };
        },
        async idle(timeoutMs = 120_000) {
            const end = Date.now() + timeoutMs;
            for (;;) {
                await flows.triggers.flush();
                // Counted on the raw database: the listing of runs by status is itself a query worth measuring, not one to poll with
                const open = (db.prepare("SELECT COUNT(*) AS n FROM \"QcliFlowRuns\" WHERE \"Status\" IN ('queued', 'running')").get() as { n: number }).n;
                // Over a database transport the events a group still has to deliver (the triggers of runs not started yet) count as open work
                const undelivered = options.events?.transport && options.events.transport !== 'memory' ? (await cli.eventBus.transportStats()).groups.filter((g) => g.group === 'flows.triggers').reduce((n, g) => n + g.pending + g.inFlight, 0) : 0;
                if (open === 0 && flows.triggers.queuedStarts === 0 && undelivered === 0) return;
                if (Date.now() > end) throw new Error(`still ${open} open runs`);
                await new Promise((r) => setTimeout(r, 250));
            }
        },
        async drain(timeoutMs = 600_000) {
            const end = Date.now() + timeoutMs;
            for (;;) {
                const backlog = (await cli.eventBus.transportStats()).groups.reduce((n, g) => n + g.pending + g.inFlight, 0);
                if (backlog === 0) return;
                if (Date.now() > end) throw new Error(`still ${backlog} undelivered events`);
                await new Promise((r) => setTimeout(r, 100));
            }
        },
        async close() {
            await flows.dispose();
            await (cli.eventBus as unknown as { stop?(): Promise<void> }).stop?.();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            await closeEvents();
            db.close();
            rmSync(dir, { recursive: true, force: true });
        },
    };
    return rig;
}
