import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { CliDataExplorerRequest, DataExplorerCaller, DataExplorerResult, ICliDataExplorerService } from '@qodalis/cli-server-abstractions';
import { CliDatabasesBuilder, mysqlConnection, postgresConnection, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { CliReportsBuilder, REPORTS_TABLES, type CliReportsPluginResult, type ReportDefinition, type ReportsJobScheduler, type ReportsMessaging } from '../../../plugins/reports/index';
import { createCliServer, type CliServerResult } from '../../create-cli-server';

export const ADMIN = '/api/v1/qcli/reports';
export const FILES = '/api/qcli/reports/files';
export const MCP = '/api/qcli/mcp';

/** Memory and SQLite always; PostgreSQL and MySQL when `REPORTS_TEST_PG` / `REPORTS_TEST_MYSQL` hold a connection string. */
export const STORES = ['memory', 'sqlite', ...(process.env.REPORTS_TEST_PG ? (['postgres'] as const) : []), ...(process.env.REPORTS_TEST_MYSQL ? (['mysql'] as const) : [])] as ReadonlyArray<'memory' | 'sqlite' | 'postgres' | 'mysql'>;
export type StoreKind = 'memory' | 'sqlite' | 'postgres' | 'mysql';

/** A data explorer service of the test: two sources, `secret` needs `data:secret`; every query is recorded and answered by `answer`. */
export class FakeExplorer implements ICliDataExplorerService {
    readonly calls: CliDataExplorerRequest[] = [];
    answer: (request: CliDataExplorerRequest) => Partial<DataExplorerResult> = () => ({ columns: ['day', 'amount'], rows: [['2026-12-14T10:00:00Z', 10], ['2026-12-15T10:00:00Z', 5]] });
    sources() {
        return [
            { name: 'main', language: 'sql' as const, dialect: 'sqlite' as const, readOnly: true, description: '' },
            { name: 'secret', language: 'sql' as const, dialect: 'postgres' as const, readOnly: true, description: '' },
            { name: 'cache', language: 'redis' as never, readOnly: true, description: '' },
        ];
    }
    async schema(name: string) {
        return { source: name, tables: [{ name: 'orders', type: 'table', columns: [{ name: 'id', type: 'integer', nullable: false, primaryKey: true }, { name: 'total', type: 'numeric', nullable: false, primaryKey: false }, { name: 'created_at', type: 'timestamp with time zone', nullable: false, primaryKey: false }] }] };
    }
    async execute(request: CliDataExplorerRequest): Promise<DataExplorerResult> {
        this.calls.push(request);
        const part = this.answer(request);
        const rows = part.rows ?? [];
        return { success: true, source: request.source, language: 'sql', defaultOutputFormat: 'table', executionTime: 1, columns: null, rows, rowCount: rows.length, truncated: false, error: null, ...part };
    }
    canQuery(caller: DataExplorerCaller, source: string): boolean {
        if (!caller.hasPermission) return true;
        return caller.hasPermission('data:query') && (source !== 'secret' || caller.hasPermission('data:secret'));
    }
}

export interface FakeJob {
    id: string;
    options: Record<string, any>;
    job: { executeAsync(context: any): Promise<void> };
    paused: boolean;
}

/** A job scheduler of the test: registered jobs are kept and can be run by hand. */
export class FakeScheduler implements ReportsJobScheduler {
    readonly jobs = new Map<string, FakeJob>();
    readonly updates: Array<[string, Record<string, unknown>]> = [];
    register(job: FakeJob['job'], options: Record<string, any>): string {
        if (this.jobs.has(options.id)) throw new Error(`job ${options.id} exists`);
        this.jobs.set(options.id, { id: options.id, options, job, paused: options.enabled === false });
        return options.id;
    }
    unregister(id: string) {
        return this.jobs.delete(id);
    }
    async updateOptionsAsync(id: string, updates: Record<string, unknown>) {
        this.updates.push([id, updates]);
        Object.assign(this.jobs.get(id)!.options, updates);
    }
    async pauseAsync(id: string) {
        this.jobs.get(id)!.paused = true;
    }
    async resumeAsync(id: string) {
        this.jobs.get(id)!.paused = false;
    }
    /** The runs `triggerAsync` started, to wait for. */
    readonly triggered: Array<Promise<unknown>> = [];
    triggerError?: { code: string };
    async triggerAsync(id: string) {
        if (this.triggerError) throw Object.assign(new Error(this.triggerError.code), this.triggerError);
        if (!this.jobs.has(id)) throw Object.assign(new Error('Job not found'), { code: 'JOB_NOT_FOUND' });
        this.triggered.push(this.run(id).catch(() => undefined));
        return { queued: false };
    }
    async run(id: string): Promise<Record<string, unknown>> {
        const properties: Record<string, unknown> = {};
        await this.jobs.get(id)!.job.executeAsync({ properties, logger: { info: () => undefined } });
        return properties;
    }
}

export const sampleReport = (over: Partial<ReportDefinition> & Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'sales',
    title: 'Sales',
    category: 'Finance',
    parameters: [{ key: 'range', label: 'Range', type: 'dateRange', default: 'last-30-days' }],
    datasets: [{ id: 'daily', source: { provider: 'data-explorer', source: 'main', query: 'select day, amount from sales where day >= @range_from and day < @range_to' }, columns: [{ key: 'day', type: 'datetime', label: 'Day' }, { key: 'amount', type: 'number', label: 'Amount' }] }],
    blocks: [
        { id: 'total', type: 'stat', dataset: 'daily', value: 'amount', aggregate: 'sum', title: 'Total' },
        { id: 'trend', type: 'chart', dataset: 'daily', title: 'Trend', chart: { kind: 'bar', x: 'day', bucket: 'day', series: [{ column: 'amount' }] } },
        { id: 'rows', type: 'table', dataset: 'daily' },
    ],
    ...over,
});

