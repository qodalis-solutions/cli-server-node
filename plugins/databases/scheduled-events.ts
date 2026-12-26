import { randomUUID } from 'crypto';
import { MAX_DATABASE_SCHEDULED, qcliTableName, type CliScheduledAddResult, type CliScheduledClaim, type CliScheduledEvent, type CliScheduledLimits, type CliTableNameOptions, type ICliScheduledEventStore } from '@qodalis/cli-server-abstractions';
import type { CliSqlConnection, CliSqlDialect, CliSqlSession } from './connection';
import { columnExists, quoteIdent, quoteTable, tableExists } from './dialects';
import { isUniqueViolation } from './db-errors';
import { codeSource, type CliMigrationSource } from './sources';

/** The migration source of the scheduled events table (`qcli-events-scheduled`), for a database that is not the events database (RabbitMQ with `scheduleDatabase`). */
export const SCHEDULED_MIGRATION_SOURCE = 'qcli-events-scheduled';

export type ScheduledTableOptions = Pick<CliTableNameOptions, 'tablePrefix' | 'schema' | 'tables'>;

const TYPES: Record<CliSqlDialect, { key: string; short: string; long: string; time: string; int: string }> = {
    postgres: { key: 'varchar(64)', short: 'varchar(200)', long: 'text', time: 'varchar(30)', int: 'integer' },
    mysql: { key: 'varchar(64)', short: 'varchar(200)', long: 'longtext', time: 'varchar(30)', int: 'int' },
    mssql: { key: 'nvarchar(64)', short: 'nvarchar(200)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int' },
    sqlite: { key: 'TEXT', short: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER' },
};

/** Creates `QcliScheduledEvents` (when it is not there): the delayed events waiting for their time (contract 28.1). */
export async function createScheduledEventsTable(db: CliSqlSession, options: ScheduledTableOptions = {}): Promise<void> {
    const table = qcliTableName('ScheduledEvents', options);
    const d = db.dialect;
    const t = TYPES[d];
    const q = (name: string) => quoteIdent(d, name);
    if (await tableExists(db, table, options.schema)) {
        // A table made before `RequestedBy` (the owner of a row, for the per-caller cap) gets the column
        if (!(await columnExists(db, table, 'RequestedBy', options.schema))) await db.exec(`ALTER TABLE ${quoteTable(d, table, options.schema)} ADD ${d === 'mssql' || d === 'mysql' || d === 'postgres' || d === 'sqlite' ? '' : 'COLUMN '}${q('RequestedBy')} ${t.short} NULL`);
        return;
    }
    const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
    await db.exec(
        `CREATE TABLE ${quoteTable(d, table, options.schema)} (${[
            col('Id', t.short), col('Type', t.short), col('Source', t.short), col('DataJson', t.long), col('AudienceJson', t.long), col('CorrelationId', t.short, true), col('CausationId', t.short, true),
            col('Hops', t.int), col('NotBefore', t.time), col('RequestedAt', t.time), col('RequestedBy', t.short, true), col('ClaimToken', t.key, true), col('LeaseUntil', t.time, true), col('CreatedAt', t.time),
            `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${q('Id')})`,
        ].join(', ')})`,
    );
    await db.exec(`CREATE INDEX ${q(`IX_${table}_NotBefore`)} ON ${quoteTable(d, table, options.schema)} (${q('NotBefore')})`);
}

/** The table as a migration source of its own (a database that does not hold the events). */
export function scheduledEventsMigrations(options: ScheduledTableOptions = {}): CliMigrationSource {
    const table = qcliTableName('ScheduledEvents', options);
    return codeSource(SCHEDULED_MIGRATION_SOURCE, [
        {
            id: '1',
            name: 'scheduled events',
            up: (db) => createScheduledEventsTable(db, options),
            down: async (db) => {
                await db.exec(`DROP TABLE IF EXISTS ${quoteTable(db.dialect, table, options.schema)}`);
            },
        },
    ]);
}

type Row = Record<string, unknown>;
const num = (v: unknown): number => Number(v) || 0;
const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');
const IN_CHUNK = 400;
const chunks = <T>(list: T[], size: number): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
};

/**
 * The delayed events in a database (contract 28.1): any copy claims a due row with a conditional update (the claim lasts a minute, then another copy may
 * take it), publishes it as an ordinary event and deletes the row. Retention never touches the table. At most 100,000 rows.
 */
export class DatabaseScheduledEventStore implements ICliScheduledEventStore {
    readonly durable = true;
    readonly limit = MAX_DATABASE_SCHEDULED;
    private readonly table: string;
    private readonly schema?: string;

    /**
     * `ready` resolves once the table exists (the transport's migrations, or the runner of its own source). Given as a function it is called on every use, so one
     * that failed (a database that was down at start) is tried again instead of failing every later call until a restart.
     */
    constructor(
        private readonly connection: CliSqlConnection,
        options: ScheduledTableOptions,
        private readonly ready: Promise<void> | (() => Promise<void>) = Promise.resolve(),
        private readonly clock?: () => Date,
    ) {
        this.table = qcliTableName('ScheduledEvents', options);
        this.schema = options.schema;
    }

