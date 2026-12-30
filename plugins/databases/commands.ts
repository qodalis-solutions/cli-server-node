import {
    CliCommandParameterDescriptor,
    CliCommandProcessor,
    CliProcessCommand,
    col,
    getQdCaller,
    getPositionalText,
    ICliCommandProcessor,
    type CliOutputTone,
    type ICliOutput,
} from '@qodalis/server-abstractions';
import { QdMigrationError, type QdMigrationRun } from './runner';
import type { QdDatabases } from './databases';
import { DatabasesPermissions } from './controller';

const toParam = new CliCommandParameterDescriptor('to', 'Migration to stop at (id or source:id; down: base for everything)', false, 'string');
const dryRunParam = new CliCommandParameterDescriptor('dry-run', 'Show the SQL instead of running it', false, 'boolean');
const forceParam = new CliCommandParameterDescriptor('force', 'Run although migrations changed or went missing', false, 'boolean');
const yesParam = new CliCommandParameterDescriptor('yes', 'Roll back without asking', false, 'boolean');

function databaseOf(databases: QdDatabases, command: CliProcessCommand): string {
    const name = getPositionalText(command) || databases.defaultName() || '';
    if (!name) throw new QdMigrationError(`name the database: ${databases.sqlConnections().map((d) => d.name).join(', ')}`, 400);
    return name;
}

/** 1536 -> `1.5 KB`. */
export function formatBytes(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** Tones of a migration's status. */
const MIGRATION_TONES: Record<string, CliOutputTone> = { applied: 'success', pending: 'warning', changed: 'error', missing: 'error', failed: 'error' };
/** Tones of a run's status. */
const RUN_TONES: Record<string, CliOutputTone> = { succeeded: 'success', running: 'info', failed: 'error' };

/** A run: a success (or error) text with the count and status, a table Migration (code), Name, Took (duration), a callout danger with the error. */
function writeRun(out: ICliOutput, run: QdMigrationRun): number {
    const summary = `${run.direction === 'up' ? 'Applied' : 'Rolled back'} ${run.applied.length} migration(s) (${run.status})`;
    if (run.status === 'failed') out.error(summary);
    else out.success(summary);
    if (run.applied.length) {
        out.table(
            run.applied.map((a) => [`${a.source}:${a.id}`, a.name, a.durationMs]),
            [col.code('Migration'), col.text('Name'), col.duration('Took')],
        );
    }
    if (run.error) out.callout('danger', run.error, { title: 'Failed' });
    return run.status === 'failed' ? 1 : 0;
}

const errorText = (err: unknown) => `Error: ${err instanceof Error ? err.message : String(err)}`;

/** An error as one error text (exit code 1). */
function writeError(out: ICliOutput, err: unknown): number {
    out.error(typeof err === 'string' ? err : errorText(err));
    return 1;
}

const limitParam = new CliCommandParameterDescriptor('limit', 'How many runs to show (1-100, default 20)', false, 'number', ['n'], 20);
const jsonParam = new CliCommandParameterDescriptor('json', 'Print the runs as JSON', false, 'boolean');

/** `--limit` / `-n`: a whole number from 1 to `max`; `fallback` when not given; an error text when invalid. */
export function limitOf(command: CliProcessCommand, fallback: number, max: number): number | string {
    const raw = command.args?.limit ?? command.args?.n;
    if (raw === undefined || raw === null || raw === true) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > max) return `Error: --limit must be a whole number from 1 to ${max}`;
    return n;
}

/** `2026-11-25T10:04:05.123Z` -> `2026-11-25 10:04:05`. */
function shortTime(iso?: string): string {
    return iso ? iso.replace('T', ' ').replace(/\.\d+Z$|Z$/, '') : '';
}

/** One run as a line of `databases runs`: time, direction, status, count, trigger/actor, error. */
export function formatRunLine(run: QdMigrationRun): string {
    const who = run.actor ? `${run.trigger} (${run.actor})` : run.trigger;
    const columns = [shortTime(run.startedAt).padEnd(19), run.direction.padEnd(4), run.status.padEnd(9), String(run.applied.length).padStart(5), who];
    return [columns.join(' '), run.target ? `to ${run.target}` : '', run.error ?? ''].filter(Boolean).join('  ');
}

class DatabasesListProcessor extends CliCommandProcessor {
    command = 'list';
    readOnly = true;
    description = 'Lists the databases: size, applied and pending migrations';
    requiredPermissions = [DatabasesPermissions.Read];

    constructor(private readonly databases: QdDatabases) {
        super();
    }

    /**
     * Output v2: a table Name, Dialect, Size (bytes), Applied, Pending, Problems (numbers), Error; each row opens
     * `databases stats <name>`; an action Apply <name> per database with pending migrations.
     */
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<void> {
        const databases = await this.databases.overview();
        if (databases.length === 0) return out.info('No databases registered.');
        out.table(
            databases.map((d) => [d.name, d.dialect, d.sizeBytes ?? null, d.error ? null : d.applied, d.error ? null : d.pending, d.error ? null : d.problems, d.error ?? '']),
            [col.text('Name'), col.text('Dialect'), col.bytes('Size'), col.number('Applied'), col.number('Pending'), col.number('Problems'), col.text('Error')],
            { rowCommand: databases.map((d) => `databases stats ${d.name}`) },
        );
        const pending = databases.filter((d) => !d.error && d.pending > 0);
        if (pending.length) out.actions(pending.map((d) => ({ label: `Apply ${d.name}`, command: `databases up ${d.name}` })));
    }
}