export interface Harness {
    cli: CliServerResult;
    plugin: CliReportsPluginResult;
    explorer: FakeExplorer;
    scheduler?: FakeScheduler;
    clock: { now: Date };
    audit: Array<Record<string, any>>;
    dir: string;
    db?: Database.Database;
    dispose(): Promise<void>;
}

export interface HarnessOptions {
    configure?: (builder: CliReportsBuilder, h: { explorer: FakeExplorer; dir: string }) => void;
    server?: Parameters<typeof createCliServer>[0];
    scheduler?: boolean;
    messaging?: ReportsMessaging;
    noExplorer?: boolean;
    settings?: { maxRows?: number; timeoutSeconds?: number; runRetentionDays?: number };
}

/** A server with the reports plugin on the store of `kind`, a fake data explorer, a controllable clock and a recording audit. */
export async function startReports(kind: StoreKind = 'memory', options: HarnessOptions = {}): Promise<Harness> {
    const cli = createCliServer(options.server ?? {});
    const clock = { now: new Date('2026-12-19T10:30:00.000Z') };
    const audit: Array<Record<string, any>> = [];
    const explorer = new FakeExplorer();
    const dir = mkdtempSync(join(tmpdir(), 'qcli-reports-'));
    const scheduler = options.scheduler ? new FakeScheduler() : undefined;
    const builder = new CliReportsBuilder()
        .setClock(() => clock.now)
        .setAudit(async (entry) => {
            audit.push(entry);
        })
        .filesDir(join(dir, 'files'))
        .linkSecret('test-secret')
        .setConsoleDir(false)
        .useSettings(() => ({ maxRows: 50_000, timeoutSeconds: 60, runRetentionDays: 30, ...options.settings }));
    if (!options.noExplorer) builder.useDataExplorer(explorer);
    if (scheduler) builder.useJobs(scheduler);
    if (options.messaging) builder.useMessaging(options.messaging);
    let db: Database.Database | undefined;
    let closeRemote: (() => Promise<void>) | undefined;
    if (kind === 'postgres' || kind === 'mysql') {
        const tablePrefix = `T${Math.random().toString(36).slice(2, 10)}`;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const driver = kind === 'postgres' ? require('pg') : require('mysql2/promise');
        const pool = kind === 'postgres' ? new driver.Pool({ connectionString: process.env.REPORTS_TEST_PG, max: 4 }) : driver.createPool({ uri: process.env.REPORTS_TEST_MYSQL, connectionLimit: 4 });
        builder.useConnection(kind === 'postgres' ? postgresConnection(pool) : mysqlConnection(pool), { tablePrefix });
        closeRemote = async () => {
            const quote = (n: string) => (kind === 'postgres' ? `"${n}"` : `\`${n}\``);
            for (const base of [...REPORTS_TABLES].reverse().concat(['Migrations', 'MigrationRuns'] as any)) await pool.query(`DROP TABLE IF EXISTS ${quote(`${tablePrefix}${base}`)}`);
            await pool.end();
        };
    }
    if (kind === 'sqlite') {
        db = new Database(':memory:');
        builder.useDatabase(new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build(), 'main');
    }
    options.configure?.(builder, { explorer, dir });
    const plugin = builder.build();
    await plugin.ready;
    cli.mountPlugin(plugin);
    return {
        cli,
        plugin,
        explorer,
        scheduler,
        clock,
        audit,
        dir,
        db,
        async dispose() {
            plugin.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            db?.close();
            await closeRemote?.();
            rmSync(dir, { recursive: true, force: true });
        },
    };
}
