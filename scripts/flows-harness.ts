/**
 * A flows server on a SQLite file store that counts every statement, for the performance tests
 * (`src/__tests__/flows-performance.test.ts`) and the smoke measurement (`npm run smoke:flows`).
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sqliteConnection, type CliSqlConnection, type CliSqlSession } from '@qodalis/cli-server-plugin-databases';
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
    close(): Promise<void>;
}

export async function startFlowsRig(options: { maxParallelRuns?: number; workerIntervalMs?: number; keepStatements?: boolean; configure?: (b: CliFlowsBuilder) => void } = {}): Promise<FlowsRig> {
    const dir = mkdtempSync(join(tmpdir(), 'flows-rig-'));
    const db = new Database(join(dir, 'flows.db'));
    db.pragma('journal_mode = WAL');
    const rec = counting(sqliteConnection(db), options.keepStatements ?? true);
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const b = new CliFlowsBuilder()
        .useConnection(rec.connection)
        .setConsoleDir(false)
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
                if (open === 0 && flows.triggers.queuedStarts === 0) return;
                if (Date.now() > end) throw new Error(`still ${open} open runs`);
                await new Promise((r) => setTimeout(r, 250));
            }
        },
        async close() {
            await flows.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            db.close();
            rmSync(dir, { recursive: true, force: true });
        },
    };
    return rig;
}