class DatabasesStatsProcessor extends CliCommandProcessor {
    command = 'stats';
    readOnly = true;
    description = 'Shows the size, connections, load counters and largest tables of a database';
    acceptsValue = true;
    requiredPermissions = [DatabasesPermissions.Read];
    examples = [{ command: 'databases stats main', description: 'Stats of the database main' }];

    constructor(private readonly databases: QdDatabases) {
        super();
    }

    /**
     * Output v2: a heading (name, dialect, server version), a typed key-value Uptime (duration), Size, Data, Indexes,
     * Log (bytes), Connections, Counters, Cache hits; a table Table, Size (bytes), Rows (number) under a heading
     * Largest tables; a callout warning listing the metrics that were unavailable.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const s = await this.databases.stats(databaseOf(this.databases, command));
            out.heading(`${s.name} (${s.dialect})${s.server?.version ? `  ${s.server.version}` : ''}`, { icon: 'db' });
            const entries: Array<{ key: string; value: unknown; type?: 'duration' | 'bytes' }> = [];
            if (s.server?.uptimeSeconds !== undefined) entries.push({ key: 'Uptime', value: Math.floor(s.server.uptimeSeconds) * 1000, type: 'duration' });
            if (s.size?.bytes !== undefined) entries.push({ key: 'Size', value: s.size.bytes, type: 'bytes' });
            if (s.size?.dataBytes !== undefined) entries.push({ key: 'Data', value: s.size.dataBytes, type: 'bytes' });
            if (s.size?.indexBytes !== undefined) entries.push({ key: 'Indexes', value: s.size.indexBytes, type: 'bytes' });
            if (s.size?.logBytes !== undefined) entries.push({ key: 'Log', value: s.size.logBytes, type: 'bytes' });
            if (s.connections) {
                const c = s.connections;
                entries.push({ key: 'Connections', value: `${c.active ?? '?'} active, ${c.open ?? '?'} open${c.max !== undefined ? ` of ${c.max}` : ''}` });
            }
            if (s.counters) {
                const counters = Object.entries(s.counters).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} ${v}`);
                if (counters.length) entries.push({ key: 'Counters', value: `${counters.join(', ')}${s.countersScope === 'server' ? ' (server)' : ''}` });
            }
            if (s.cacheHitRatio !== undefined) entries.push({ key: 'Cache hits', value: `${(s.cacheHitRatio * 100).toFixed(1)}%` });
            if (entries.length) out.keyValue(entries);
            if (s.tables?.length) {
                out.heading('Largest tables', { level: 2 });
                out.table(
                    s.tables.map((t) => [t.schema ? `${t.schema}.${t.name}` : t.name, t.bytes ?? null, t.rows ?? null]),
                    [col.text('Table'), col.bytes('Size'), col.number('Rows')],
                );
            }
            if (s.unavailable.length) out.callout('warning', s.unavailable.map((u) => `${u.metric}: ${u.error}`).join('\n'), { title: 'Unavailable' });
            return 0;
        } catch (err) {
            return writeError(out, err);
        }
    }
}

class MigrationsStatusProcessor extends CliCommandProcessor {
    command = 'migrations';
    readOnly = true;
    description = 'Shows the migrations of a database and their status';
    acceptsValue = true;
    requiredPermissions = [DatabasesPermissions.Read];
    examples = [{ command: 'databases migrations main', description: 'Migrations of the database main' }];

    constructor(private readonly databases: QdDatabases) {
        super();
    }

    /** Output v2: a heading (name, dialect), a table Status (status), Migration (code), Name, Applied (datetime); action Apply when some are pending. */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const db = this.databases.database(databaseOf(this.databases, command));
            if (!db) return writeError(out, 'Error: unknown database');
            const states = await db.status();
            if (states.length === 0) {
                out.info(`${db.name}: no migrations`);
                return 0;
            }
            out.heading(`${db.name} (${db.dialect})`, { icon: 'db' });
            out.table(
                states.map((s) => [s.status, `${s.source}:${s.id}`, s.name, s.appliedAt ?? null]),
                [col.status('Status', MIGRATION_TONES), col.code('Migration'), col.text('Name'), col.datetime('Applied')],
            );
            if (states.some((s) => s.status === 'pending')) out.actions([{ label: 'Apply', command: `databases up ${db.name}` }]);
            return 0;
        } catch (err) {
            return writeError(out, err);
        }
    }
}

class MigrationsRunProcessor extends CliCommandProcessor {
    acceptsValue = true;
    requiredPermissions = [DatabasesPermissions.Migrate];
    parameters = [toParam, dryRunParam, forceParam];

