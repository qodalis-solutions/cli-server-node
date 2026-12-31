import { randomUUID } from 'crypto';
import { qdTableName, type QdTableNameOptions, type PageRequest } from '@qodalis/server-abstractions';
import {
    QdMigrationRunner,
    codeSource,
    isUniqueViolation,
    quoteIdent,
    quoteTable,
    tableExists,
    type QdMigrationSource,
    type QdSqlConnection,
    type QdSqlDialect,
    type QdSqlSession,
} from '@qodalis/server-plugin-databases';
import { billableTokens, type AiApproval, type AiConversation, type AiEvent, type AiStoredMessage, type AiToolResult, type AiUsageRow } from './model';
import type { AiApprovalStore, AiConversationPatch, AiConversationStore, AiDecision, AiEventStore, AiMessageStore, AiStore, AiUsageStore, AiUsageTotals, Page } from './store';

/** The migration source of the ai tables (`qd-ai`). */
export const AI_MIGRATION_SOURCE = 'qd-ai';

/** Base names of the tables; the full name is the prefix (default `Qd`) + `Ai` + this: `QdAiConversations`, ... */
export const AI_TABLES = ['Conversations', 'Messages', 'Approvals', 'Events', 'Usage'] as const;
type TableBase = (typeof AI_TABLES)[number];

export interface AiTableOptions extends Pick<QdTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {}

interface Types {
    key: string;
    short: string;
    name: string;
    title: string;
    long: string;
    time: string;
    int: string;
    big: string;
    float: string;
}