    private async session<T>(fn: (db: CliSqlSession, t: string, q: (n: string) => string) => Promise<T>): Promise<T> {
        await (typeof this.ready === 'function' ? this.ready() : this.ready);
        return this.connection.session((db) => fn(db, quoteTable(db.dialect, this.table, this.schema), (n) => quoteIdent(db.dialect, n)));
    }

    /**
     * The time every comparison uses (contract 30): the database's own current time, so copies whose clocks differ agree on what is due and on when a claim lapses.
     * A `clock` given to the store (tests) replaces it.
     */
    private async now(db: CliSqlSession): Promise<Date> {
        if (this.clock) return this.clock();
        const sql: Record<CliSqlDialect, string> = {
            postgres: `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t`,
            mysql: `SELECT DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.%fZ') AS t`,
            mssql: `SELECT FORMAT(SYSUTCDATETIME(), 'yyyy-MM-ddTHH:mm:ss.fffZ') AS t`,
            sqlite: `SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS t`,
        };
        const t = String((await db.query<Row>(sql[db.dialect]))[0]?.t ?? '');
        const parsed = Date.parse(t.replace(/(\.\d{3})\d*Z$/, '$1Z'));
        return Number.isNaN(parsed) ? new Date() : new Date(parsed);
    }

    private static page(dialect: CliSqlDialect, take: number, skip: number): { sql: string; params: number[] } {
        return dialect === 'mssql' ? { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', params: [skip, take] } : { sql: ' LIMIT ? OFFSET ?', params: [take, skip] };
    }

    private static eventOf(r: Row): CliScheduledEvent {
        const parse = <T>(text: unknown, fallback: T): T => {
            try {
                return JSON.parse(String(text)) as T;
            } catch {
                return fallback;
            }
        };
        return {
            id: String(r.Id),
            type: String(r.Type),
            source: String(r.Source),
            data: parse<Record<string, unknown>>(r.DataJson, {}),
            audience: parse<Record<string, unknown>>(r.AudienceJson, {}),
            hops: num(r.Hops),
            notBefore: String(r.NotBefore),
            requestedAt: String(r.RequestedAt),
            ...(r.RequestedBy ? { requestedBy: String(r.RequestedBy) } : {}),
            ...(r.CorrelationId ? { correlationId: String(r.CorrelationId) } : {}),
            ...(r.CausationId ? { causationId: String(r.CausationId) } : {}),
        };
    }

    /**
     * One conditional insert: the row goes in only while the table is under `maxRows` and the caller under `maxOwnerRows` (the counts are part of the
     * statement, so the caps hold without a count-then-insert gap). The same id answers `exists`.
     */
    async add(e: CliScheduledEvent, limits: CliScheduledLimits): Promise<CliScheduledAddResult> {
        return this.session(async (db, t, q) => {
            const has = async () => (await db.query<Row>(`SELECT ${q('Id')} FROM ${t} WHERE ${q('Id')} = ?`, [e.id])).length > 0;
            if (await has()) return 'exists';
            const columns = ['Id', 'Type', 'Source', 'DataJson', 'AudienceJson', 'CorrelationId', 'CausationId', 'Hops', 'NotBefore', 'RequestedAt', 'RequestedBy', 'CreatedAt'];
            // PostgreSQL cannot tell the type of a bare parameter in a SELECT list
            const text = (v: string) => (db.dialect === 'postgres' ? `CAST(${v} AS text)` : v);
            const place = columns.map((c) => (c === 'Hops' ? (db.dialect === 'postgres' ? 'CAST(? AS integer)' : '?') : text('?')));
            const owner = e.requestedBy ? ` AND (SELECT COUNT(*) FROM ${t} WHERE ${q('RequestedBy')} = ?) < ?` : '';
            const params: unknown[] = [e.id, e.type, e.source, JSON.stringify(e.data ?? {}), JSON.stringify(e.audience ?? {}), e.correlationId ?? null, e.causationId ?? null, e.hops, e.notBefore, e.requestedAt, e.requestedBy ?? null, (await this.now(db)).toISOString(), limits.maxRows, ...(e.requestedBy ? [e.requestedBy, limits.maxOwnerRows] : [])];
            const from = db.dialect === 'mysql' ? ' FROM DUAL' : '';
            try {
                await db.query(`INSERT INTO ${t} (${columns.map(q).join(', ')}) SELECT ${place.join(', ')}${from} WHERE (SELECT COUNT(*) FROM ${t}) < ?${owner}`, params);
            } catch (err) {
                if (isUniqueViolation(err)) return 'exists';
                throw err;
            }
            if (await has()) return 'added';
            // Not stored: the table is full, or this caller holds too many
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t}`))[0]?.N);
            return total >= limits.maxRows ? 'full' : 'owner_full';
        });
    }

    async count(): Promise<number> {
        return this.session(async (db, t, q) => num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t}`))[0]?.N));
    }

    async get(id: string): Promise<CliScheduledEvent | undefined> {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t} WHERE ${q('Id')} = ?`, [id]);
            return rows[0] ? DatabaseScheduledEventStore.eventOf(rows[0]) : undefined;
        });
    }

    async countsByType(): Promise<Record<string, number>> {
        return this.session(async (db, t, q) => {
            const out: Record<string, number> = {};
            for (const r of await db.query<Row>(`SELECT ${q('Type')}, COUNT(*) AS ${q('N')} FROM ${t} GROUP BY ${q('Type')}`)) out[String(r.Type)] = num(r.N);
            return out;
        });
    }

    async list(options: { pattern?: string; skip: number; take: number }): Promise<{ items: CliScheduledEvent[]; total: number }> {
        return this.session(async (db, t, q) => {
            const p = options.pattern;
            // `*` is everything, `ns:*` a prefix (LIKE with the wildcards of the namespace escaped), anything else the exact type
            const where = !p || p === '*' ? { sql: '', params: [] as unknown[] } : p.endsWith(':*') ? { sql: ` WHERE ${q('Type')} LIKE ? ESCAPE '!'`, params: [`${p.slice(0, -1).replace(/[!%_]/g, (c) => `!${c}`)}%`] } : { sql: ` WHERE ${q('Type')} = ?`, params: [p] };
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t}${where.sql}`, where.params))[0]?.N);
            const page = DatabaseScheduledEventStore.page(db.dialect, options.take, options.skip);
            const rows = await db.query<Row>(`SELECT * FROM ${t}${where.sql} ORDER BY ${q('NotBefore')}, ${q('Id')}${page.sql}`, [...where.params, ...page.params]);
            return { items: rows.map(DatabaseScheduledEventStore.eventOf), total };
        });
    }

    async cancel(id: string): Promise<boolean> {
        return this.session(async (db, t, q) => {
            // Taken with a claim of its own, so a row that a copy is releasing is not cancelled (404: it goes out)
            const token = randomUUID();
            const nowDate = await this.now(db);
            const now = nowDate.toISOString();
            await db.query(`UPDATE ${t} SET ${q('ClaimToken')} = ?, ${q('LeaseUntil')} = ? WHERE ${q('Id')} = ? AND (${q('ClaimToken')} IS NULL OR ${q('LeaseUntil')} < ?)`, [token, new Date(nowDate.getTime() + 60_000).toISOString(), id, now]);
            const mine = await db.query<Row>(`SELECT ${q('Id')} FROM ${t} WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ?`, [id, token]);
            if (mine.length === 0) return false;
            await db.query(`DELETE FROM ${t} WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ?`, [id, token]);
            return true;
        });
    }

    /** `_now` is the calling copy's clock and is not used: the database's time decides what is due (contract 30). */
    async claimDue(_now: Date, limit: number, claimMs: number): Promise<CliScheduledClaim[]> {
        return this.session(async (db, t, q) => {
            const now = await this.now(db);
            const nowIso = now.toISOString();
            const token = randomUUID();
            const lease = new Date(now.getTime() + claimMs).toISOString();
            const due = `${q('NotBefore')} <= ? AND (${q('ClaimToken')} IS NULL OR ${q('LeaseUntil')} < ?)`;
            const page = DatabaseScheduledEventStore.page(db.dialect, limit, 0);
            const candidates = await db.query<Row>(`SELECT ${q('Id')} FROM ${t} WHERE ${due} ORDER BY ${q('NotBefore')}, ${q('Id')}${page.sql}`, [nowIso, nowIso, ...page.params]);
            if (candidates.length === 0) return [];
            const ids = candidates.map((r) => String(r.Id));
            for (const part of chunks(ids, IN_CHUNK)) {
                // One conditional update: a row another copy claimed meanwhile no longer matches
                await db.query(`UPDATE ${t} SET ${q('ClaimToken')} = ?, ${q('LeaseUntil')} = ? WHERE ${q('Id')} IN (${marks(part.length)}) AND ${due}`, [token, lease, ...part, nowIso, nowIso]);
            }
            const rows = await db.query<Row>(`SELECT * FROM ${t} WHERE ${q('ClaimToken')} = ? ORDER BY ${q('NotBefore')}, ${q('Id')}`, [token]);
            return rows.map((r) => ({ event: DatabaseScheduledEventStore.eventOf(r), token }));
        });
    }

    async complete(claim: CliScheduledClaim): Promise<void> {
        await this.session((db, t, q) => db.query(`DELETE FROM ${t} WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ?`, [claim.event.id, claim.token]));
    }

    async unclaim(claim: CliScheduledClaim): Promise<void> {
        await this.session((db, t, q) => db.query(`UPDATE ${t} SET ${q('ClaimToken')} = NULL, ${q('LeaseUntil')} = NULL WHERE ${q('Id')} = ? AND ${q('ClaimToken')} = ?`, [claim.event.id, claim.token]));
    }
}