    constructor(
        private readonly databases: QdDatabases,
        readonly direction: 'up' | 'down',
    ) {
        super();
        this.destructive = true;
        this.command = direction;
        if (direction === 'down') this.parameters = [toParam, dryRunParam, forceParam, yesParam];
        this.description = direction === 'up' ? 'Applies the pending migrations of a database' : 'Rolls back migrations of a database to --to';
        this.examples =
            direction === 'up'
                ? [
                      { command: 'databases up main', description: 'Apply every pending migration' },
                      { command: 'databases up main --dry-run', description: 'Show the SQL first' },
                  ]
                : [{ command: 'databases down main --to 0003 --yes', description: 'Roll back what came after 0003 (without --yes it asks)' }];
    }

    command: string;
    description: string;

    /**
     * Output v2: `--dry-run` a code block (sql, title SQL); `down` first asks `Roll back <db> to <to>?` (flag `yes`);
     * the run as {@link writeRun} writes it.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const name = databaseOf(this.databases, command);
            const to = command.args?.to !== undefined ? String(command.args.to) : undefined;
            if (this.direction === 'down' && !to) return writeError(out, 'Error: --to is required to roll back (an id, or base for everything)');
            if (command.args?.['dry-run']) {
                const db = this.databases.database(name);
                if (!db) return writeError(out, `Error: unknown database: ${name}`);
                const result = (this.direction === 'up' ? await db.up({ to, dryRun: true }) : await db.down({ to: to!, dryRun: true })) as { sql: string };
                if (result.sql) out.code(result.sql, { language: 'sql', title: 'SQL' });
                else out.info('Nothing to run.');
                return 0;
            }
            if (this.direction === 'down' && !(await out.confirm(`Roll back ${name} to ${to}?`, { flag: 'yes' }))) {
                out.info('Nothing rolled back.');
                return 0;
            }
            // The signed-in user (protected servers): the run history and the audit say who ran it
            const actor = getQdCaller()?.userName;
            const run = await this.databases.run(name, this.direction, { to, force: command.args?.force === true, trigger: 'terminal', ...(actor ? { actor } : {}) });
            return writeRun(out, run);
        } catch (err) {
            return writeError(out, err);
        }
    }
}

class MigrationRunsProcessor extends CliCommandProcessor {
    command = 'runs';
    readOnly = true;
    description = 'Shows the migration run history of a database: time, direction, status, count, who ran it, error';
    acceptsValue = true;
    requiredPermissions = [DatabasesPermissions.Read];
    parameters = [limitParam, jsonParam];
    examples = [
        { command: 'databases runs main', description: 'The last 20 runs of the database main' },
        { command: 'databases runs main -n 5 --json', description: 'The last 5 runs as JSON' },
    ];

    constructor(private readonly databases: QdDatabases) {
        super();
    }

    /**
     * Output v2: a heading (name, dialect), a table Started (datetime), Direction, Status (status), Count (number),
     * Trigger, Target, Error.
     */
    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        try {
            const limit = limitOf(command, 20, 100);
            if (typeof limit === 'string') return writeError(out, limit);
            const name = databaseOf(this.databases, command);
            const db = this.databases.database(name);
            if (!db) return writeError(out, `Error: unknown database: ${name}`);
            const { items, total } = await db.runs(limit, 0);
            if (command.args?.json) {
                out.text(JSON.stringify({ database: db.name, items, total }, null, 2));
                return 0;
            }
            if (items.length === 0) {
                out.info(`${db.name}: no migration runs yet`);
                return 0;
            }
            out.heading(`${db.name} (${db.dialect}): ${items.length} of ${total} run(s)`, { icon: 'db' });
            out.table(
                items.map((r) => [r.startedAt, r.direction, r.status, r.applied.length, r.actor ? `${r.trigger} (${r.actor})` : r.trigger, r.target ?? '', r.error ?? '']),
                [col.datetime('Started'), col.text('Direction'), col.status('Status', RUN_TONES), col.number('Count'), col.text('Trigger'), col.text('Target'), col.text('Error')],
            );
            return 0;
        } catch (err) {
            return writeError(out, err);
        }
    }
}

/** `databases` (alias `db`): `list`, `stats <db>`, `migrations <db>`, `up <db>`, `down <db> --to <id>`, `runs <db>`. */
export class CliDatabasesCommandProcessor extends CliCommandProcessor {
    command = 'databases';
    aliases = ['db'];
    description = 'Databases: size, load, largest tables and migrations (status, apply, roll back)';
    module = 'databases';
    icon = '🗄️';
    requiredPermissions = [DatabasesPermissions.Read];
    processors: ICliCommandProcessor[];
    private readonly list: DatabasesListProcessor;

    constructor(databases: QdDatabases) {
        super();
        this.list = new DatabasesListProcessor(databases);
        this.processors = [
            this.list,
            new DatabasesStatsProcessor(databases),
            new MigrationsStatusProcessor(databases),
            new MigrationsRunProcessor(databases, 'up'),
            new MigrationsRunProcessor(databases, 'down'),
            new MigrationRunsProcessor(databases),
        ];
    }

    handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<void> {
        return this.list.handleOutputAsync(command, out);
    }
}