const TYPES: Record<QdSqlDialect, Types> = {
    postgres: { key: 'varchar(64)', short: 'varchar(64)', name: 'varchar(200)', title: 'varchar(1200)', long: 'text', time: 'varchar(30)', int: 'integer', big: 'bigint', float: 'double precision' },
    mysql: { key: 'varchar(64)', short: 'varchar(64)', name: 'varchar(200)', title: 'varchar(1200)', long: 'longtext', time: 'varchar(30)', int: 'int', big: 'bigint', float: 'double' },
    mssql: { key: 'nvarchar(64)', short: 'nvarchar(64)', name: 'nvarchar(200)', title: 'nvarchar(1200)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int', big: 'bigint', float: 'float' },
    sqlite: { key: 'TEXT', short: 'TEXT', name: 'TEXT', title: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER', big: 'INTEGER', float: 'REAL' },
};

function tableNames(options: AiTableOptions): Record<TableBase, string> {
    return Object.fromEntries(AI_TABLES.map((base) => [base, qdTableName(`Ai${base}`, options)])) as Record<TableBase, string>;
}

/** True when the table has an index of this name. */
async function indexExists(db: QdSqlSession, table: string, index: string, schema?: string): Promise<boolean> {
    switch (db.dialect) {
        case 'postgres':
            return (await db.query('SELECT 1 FROM pg_indexes WHERE indexname = ? AND tablename = ? AND schemaname = COALESCE(?, current_schema())', [index, table, schema ?? null])).length > 0;
        case 'mysql':
            return (await db.query('SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?', [table, index])).length > 0;
        case 'mssql':
            return (
                (await db.query(
                    'SELECT 1 AS x FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE i.name = ? AND t.name = ? AND s.name = COALESCE(?, SCHEMA_NAME())',
                    [index, table, schema ?? null],
                )).length > 0
            );
        case 'sqlite':
            return (await db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name = ?", [index, table])).length > 0;
    }
}

/** The ai tables as migrations (source `qd-ai`: `1` the five tables). */
export function aiMigrations(options: AiTableOptions = {}): QdMigrationSource {
    const names = tableNames(options);
    const schema = options.schema;
    return codeSource(
        AI_MIGRATION_SOURCE,
        [
            {
                id: '1',
                name: 'ai tables',
                up: async (db) => {
                    const d = db.dialect;
                    const t = TYPES[d];
                    const q = (name: string) => quoteIdent(d, name);
                    const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                    // A table and its indexes one by one: a run that stopped halfway is completed by the next
                    const create = async (base: TableBase, columns: string[], primaryKey: string[], indexes: Array<[string, string[]]> = []) => {
                        const table = names[base];
                        if (!(await tableExists(db, table, schema))) {
                            await db.exec(`CREATE TABLE ${quoteTable(d, table, schema)} (${[...columns, `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${primaryKey.map(q).join(', ')})`].join(', ')})`);
                        }
                        for (const [name, on] of indexes) {
                            const index = `IX_${table}_${name}`;
                            if (!(await indexExists(db, table, index, schema))) await db.exec(`CREATE INDEX ${q(index)} ON ${quoteTable(d, table, schema)} (${on.map(q).join(', ')})`);
                        }
                    };
                    await create(
                        'Conversations',
                        [
                            col('Id', t.key), col('UserId', t.key), col('UserName', t.name), col('Title', t.title), col('Status', t.short), col('Auth', t.long), col('OwnerId', t.key, true), col('LeaseUntil', t.time, true),
                            col('ProviderType', t.short), col('Model', t.name), col('Grants', t.long), col('LoadedTools', t.long), col('Summary', t.long, true), col('SummaryUpTo', t.int, true), col('LastSeq', t.int),
                            col('InputTokens', t.big), col('OutputTokens', t.big), col('CacheReadTokens', t.big), col('CacheWriteTokens', t.big), col('CreatedAt', t.time), col('UpdatedAt', t.time),
                        ],
                        ['Id'],
                        [['UserId_UpdatedAt', ['UserId', 'UpdatedAt']], ['Status_LeaseUntil', ['Status', 'LeaseUntil']], ['UpdatedAt', ['UpdatedAt']]],
                    );
                    await create(
                        'Messages',
                        [col('ConversationId', t.key), col('Position', t.int), col('Id', t.key), col('Role', t.short), col('Parts', t.long), col('Result', t.long, true), col('ProviderData', t.long, true), col('Context', t.long, true), col('CreatedAt', t.time)],
                        ['ConversationId', 'Position'],
                        [['Id', ['Id']]],
                    );
                    await create(
                        'Approvals',
                        [
                            col('Id', t.key), col('ConversationId', t.key), col('CallId', t.name), col('Tool', t.name), col('Args', t.long), col('ArgsHash', t.short), col('Class', t.short), col('Preview', t.long, true), col('Status', t.short),
                            col('Scope', t.short, true), col('Reason', t.long, true), col('DecidedBy', t.key, true), col('DecidedAt', t.time, true), col('CreatedAt', t.time),
                        ],
                        ['Id'],
                        [['ConversationId_Status', ['ConversationId', 'Status']]],
                    );
                    await create('Events', [col('ConversationId', t.key), col('Seq', t.int), col('Type', t.short), col('Data', t.long), col('At', t.time)], ['ConversationId', 'Seq'], [['At', ['At']]]);
                    await create(
                        'Usage',
                        [
                            col('Id', t.key), col('UserId', t.key), col('ConversationId', t.key, true), col('Purpose', t.short), col('ProviderType', t.short), col('Model', t.name), col('Input', t.big), col('Output', t.big), col('CacheRead', t.big),
                            col('CacheWrite', t.big), col('Billable', t.big), col('Cost', t.float, true), col('Day', t.short), col('At', t.time),
                        ],
                        ['Id'],
                        [['UserId_At', ['UserId', 'At']], ['At', ['At']]],
                    );
                },
                down: async (db) => {
                    for (const base of [...AI_TABLES].reverse()) {
                        if (await tableExists(db, names[base], schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names[base], schema)}`);
                    }
                },
            },
        ],
        { tables: Object.values(names) },
    );
}

const TX: Record<QdSqlDialect, { begin: string; commit: string; rollback: string }> = {
    postgres: { begin: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mysql: { begin: 'START TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mssql: { begin: 'BEGIN TRANSACTION', commit: 'COMMIT TRANSACTION', rollback: 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION' },
    sqlite: { begin: 'BEGIN IMMEDIATE', commit: 'COMMIT', rollback: 'ROLLBACK' },
};

type Row = Record<string, unknown>;
interface Ctx {
    db: QdSqlSession;
    t: (base: TableBase) => string;
    q: (name: string) => string;
}

const str = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v));
const num = (v: unknown): number => Number(v) || 0;
const text = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));
const parse = <T>(v: unknown, fallback: T): T => {
    try {
        return v === null || v === undefined ? fallback : (JSON.parse(String(v)) as T);
    } catch {
        return fallback;
    }
};
const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');
/** `!` is the escape character in every dialect (a backslash is one in some and a literal in others); `[` too, for SQL Server. */
const likeEscape = (value: string) => value.replace(/[!%_[]/g, (c) => `!${c}`);
const chunks = <T>(list: T[], size = 400): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
};
const LIVE = ['running', 'waiting_approval', 'restarting'];
const INSERT_ATTEMPTS = 5;

export interface SqlAiStoreOptions extends AiTableOptions {
    connection: QdSqlConnection;
    /** The migration history tables when they are not named like the ai tables: the databases plugin's. */
    history?: AiTableOptions;
}

/**
 * The AI data in a database (PostgreSQL, MySQL, SQL Server, SQLite): `QdAiConversations` and its siblings, created by the migration source
 * `qd-ai` when the store is created. Dates are ISO 8601 UTC text, documents JSON text.
 */
export class SqlAiStore implements AiStore {
    readonly kind = 'sql' as const;
    readonly migrationSource: QdMigrationSource;
    private readonly names: Record<TableBase, string>;
    private readonly schema?: string;
    private readonly connection: QdSqlConnection;
    private readonly _ready: Promise<void>;

    constructor(options: SqlAiStoreOptions) {
        this.connection = options.connection;
        this.schema = options.schema;
        this.names = tableNames(options);
        this.migrationSource = aiMigrations(options);
        const history = options.history ?? options;
        const runner = new QdMigrationRunner('ai', { connection: options.connection, tablePrefix: history.tablePrefix, schema: history.schema, tables: history.tables }).addSource(this.migrationSource);
        this._ready = SqlAiStore.migrate(runner);
        this._ready.catch(() => undefined);
    }

    /** Runs the migrations; SQL Server may pick one of several starting copies as the victim of a deadlock, the steps are idempotent so the run is repeated. */
    private static async migrate(runner: QdMigrationRunner): Promise<void> {
        for (let attempt = 1; ; attempt++) {
            const run = await runner.up({ trigger: 'startup', wait: true });
            if (!('status' in run) || run.status !== 'failed') return;
            if (attempt >= 5 || !/deadlock/i.test(String(run.error))) throw new Error(`ai schema: ${run.error}`);
            await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        }
    }

    ready(): Promise<void> {
        return this._ready;
    }

    async close(): Promise<void> {}

    private async session<T>(fn: (c: Ctx) => Promise<T>): Promise<T> {
        await this._ready;
        return this.connection.session((db) => fn({ db, t: (base) => quoteTable(db.dialect, this.names[base], this.schema), q: (name) => quoteIdent(db.dialect, name) }));
    }

    private tx<T>(fn: (c: Ctx) => Promise<T>): Promise<T> {
        return this.session(async (c) => {
            const tx = TX[c.db.dialect];
            await c.db.exec(tx.begin);
            try {
                const result = await fn(c);
                await c.db.exec(tx.commit);
                return result;
            } catch (err) {
                await c.db.exec(tx.rollback).catch(() => undefined);
                throw err;
            }
        });
    }

    /** A write that takes the next number of a sequence: two writers that took the same one meet in the key, and the loser takes the next. */
    private async numbered<T>(fn: (c: Ctx) => Promise<T>): Promise<T> {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.tx(fn);
            } catch (err) {
                if (attempt >= INSERT_ATTEMPTS || !isUniqueViolation(err)) throw err;
            }
        }
    }

    private static paging(dialect: QdSqlDialect, paging: PageRequest): { sql: string; params: number[] } {
        if (dialect === 'mssql') return { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', params: [paging.skip, paging.size] };
        return { sql: ' LIMIT ? OFFSET ?', params: [paging.size, paging.skip] };
    }

    /** A row lock for a statement that reads before it writes. */
    private static lock(dialect: QdSqlDialect): { hint: string; suffix: string } {
        return { hint: dialect === 'mssql' ? ' WITH (UPDLOCK, HOLDLOCK)' : '', suffix: dialect === 'postgres' || dialect === 'mysql' ? ' FOR UPDATE' : '' };
    }

    private static conversation(r: Row): AiConversation {
        const out: AiConversation = {
            id: String(r.Id), userId: String(r.UserId), userName: String(r.UserName), title: String(r.Title), status: String(r.Status) as AiConversation['status'], auth: parse(r.Auth, {}),
            providerType: String(r.ProviderType), model: String(r.Model), grants: parse(r.Grants, []), loadedTools: parse(r.LoadedTools, []), lastSeq: num(r.LastSeq),
            tokens: { input: num(r.InputTokens), output: num(r.OutputTokens), cacheRead: num(r.CacheReadTokens), cacheWrite: num(r.CacheWriteTokens) }, createdAt: String(r.CreatedAt), updatedAt: String(r.UpdatedAt),
        };
        const ownerId = str(r.OwnerId);
        const leaseUntil = str(r.LeaseUntil);
        const summary = str(r.Summary);
        if (ownerId !== undefined) out.ownerId = ownerId;
        if (leaseUntil !== undefined) out.leaseUntil = leaseUntil;
        if (summary !== undefined) out.summary = summary;
        if (r.SummaryUpTo !== null && r.SummaryUpTo !== undefined) out.summaryUpTo = num(r.SummaryUpTo);
        return out;
    }

    /** The columns and values of the fields of a conversation that are present (`null`: write NULL). */
    private static conversationFields(c: AiConversationPatch): Array<[string, unknown]> {
        const out: Array<[string, unknown]> = [];
        for (const [key, value] of Object.entries(c)) {
            if (value === undefined) continue;
            switch (key) {
                case 'userId': out.push(['UserId', value]); break;
                case 'userName': out.push(['UserName', value]); break;
                case 'title': out.push(['Title', value]); break;
                case 'status': out.push(['Status', value]); break;
                case 'auth': out.push(['Auth', text(value)]); break;
                case 'ownerId': out.push(['OwnerId', value]); break;
                case 'leaseUntil': out.push(['LeaseUntil', value]); break;
                case 'providerType': out.push(['ProviderType', value]); break;
                case 'model': out.push(['Model', value]); break;
                case 'grants': out.push(['Grants', text(value)]); break;
                case 'loadedTools': out.push(['LoadedTools', text(value)]); break;
                case 'summary': out.push(['Summary', value]); break;
                case 'summaryUpTo': out.push(['SummaryUpTo', value]); break;
                case 'lastSeq': out.push(['LastSeq', value]); break;
                case 'tokens': {
                    const t = value as AiConversation['tokens'];
                    out.push(['InputTokens', t.input], ['OutputTokens', t.output], ['CacheReadTokens', t.cacheRead], ['CacheWriteTokens', t.cacheWrite]);
                    break;
                }
                case 'createdAt': out.push(['CreatedAt', value]); break;
                case 'updatedAt': out.push(['UpdatedAt', value]); break;
            }
        }
        return out;
    }

    private static async removeConversations(c: Ctx, ids: string[]): Promise<void> {
        for (const part of chunks(ids)) {
            for (const base of ['Messages', 'Approvals', 'Events'] as const) await c.db.query(`DELETE FROM ${c.t(base)} WHERE ${c.q('ConversationId')} IN (${marks(part.length)})`, part);
            await c.db.query(`DELETE FROM ${c.t('Conversations')} WHERE ${c.q('Id')} IN (${marks(part.length)})`, part);
        }
    }

    readonly conversations: AiConversationStore = {
        create: (conversation) =>
            this.tx(async ({ db, t, q }) => {
                const fields = SqlAiStore.conversationFields({
                    ...conversation, ownerId: conversation.ownerId ?? null, leaseUntil: conversation.leaseUntil ?? null, summary: conversation.summary ?? null, summaryUpTo: conversation.summaryUpTo ?? null,
                });
                fields.unshift(['Id', conversation.id]);
                await db.query(`INSERT INTO ${t('Conversations')} (${fields.map(([n]) => q(n)).join(', ')}) VALUES (${marks(fields.length)})`, fields.map(([, v]) => v));
            }),
        get: (id) =>
            this.session(async ({ db, t, q }) => {
                const rows = await db.query<Row>(`SELECT * FROM ${t('Conversations')} WHERE ${q('Id')} = ?`, [id]);
                return rows.length ? SqlAiStore.conversation(rows[0]) : undefined;
            }),
        update: (id, patch, expect) =>
            this.tx(async ({ db, t, q }) => {
                const lock = SqlAiStore.lock(db.dialect);
                // Read under a lock with the expectation: a status or an owner changed meanwhile writes nothing
                const rows = await db.query<Row>(`SELECT ${q('Status')}, ${q('OwnerId')} FROM ${t('Conversations')}${lock.hint} WHERE ${q('Id')} = ?${lock.suffix}`, [id]);
                if (rows.length === 0) return false;
                if (expect?.status !== undefined && String(rows[0].Status) !== expect.status) return false;
                if (expect?.ownerId !== undefined && (str(rows[0].OwnerId) ?? null) !== expect.ownerId) return false;
                const fields = SqlAiStore.conversationFields(patch);
                if (fields.length) await db.query(`UPDATE ${t('Conversations')} SET ${fields.map(([n]) => `${q(n)} = ?`).join(', ')} WHERE ${q('Id')} = ?`, [...fields.map(([, v]) => v), id]);
                return true;
            }),
        list: (userId, paging, query) =>
            this.session(async ({ db, t, q }): Promise<Page<AiConversation>> => {
                const needle = query?.trim().toLowerCase();
                const where = `${q('UserId')} = ?${needle ? ` AND LOWER(${q('Title')}) LIKE ? ESCAPE '!'` : ''}`;
                const params: unknown[] = needle ? [userId, `%${likeEscape(needle)}%`] : [userId];
                const total = num((await db.query<Row>(`SELECT COUNT(*) AS n FROM ${t('Conversations')} WHERE ${where}`, params))[0]?.n);
                const page = SqlAiStore.paging(db.dialect, paging);
                const rows = await db.query<Row>(`SELECT * FROM ${t('Conversations')} WHERE ${where} ORDER BY ${q('UpdatedAt')} DESC, ${q('Id')} DESC${page.sql}`, [...params, ...page.params]);
                return { items: rows.map(SqlAiStore.conversation), total };
            }),
        delete: (id) =>
            this.tx(async (c) => {
                const exists = (await c.db.query<Row>(`SELECT ${c.q('Id')} FROM ${c.t('Conversations')} WHERE ${c.q('Id')} = ?`, [id])).length > 0;
                if (exists) await SqlAiStore.removeConversations(c, [id]);
                return exists;
            }),
        takeOverCandidates: (now) =>
            this.session(async ({ db, t, q }) => {
                const rows = await db.query<Row>(`SELECT * FROM ${t('Conversations')} WHERE ${q('Status')} IN ('running', 'restarting') AND ${q('LeaseUntil')} < ? ORDER BY ${q('LeaseUntil')}, ${q('Id')}`, [now]);
                return rows.map(SqlAiStore.conversation);
            }),
        deleteOlderThan: (before) =>
            this.tx(async (c) => {
                const rows = await c.db.query<Row>(`SELECT ${c.q('Id')} FROM ${c.t('Conversations')} WHERE ${c.q('Status')} NOT IN (${marks(LIVE.length)}) AND ${c.q('UpdatedAt')} < ?`, [...LIVE, before]);
                const ids = rows.map((r) => String(r.Id));
                await SqlAiStore.removeConversations(c, ids);
                return ids.length;
            }),
        deleteForUser: (userId) =>
            this.tx(async (c) => {
                const rows = await c.db.query<Row>(`SELECT ${c.q('Id')} FROM ${c.t('Conversations')} WHERE ${c.q('UserId')} = ?`, [userId]);
                const ids = rows.map((r) => String(r.Id));
                await SqlAiStore.removeConversations(c, ids);
                return ids.length;
            }),
        latestUserNames: (userIds) =>
            this.session(async ({ db, t, q }) => {
                const names = new Map<string, string>();
                if (!userIds.length) return names;
                const rows = await db.query<Row>(
                    `SELECT ${q('UserId')}, ${q('UserName')} FROM ${t('Conversations')} WHERE ${q('UserId')} IN (${marks(userIds.length)}) ORDER BY ${q('UpdatedAt')} DESC, ${q('Id')} DESC`,
                    userIds,
                );
                for (const r of rows) {
                    const id = String(r.UserId);
                    if (!names.has(id) && r.UserName) names.set(id, String(r.UserName));
                }
                return names;
            }),
    };

    private static message(r: Row): AiStoredMessage {
        const out: AiStoredMessage = { id: String(r.Id), conversationId: String(r.ConversationId), index: num(r.Position), role: String(r.Role) as AiStoredMessage['role'], parts: parse(r.Parts, []), createdAt: String(r.CreatedAt) };
        if (r.Result !== null && r.Result !== undefined) out.result = parse<AiToolResult>(r.Result, undefined as never);
        if (r.ProviderData !== null && r.ProviderData !== undefined) out.providerData = parse(r.ProviderData, undefined as never);
        if (r.Context !== null && r.Context !== undefined) out.context = parse(r.Context, undefined);
        return out;
    }

    readonly messages: AiMessageStore = {
        append: (message) =>
            this.numbered(async ({ db, t, q }) => {
                const top = (await db.query<Row>(`SELECT MAX(${q('Position')}) AS p FROM ${t('Messages')} WHERE ${q('ConversationId')} = ?`, [message.conversationId]))[0]?.p;
                const index = top === null || top === undefined ? 0 : num(top) + 1;
                await db.query(`INSERT INTO ${t('Messages')} (${['ConversationId', 'Position', 'Id', 'Role', 'Parts', 'Result', 'ProviderData', 'Context', 'CreatedAt'].map(q).join(', ')}) VALUES (${marks(9)})`, [
                    message.conversationId, index, message.id, message.role, JSON.stringify(message.parts), text(message.result), text(message.providerData), text(message.context), message.createdAt,
                ]);
                return { ...message, index };
            }),
        list: (conversationId, paging) =>
            this.session(async ({ db, t, q }): Promise<Page<AiStoredMessage>> => {
                const total = num((await db.query<Row>(`SELECT COUNT(*) AS n FROM ${t('Messages')} WHERE ${q('ConversationId')} = ?`, [conversationId]))[0]?.n);
                const page = SqlAiStore.paging(db.dialect, paging);
                const rows = await db.query<Row>(`SELECT * FROM ${t('Messages')} WHERE ${q('ConversationId')} = ? ORDER BY ${q('Position')}${page.sql}`, [conversationId, ...page.params]);
                return { items: rows.map(SqlAiStore.message), total };
            }),
        all: (conversationId) =>
            this.session(async ({ db, t, q }) => (await db.query<Row>(`SELECT * FROM ${t('Messages')} WHERE ${q('ConversationId')} = ? ORDER BY ${q('Position')}`, [conversationId])).map(SqlAiStore.message)),
    };

    private static approval(r: Row): AiApproval {
        const out: AiApproval = {
            id: String(r.Id), conversationId: String(r.ConversationId), callId: String(r.CallId), tool: String(r.Tool), args: parse(r.Args, {}), argsHash: String(r.ArgsHash), class: String(r.Class) as AiApproval['class'],
            status: String(r.Status) as AiApproval['status'],
        };
        if (r.Preview !== null && r.Preview !== undefined) out.preview = parse(r.Preview, []);
        const scope = str(r.Scope);
        const reason = str(r.Reason);
        const decidedBy = str(r.DecidedBy);
        const decidedAt = str(r.DecidedAt);
        if (scope !== undefined) out.scope = scope as AiApproval['scope'];
        if (reason !== undefined) out.reason = reason;
        if (decidedBy !== undefined) out.decidedBy = decidedBy;
        if (decidedAt !== undefined) out.decidedAt = decidedAt;
        return out;
    }

    readonly approvals: AiApprovalStore = {
        create: (a) =>
            this.tx(async ({ db, t, q }) => {
                const columns = ['Id', 'ConversationId', 'CallId', 'Tool', 'Args', 'ArgsHash', 'Class', 'Preview', 'Status', 'Scope', 'Reason', 'DecidedBy', 'DecidedAt', 'CreatedAt'];
                await db.query(`INSERT INTO ${t('Approvals')} (${columns.map(q).join(', ')}) VALUES (${marks(columns.length)})`, [
                    a.id, a.conversationId, a.callId, a.tool, JSON.stringify(a.args), a.argsHash, a.class, text(a.preview), a.status, a.scope ?? null, a.reason ?? null, a.decidedBy ?? null, a.decidedAt ?? null, new Date().toISOString(),
                ]);
            }),
        get: (id) =>
            this.session(async ({ db, t, q }) => {
                const rows = await db.query<Row>(`SELECT * FROM ${t('Approvals')} WHERE ${q('Id')} = ?`, [id]);
                return rows.length ? SqlAiStore.approval(rows[0]) : undefined;
            }),
        decide: (id, decision: AiDecision) =>
            this.tx(async ({ db, t, q }) => {
                const lock = SqlAiStore.lock(db.dialect);
                // Read under a lock with the condition: of two decisions only the first finds the approval pending
                const rows = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Approvals')}${lock.hint} WHERE ${q('Id')} = ? AND ${q('Status')} = 'pending'${lock.suffix}`, [id]);
                if (rows.length === 0) return false;
                const fields: Array<[string, unknown]> = [['Status', decision.status], ['DecidedBy', decision.decidedBy], ['DecidedAt', decision.decidedAt]];
                if (decision.scope !== undefined) fields.push(['Scope', decision.scope]);
                if (decision.reason !== undefined) fields.push(['Reason', decision.reason]);
                if (decision.args !== undefined) fields.push(['Args', JSON.stringify(decision.args)]);
                if (decision.argsHash !== undefined) fields.push(['ArgsHash', decision.argsHash]);
                if (decision.class !== undefined) fields.push(['Class', decision.class]);
                await db.query(`UPDATE ${t('Approvals')} SET ${fields.map(([n]) => `${q(n)} = ?`).join(', ')} WHERE ${q('Id')} = ? AND ${q('Status')} = 'pending'`, [...fields.map(([, v]) => v), id]);
                return true;
            }),
        pending: (conversationId) =>
            this.session(async ({ db, t, q }) =>
                (await db.query<Row>(`SELECT * FROM ${t('Approvals')} WHERE ${q('ConversationId')} = ? AND ${q('Status')} = 'pending' ORDER BY ${q('CreatedAt')}, ${q('Id')}`, [conversationId])).map(SqlAiStore.approval),
            ),
        list: (conversationId) =>
            this.session(async ({ db, t, q }) =>
                (await db.query<Row>(`SELECT * FROM ${t('Approvals')} WHERE ${q('ConversationId')} = ? ORDER BY ${q('CreatedAt')}, ${q('Id')}`, [conversationId])).map(SqlAiStore.approval),
            ),
        expireApproved: (conversationId, callIds) =>
            this.tx(async ({ db, t, q }) => {
                if (callIds.length === 0) return 0;
                const where = `${q('ConversationId')} = ? AND ${q('Status')} = 'approved' AND ${q('CallId')} IN (${marks(callIds.length)})`;
                const count = num((await db.query<Row>(`SELECT COUNT(*) AS n FROM ${t('Approvals')} WHERE ${where}`, [conversationId, ...callIds]))[0]?.n);
                if (count) await db.query(`UPDATE ${t('Approvals')} SET ${q('Status')} = 'expired' WHERE ${where}`, [conversationId, ...callIds]);
                return count;
            }),
        expire: (conversationId) =>
            this.tx(async ({ db, t, q }) => {
                const where = `${q('ConversationId')} = ? AND ${q('Status')} = 'pending'`;
                const count = num((await db.query<Row>(`SELECT COUNT(*) AS n FROM ${t('Approvals')} WHERE ${where}`, [conversationId]))[0]?.n);
                if (count) await db.query(`UPDATE ${t('Approvals')} SET ${q('Status')} = 'expired' WHERE ${where}`, [conversationId]);
                return count;
            }),
    };

    readonly events: AiEventStore = {
        append: (conversationId, type, data) =>
            this.numbered(async ({ db, t, q }) => {
                const lock = SqlAiStore.lock(db.dialect);
                // The conversation's row is the lock the writers of its events queue on; without one the key settles it
                const conv = await db.query<Row>(`SELECT ${q('LastSeq')} FROM ${t('Conversations')}${lock.hint} WHERE ${q('Id')} = ?${lock.suffix}`, [conversationId]);
                const top = (await db.query<Row>(`SELECT MAX(${q('Seq')}) AS s FROM ${t('Events')} WHERE ${q('ConversationId')} = ?`, [conversationId]))[0]?.s;
                const seq = Math.max(num(top), conv.length ? num(conv[0].LastSeq) : 0) + 1;
                await db.query(`INSERT INTO ${t('Events')} (${['ConversationId', 'Seq', 'Type', 'Data', 'At'].map(q).join(', ')}) VALUES (${marks(5)})`, [conversationId, seq, type, JSON.stringify(data ?? null), new Date().toISOString()]);
                if (conv.length) await db.query(`UPDATE ${t('Conversations')} SET ${q('LastSeq')} = ? WHERE ${q('Id')} = ? AND ${q('LastSeq')} < ?`, [seq, conversationId, seq]);
                return seq;
            }),
        after: (conversationId, seq, limit) =>
            this.session(async ({ db, t, q }) => {
                const page = SqlAiStore.paging(db.dialect, { page: 1, size: limit, skip: 0 });
                const rows = await db.query<Row>(`SELECT * FROM ${t('Events')} WHERE ${q('ConversationId')} = ? AND ${q('Seq')} > ? ORDER BY ${q('Seq')}${page.sql}`, [conversationId, seq, ...page.params]);
                return rows.map((r): AiEvent => ({ conversationId: String(r.ConversationId), seq: num(r.Seq), type: String(r.Type), data: parse(r.Data, null), at: String(r.At) }));
            }),
        prune: (before) =>
            this.tx(async ({ db, t, q }) => {
                const where = `${q('At')} < ? AND ${q('ConversationId')} NOT IN (SELECT ${q('Id')} FROM ${t('Conversations')} WHERE ${q('Status')} IN (${marks(LIVE.length)}))`;
                const params = [before, ...LIVE];
                const count = num((await db.query<Row>(`SELECT COUNT(*) AS n FROM ${t('Events')} WHERE ${where}`, params))[0]?.n);
                if (count) await db.query(`DELETE FROM ${t('Events')} WHERE ${where}`, params);
                return count;
            }),
    };

    private static totals(r: Row): AiUsageTotals {
        return { input: num(r.Input), output: num(r.Output), cacheRead: num(r.CacheRead), cacheWrite: num(r.CacheWrite), billable: num(r.Billable), cost: r.Cost === null || r.Cost === undefined ? null : Number(r.Cost) };
    }

    private static readonly SUMS = (q: (name: string) => string) => ['Input', 'Output', 'CacheRead', 'CacheWrite', 'Billable', 'Cost'].map((c) => `SUM(${q(c)}) AS ${q(c)}`).join(', ');

    readonly usage: AiUsageStore = {
        add: (row: AiUsageRow) =>
            this.tx(async ({ db, t, q }) => {
                const columns = ['Id', 'UserId', 'ConversationId', 'Purpose', 'ProviderType', 'Model', 'Input', 'Output', 'CacheRead', 'CacheWrite', 'Billable', 'Cost', 'Day', 'At'];
                await db.query(`INSERT INTO ${t('Usage')} (${columns.map(q).join(', ')}) VALUES (${marks(columns.length)})`, [
                    randomUUID(), row.userId, row.conversationId ?? null, row.purpose, row.providerType, row.model, row.input, row.output, row.cacheRead, row.cacheWrite, billableTokens(row), row.cost ?? null, row.at.slice(0, 10), row.at,
                ]);
            }),
        sumBillable: (userId, from, to) =>
            this.session(async ({ db, t, q }) => {
                const rows = await db.query<Row>(`SELECT SUM(${q('Billable')}) AS n FROM ${t('Usage')} WHERE ${userId === undefined ? '' : `${q('UserId')} = ? AND `}${q('At')} >= ? AND ${q('At')} < ?`, userId === undefined ? [from, to] : [userId, from, to]);
                return num(rows[0]?.n);
            }),
        byDay: (userId, from, to) =>
            this.session(async ({ db, t, q }) => {
                const rows = await db.query<Row>(`SELECT ${q('Day')}, ${SqlAiStore.SUMS(q)} FROM ${t('Usage')} WHERE ${q('UserId')} = ? AND ${q('At')} >= ? AND ${q('At')} < ? GROUP BY ${q('Day')} ORDER BY ${q('Day')}`, [userId, from, to]);
                return rows.map((r) => ({ day: String(r.Day), ...SqlAiStore.totals(r) }));
            }),
        byDayModel: (userId, from, to) =>
            this.session(async ({ db, t, q }) => {
                const who = userId === undefined ? '' : `${q('UserId')} = ? AND `;
                const rows = await db.query<Row>(
                    `SELECT ${q('Day')}, ${q('Model')}, ${SqlAiStore.SUMS(q)} FROM ${t('Usage')} WHERE ${who}${q('At')} >= ? AND ${q('At')} < ? GROUP BY ${q('Day')}, ${q('Model')} ORDER BY ${q('Day')}, ${q('Model')}`,
                    userId === undefined ? [from, to] : [userId, from, to],
                );
                return rows.map((r) => ({ day: String(r.Day), model: String(r.Model), ...SqlAiStore.totals(r) }));
            }),
        byUser: (from, to, paging) =>
            this.session(async ({ db, t, q }) => {
                const where = `${q('At')} >= ? AND ${q('At')} < ?`;
                const total = num((await db.query<Row>(`SELECT COUNT(*) AS n FROM (SELECT ${q('UserId')} FROM ${t('Usage')} WHERE ${where} GROUP BY ${q('UserId')}) AS u`, [from, to]))[0]?.n);
                const page = SqlAiStore.paging(db.dialect, paging);
                const rows = await db.query<Row>(
                    `SELECT ${q('UserId')}, ${SqlAiStore.SUMS(q)} FROM ${t('Usage')} WHERE ${where} GROUP BY ${q('UserId')} ORDER BY SUM(${q('Billable')}) DESC, ${q('UserId')}${page.sql}`,
                    [from, to, ...page.params],
                );
                return { items: rows.map((r) => ({ userId: String(r.UserId), ...SqlAiStore.totals(r) })), total };
            }),
    };
}
