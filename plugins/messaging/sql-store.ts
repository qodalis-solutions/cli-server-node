import { qcliTableName, type CliTableNameOptions } from '@qodalis/cli-server-abstractions';
import {
    CliMigrationRunner,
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
import { isUniqueViolation } from './db-errors';
import { DuplicateIdempotencyKeyError } from './store';
import { newId, toIso, type AttachmentInfo, type CaptureRecord, type MessageAttachment, type Channel, type MessageEvent, type MessageQuery, type MessageRecord, type MessageStatus, type ProviderRecord, type SuppressionRecord, type TemplateRecord } from './model';
import type { MessageStats, MessagingStore } from './store';

/** The migration source of the messaging tables (`qcli-messaging`). */
export const MESSAGING_MIGRATION_SOURCE = 'qcli-messaging';

/** Base names of the tables; the full name is the prefix (default `Qcli`) + `Messages`, `MessageEvents`, ... */
export const MESSAGING_TABLES = ['Messages', 'MessageEvents', 'MessageRecipients', 'MessageTemplates', 'MessageSuppressions', 'MessageProviders', 'MessageCapture', 'MessageAttachments'] as const;
type TableBase = (typeof MESSAGING_TABLES)[number];

export interface MessagingTableOptions extends Pick<CliTableNameOptions, 'tablePrefix' | 'schema' | 'tables'> {}

const TYPES: Record<CliSqlDialect, { key: string; short: string; addr: string; title: string; long: string; time: string; int: string }> = {
    postgres: { key: 'varchar(64)', short: 'varchar(200)', addr: 'varchar(320)', title: 'varchar(500)', long: 'text', time: 'varchar(30)', int: 'integer' },
    mysql: { key: 'varchar(64)', short: 'varchar(200)', addr: 'varchar(320)', title: 'varchar(500)', long: 'longtext', time: 'varchar(30)', int: 'int' },
    mssql: { key: 'nvarchar(64)', short: 'nvarchar(200)', addr: 'nvarchar(320)', title: 'nvarchar(500)', long: 'nvarchar(max)', time: 'varchar(30)', int: 'int' },
    sqlite: { key: 'TEXT', short: 'TEXT', addr: 'TEXT', title: 'TEXT', long: 'TEXT', time: 'TEXT', int: 'INTEGER' },
};

/** Case-sensitive where the database's default is not: template keys, device tokens and chat ids differ by case. */
const caseSensitive = (dialect: CliSqlDialect, type: string): string =>
    dialect === 'mysql' ? `${type} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin` : dialect === 'mssql' ? `${type} COLLATE Latin1_General_100_CS_AS` : type;

function tableNames(options: MessagingTableOptions): Record<TableBase, string> {
    return Object.fromEntries(MESSAGING_TABLES.map((base) => [base, qcliTableName(base, options)])) as Record<TableBase, string>;
}

/** The messaging tables as migrations (source `qcli-messaging`). */
export function messagingMigrations(options: MessagingTableOptions = {}): CliMigrationSource {
    const names = tableNames(options);
    const schema = options.schema;
    return codeSource(MESSAGING_MIGRATION_SOURCE, [
        {
            id: '1',
            name: 'messaging tables',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                const qt = (base: TableBase) => quoteTable(d, names[base], schema);
                const create = async (base: TableBase, columns: string[], primaryKey: string[], indexes: string[] = []) => {
                    const table = names[base];
                    if (await tableExists(db, table, schema)) return;
                    await db.exec(`CREATE TABLE ${qt(base)} (${[...columns, `CONSTRAINT ${q(`PK_${table}`)} PRIMARY KEY (${primaryKey.map(q).join(', ')})`].join(', ')})`);
                    for (const statement of indexes) await db.exec(statement);
                };
                // Unique where not null (a filtered index; MySQL allows many NULLs in a unique index)
                const uniqueWhereNotNull = (base: TableBase, name: string, column: string) => `CREATE UNIQUE INDEX ${q(`UX_${names[base]}_${name}`)} ON ${qt(base)} (${q(column)})${d === 'mysql' ? '' : ` WHERE ${q(column)} IS NOT NULL`}`;
                const index = (base: TableBase, name: string, columns: string[]) => `CREATE INDEX ${q(`IX_${names[base]}_${name}`)} ON ${qt(base)} (${columns.map(q).join(', ')})`;
                const col = (name: string, type: string, nullable = false) => `${q(name)} ${type} ${nullable ? 'NULL' : 'NOT NULL'}`;
                const cs = (type: string) => caseSensitive(d, type);

                await create(
                    'Messages',
                    [
                        col('Id', t.key), col('Channel', t.key), col('To', t.long), col('UserId', t.short, true), col('Subject', t.title, true), col('Text', t.long, true), col('Html', t.long, true),
                        col('Template', t.short, true), col('Data', t.long, true), col('Language', t.key, true), col('Category', t.key), col('Tags', t.long), col('Priority', t.key),
                        col('SendAt', t.time, true), col('IdempotencyKey', cs(t.short), true), col('ProviderForced', t.key, true), col('Provider', t.key, true), col('ProviderMessageId', cs(t.short), true),
                        col('Status', t.key), col('Attempts', t.int), col('ProviderAttempts', t.int), col('NextAttemptAt', t.time, true), col('Error', t.title, true),
                        col('CreatedAt', t.time), col('UpdatedAt', t.time), col('CreatedBy', t.short, true), col('ClaimToken', t.key, true), col('LeaseUntil', t.time, true),
                    ],
                    ['Id'],
                    [
                        index('Messages', 'Status_CreatedAt', ['Status', 'CreatedAt']),
                        uniqueWhereNotNull('Messages', 'IdempotencyKey', 'IdempotencyKey'),
                        index('Messages', 'Provider_ProviderMessageId', ['Provider', 'ProviderMessageId']),
                        index('Messages', 'CreatedAt', ['CreatedAt']),
                        index('Messages', 'Template', ['Template']),
                    ],
                );
                await create('MessageEvents', [col('Id', t.key), col('MessageId', t.key), col('Status', t.key), col('At', t.time), col('Detail', t.long, true)], ['Id'], [index('MessageEvents', 'MessageId_At', ['MessageId', 'At'])]);
                await create(
                    'MessageRecipients',
                    [col('MessageId', t.key), col('Address', cs(t.addr)), col('Channel', t.key), col('CreatedAt', t.time)],
                    ['MessageId', 'Address'],
                    [index('MessageRecipients', 'Channel_Address_CreatedAt', ['Channel', 'Address', 'CreatedAt'])],
                );
                await create(
                    'MessageTemplates',
                    [
                        col('Key', cs(t.short)), col('Channel', t.key), col('Language', t.key), col('Subject', t.title, true), col('Text', t.long), col('Html', t.long, true), col('Version', t.int),
                        col('UpdatedAt', t.time), col('UpdatedBy', t.short, true),
                    ],
                    ['Key', 'Channel', 'Language'],
                );
                await create(
                    'MessageSuppressions',
                    [col('Channel', t.key), col('Address', cs(t.addr)), col('Reason', t.key), col('CreatedAt', t.time), col('Detail', t.title, true)],
                    ['Channel', 'Address'],
                );
                await create('MessageProviders', [col('Id', t.key), col('Type', t.key), col('Channels', t.short), col('Settings', t.long), col('Priority', t.int), col('Enabled', t.int)], ['Id']);
                await create(
                    'MessageCapture',
                    [col('Id', t.key), col('MessageId', t.key), col('Channel', t.key), col('To', t.long), col('Subject', t.title, true), col('Text', t.long, true), col('Html', t.long, true), col('Data', t.long, true), col('CreatedAt', t.time)],
                    ['Id'],
                    [index('MessageCapture', 'CreatedAt', ['CreatedAt'])],
                );
            },
            down: async (db) => {
                for (const base of [...MESSAGING_TABLES].reverse()) {
                    if (await tableExists(db, names[base], schema)) await db.exec(`DROP TABLE ${quoteTable(db.dialect, names[base], schema)}`);
                }
            },
        },
        {
            id: '2',
            name: 'attachments',
            up: async (db) => {
                const d = db.dialect;
                const t = TYPES[d];
                const q = (name: string) => quoteIdent(d, name);
                // The record keeps name, type and size (listed in the Console); the content is a table of its own, deleted with its owner
                for (const base of ['Messages', 'MessageCapture'] as const) {
                    if (await columnExists(db, names[base], 'Attachments', schema)) continue;
                    await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} ADD ${d === 'mssql' ? '' : 'COLUMN '}${q('Attachments')} ${t.long} NULL`);
                }
                if (!(await tableExists(db, names.MessageAttachments, schema))) {
                    const col = (name: string, type: string) => `${q(name)} ${type} NOT NULL`;
                    await db.exec(
                        `CREATE TABLE ${quoteTable(d, names.MessageAttachments, schema)} (${[col('OwnerId', t.key), col('Position', t.int), col('Name', t.short), col('ContentType', t.short), col('Size', t.int), col('Content', t.long), `CONSTRAINT ${q(`PK_${names.MessageAttachments}`)} PRIMARY KEY (${q('OwnerId')}, ${q('Position')})`].join(', ')})`,
                    );
                }
            },
            down: async (db) => {
                const d = db.dialect;
                if (await tableExists(db, names.MessageAttachments, schema)) await db.exec(`DROP TABLE ${quoteTable(d, names.MessageAttachments, schema)}`);
                for (const base of ['Messages', 'MessageCapture'] as const) {
                    if ((await tableExists(db, names[base], schema)) && (await columnExists(db, names[base], 'Attachments', schema))) await db.exec(`ALTER TABLE ${quoteTable(d, names[base], schema)} DROP COLUMN ${quoteIdent(d, 'Attachments')}`);
                }
            },
        },
    ]);
}

const TX: Record<CliSqlDialect, { begin: string; commit: string; rollback: string }> = {
    postgres: { begin: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mysql: { begin: 'START TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' },
    mssql: { begin: 'BEGIN TRANSACTION', commit: 'COMMIT TRANSACTION', rollback: 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION' },
    sqlite: { begin: 'BEGIN IMMEDIATE', commit: 'COMMIT', rollback: 'ROLLBACK' },
};

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number => Number(v) || 0;
const json = <T>(v: unknown, fallback: T): T => {
    try {
        return v === null || v === undefined ? fallback : (JSON.parse(String(v)) as T);
    } catch {
        return fallback;
    }
};
const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');
const NON_COUNTING = ['suppressed', 'rate_limited', 'cancelled'];

export interface SqlMessagingStoreOptions extends MessagingTableOptions {
    connection: CliSqlConnection;
    /** The migration history tables when they are not named like the messaging tables: the databases plugin's. */
    history?: MessagingTableOptions;
}

/**
 * The messaging plugin's tables in a database (PostgreSQL, MySQL, SQL Server, SQLite): `QcliMessages` and its siblings,
 * created by the migration source `qcli-messaging` when the store is created. Dates are ISO 8601 UTC text.
 */
export class SqlMessagingStore implements MessagingStore {
    readonly kind = 'database' as const;
    readonly ready: Promise<void>;
    readonly migrationSource: CliMigrationSource;
    readonly connection: CliSqlConnection;
    private readonly names: Record<TableBase, string>;
    private readonly schema?: string;

    constructor(options: SqlMessagingStoreOptions) {
        this.connection = options.connection;
        this.schema = options.schema;
        this.names = tableNames(options);
        this.migrationSource = messagingMigrations(options);
        const history = options.history ?? options;
        const runner = new CliMigrationRunner('messaging', { connection: options.connection, tablePrefix: history.tablePrefix, schema: history.schema, tables: history.tables }).addSource(this.migrationSource);
        this.ready = runner.up({ trigger: 'startup', wait: true }).then((run) => {
            if ('status' in run && run.status === 'failed') throw new Error(`messaging schema: ${run.error}`);
        });
        this.ready.catch(() => undefined);
    }

    private async session<T>(fn: (db: CliSqlSession, t: (base: TableBase) => string, q: (name: string) => string) => Promise<T>): Promise<T> {
        await this.ready;
        return this.connection.session((db) => fn(db, (base) => quoteTable(db.dialect, this.names[base], this.schema), (name) => quoteIdent(db.dialect, name)));
    }

    private async tx<T>(fn: (db: CliSqlSession, t: (base: TableBase) => string, q: (name: string) => string) => Promise<T>): Promise<T> {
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

    private static page(dialect: CliSqlDialect, skip: number, take: number): { sql: string; params: number[] } {
        if (dialect === 'mssql') return { sql: ' OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', params: [skip, take] };
        return { sql: ' LIMIT ? OFFSET ?', params: [take, skip] };
    }

    // ------------------------------------------------------------ messages

    private static fields(m: MessageRecord): Array<[string, unknown]> {
        return [
            ['Channel', m.channel], ['To', JSON.stringify(m.to)], ['UserId', m.userId], ['Subject', m.subject], ['Text', m.text], ['Html', m.html], ['Template', m.template],
            ['Data', m.data ? JSON.stringify(m.data) : null], ['Language', m.language], ['Category', m.category], ['Tags', JSON.stringify(m.tags)], ['Priority', m.priority],
            ['SendAt', m.sendAt], ['IdempotencyKey', m.idempotencyKey], ['ProviderForced', m.providerForced], ['Provider', m.provider], ['ProviderMessageId', m.providerMessageId],
            ['Status', m.status], ['Attempts', m.attempts], ['ProviderAttempts', m.providerAttempts], ['NextAttemptAt', m.nextAttemptAt],
            ['Error', m.error ? m.error.slice(0, 500) : null], ['Attachments', m.attachments?.length ? JSON.stringify(m.attachments) : null], ['CreatedAt', m.createdAt], ['UpdatedAt', m.updatedAt], ['CreatedBy', m.createdBy], ['ClaimToken', m.claimToken], ['LeaseUntil', m.leaseUntil],
        ];
    }

    private static message(r: Row): MessageRecord {
        return {
            id: String(r.Id),
            channel: String(r.Channel) as Channel,
            to: json<string[]>(r.To, []),
            userId: str(r.UserId),
            subject: str(r.Subject),
            text: str(r.Text),
            html: str(r.Html),
            template: str(r.Template),
            data: json<Record<string, unknown> | null>(r.Data, null),
            language: str(r.Language),
            category: String(r.Category) as MessageRecord['category'],
            tags: json<string[]>(r.Tags, []),
            priority: String(r.Priority) as MessageRecord['priority'],
            sendAt: toIso(r.SendAt),
            idempotencyKey: str(r.IdempotencyKey),
            providerForced: str(r.ProviderForced),
            provider: str(r.Provider),
            providerMessageId: str(r.ProviderMessageId),
            status: String(r.Status) as MessageRecord['status'],
            attempts: num(r.Attempts),
            providerAttempts: num(r.ProviderAttempts),
            nextAttemptAt: toIso(r.NextAttemptAt),
            error: str(r.Error),
            attachments: json<AttachmentInfo[]>(r.Attachments, []),
            createdAt: toIso(r.CreatedAt) ?? '',
            updatedAt: toIso(r.UpdatedAt) ?? '',
            createdBy: str(r.CreatedBy),
            claimToken: str(r.ClaimToken),
            leaseUntil: toIso(r.LeaseUntil),
        };
    }

    private static async event(db: CliSqlSession, t: (b: TableBase) => string, q: (n: string) => string, e: MessageEvent, id: string) {
        await db.query(`INSERT INTO ${t('MessageEvents')} (${q('Id')}, ${q('MessageId')}, ${q('Status')}, ${q('At')}, ${q('Detail')}) VALUES (?, ?, ?, ?, ?)`, [id, e.messageId, e.status, e.at, e.detail]);
    }

    private nextEventId(_at: string): string {
        return newId();
    }

    async releaseIdempotencyKeys(keys: string[], before: string) {
        await this.tx(async (db, t, q) => {
            for (const key of keys) await db.query(`UPDATE ${t('Messages')} SET ${q('IdempotencyKey')} = NULL WHERE ${q('IdempotencyKey')} = ? AND ${q('CreatedAt')} < ?`, [key, before]);
        });
    }

    async insertMessage(m: MessageRecord, event: MessageEvent, attachments?: MessageAttachment[]) {
        try {
            await this.insertMessageOnce(m, event, attachments);
        } catch (err) {
            // The unique index on the idempotency key: another send with the same key got there first
            if (m.idempotencyKey && isUniqueViolation(err)) throw new DuplicateIdempotencyKeyError(m.idempotencyKey);
            throw err;
        }
    }

    async insertMessages(items: Array<{ message: MessageRecord; event: MessageEvent; attachments?: MessageAttachment[] }>) {
        try {
            await this.tx(async (db, t, q) => {
                for (const { message, event, attachments } of items) await this.insertInto(db, t, q, message, event, attachments);
            });
        } catch (err) {
            const key = items.find((i) => i.message.idempotencyKey)?.message.idempotencyKey;
            if (key && isUniqueViolation(err)) throw new DuplicateIdempotencyKeyError(key);
            throw err;
        }
    }

    private async insertMessageOnce(m: MessageRecord, event: MessageEvent, attachments?: MessageAttachment[]) {
        await this.tx(async (db, t, q) => this.insertInto(db, t, q, m, event, attachments));
    }

    private static async putAttachments(db: CliSqlSession, t: (b: TableBase) => string, q: (n: string) => string, ownerId: string, attachments?: MessageAttachment[]) {
        for (const [position, a] of (attachments ?? []).entries()) {
            await db.query(`INSERT INTO ${t('MessageAttachments')} (${q('OwnerId')}, ${q('Position')}, ${q('Name')}, ${q('ContentType')}, ${q('Size')}, ${q('Content')}) VALUES (?, ?, ?, ?, ?, ?)`, [ownerId, position, a.name, a.contentType, a.size, a.content]);
        }
    }

    async getAttachments(ownerId: string) {
        return this.session(async (db, t, q) =>
            (await db.query<Row>(`SELECT * FROM ${t('MessageAttachments')} WHERE ${q('OwnerId')} = ? ORDER BY ${q('Position')}`, [ownerId])).map((r) => ({ name: String(r.Name), contentType: String(r.ContentType), content: String(r.Content), size: num(r.Size) })),
        );
    }

    private async insertInto(db: CliSqlSession, t: (b: TableBase) => string, q: (n: string) => string, m: MessageRecord, event: MessageEvent, attachments?: MessageAttachment[]) {
        const fields = SqlMessagingStore.fields(m);
        await db.query(`INSERT INTO ${t('Messages')} (${q('Id')}, ${fields.map(([n]) => q(n)).join(', ')}) VALUES (?, ${marks(fields.length)})`, [m.id, ...fields.map(([, v]) => v)]);
        for (const address of new Set(m.to.map((a) => a.toLowerCase()))) {
            await db.query(`INSERT INTO ${t('MessageRecipients')} (${q('MessageId')}, ${q('Address')}, ${q('Channel')}, ${q('CreatedAt')}) VALUES (?, ?, ?, ?)`, [m.id, address, m.channel, m.createdAt]);
        }
        await SqlMessagingStore.putAttachments(db, t, q, m.id, attachments);
        await SqlMessagingStore.event(db, t, q, event, this.nextEventId(event.at));
    }

    async getMessage(id: string) {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('Messages')} WHERE ${q('Id')} = ?`, [id]);
            return rows[0] ? SqlMessagingStore.message(rows[0]) : undefined;
        });
    }

    async findByIdempotencyKey(key: string, since: string) {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('Messages')} WHERE ${q('IdempotencyKey')} = ? AND ${q('CreatedAt')} >= ? ORDER BY ${q('CreatedAt')}, ${q('Id')}`, [key, since]);
            return rows[0] ? SqlMessagingStore.message(rows[0]) : undefined;
        });
    }

    async listDue(now: string, limit: number) {
        return this.session(async (db, t, q) => {
            const page = SqlMessagingStore.page(db.dialect, 0, limit);
            const rows = await db.query<Row>(
                `SELECT * FROM ${t('Messages')} WHERE ${q('Status')} = 'queued' AND (${q('SendAt')} IS NULL OR ${q('SendAt')} <= ?) AND (${q('NextAttemptAt')} IS NULL OR ${q('NextAttemptAt')} <= ?) ORDER BY ${q('CreatedAt')}, ${q('Id')}${page.sql}`,
                [now, now, ...page.params],
            );
            return rows.map(SqlMessagingStore.message);
        });
    }

    async claim(id: string, now: string, options: { token: string; leaseUntil: string; ignoreDue?: boolean }) {
        return this.tx(async (db, t, q) => {
            const lock = db.dialect === 'postgres' || db.dialect === 'mysql' ? ' FOR UPDATE' : '';
            const hint = db.dialect === 'mssql' ? ' WITH (UPDLOCK, HOLDLOCK)' : '';
            const due = options.ignoreDue ? '' : ` AND (${q('SendAt')} IS NULL OR ${q('SendAt')} <= ?) AND (${q('NextAttemptAt')} IS NULL OR ${q('NextAttemptAt')} <= ?)`;
            const params = options.ignoreDue ? [id] : [id, now, now];
            // The row is read under a lock with the same conditions as the update: only the worker that still sees it queued and due wins
            const rows = await db.query<Row>(`SELECT * FROM ${t('Messages')}${hint} WHERE ${q('Id')} = ? AND ${q('Status')} = 'queued'${due}${lock}`, params);
            if (rows.length === 0) return undefined;
            await db.query(`UPDATE ${t('Messages')} SET ${q('Status')} = 'sending', ${q('UpdatedAt')} = ?, ${q('ClaimToken')} = ?, ${q('LeaseUntil')} = ? WHERE ${q('Id')} = ? AND ${q('Status')} = 'queued'`, [now, options.token, options.leaseUntil, id]);
            return { ...SqlMessagingStore.message(rows[0]), status: 'sending' as const, updatedAt: now, claimToken: options.token, leaseUntil: options.leaseUntil };
        });
    }

    async updateMessage(m: MessageRecord, event: MessageEvent | undefined, guard: { claimToken: string } | { onlyFrom: MessageStatus[] }) {
        return this.tx(async (db, t, q) => {
            const lock = db.dialect === 'postgres' || db.dialect === 'mysql' ? ' FOR UPDATE' : '';
            const hint = db.dialect === 'mssql' ? ' WITH (UPDLOCK, HOLDLOCK)' : '';
            const cond = 'claimToken' in guard ? `${q('Status')} = 'sending' AND ${q('ClaimToken')} = ?` : `${q('Status')} IN (${guard.onlyFrom.map(() => '?').join(', ')})`;
            const params = 'claimToken' in guard ? [guard.claimToken] : guard.onlyFrom;
            // The row is read under a lock with the guard's condition: a lost lease or a status changed meanwhile writes nothing
            const rows = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Messages')}${hint} WHERE ${q('Id')} = ? AND ${cond}${lock}`, [m.id, ...params]);
            if (rows.length === 0) return false;
            const fields = SqlMessagingStore.fields(m);
            await db.query(`UPDATE ${t('Messages')} SET ${fields.map(([n]) => `${q(n)} = ?`).join(', ')} WHERE ${q('Id')} = ?`, [...fields.map(([, v]) => v), m.id]);
            if (event) await SqlMessagingStore.event(db, t, q, event, this.nextEventId(event.at));
            return true;
        });
    }

    async requeueStuck(now: string) {
        return this.tx(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Messages')} WHERE ${q('Status')} = 'sending' AND (${q('LeaseUntil')} IS NULL OR ${q('LeaseUntil')} < ?)`, [now]);
            for (const r of rows) await db.query(`UPDATE ${t('Messages')} SET ${q('Status')} = 'queued', ${q('UpdatedAt')} = ?, ${q('ClaimToken')} = NULL, ${q('LeaseUntil')} = NULL WHERE ${q('Id')} = ? AND ${q('Status')} = 'sending' AND (${q('LeaseUntil')} IS NULL OR ${q('LeaseUntil')} < ?)`, [now, String(r.Id), now]);
            return rows.length;
        });
    }

    async listMessages(query: MessageQuery) {
        return this.session(async (db, t, q) => {
            const where: string[] = [];
            const params: unknown[] = [];
            if (query.status) (where.push(`m.${q('Status')} = ?`), params.push(query.status));
            if (query.channel) (where.push(`m.${q('Channel')} = ?`), params.push(query.channel));
            if (query.template) (where.push(`m.${q('Template')} = ?`), params.push(query.template));
            if (query.since) (where.push(`m.${q('CreatedAt')} >= ?`), params.push(query.since));
            if (query.until) (where.push(`m.${q('CreatedAt')} <= ?`), params.push(query.until));
            if (query.to) (where.push(`m.${q('Id')} IN (SELECT ${q('MessageId')} FROM ${t('MessageRecipients')} WHERE ${q('Address')} LIKE ? ESCAPE '!')`), params.push(`%${query.to.toLowerCase().replace(/[!%_]/g, (c) => `!${c}`)}%`));
            if (query.tag) {
                // Tags are a JSON array of strings: a quoted match, `"` and `\` escaped as JSON does
                const quoted = JSON.stringify(query.tag).replace(/[!%_]/g, (c) => `!${c}`);
                (where.push(`m.${q('Tags')} LIKE ? ESCAPE '!'`), params.push(`%${quoted}%`));
            }
            const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('Messages')} m${w}`, params))[0]?.N);
            const page = SqlMessagingStore.page(db.dialect, query.skip, query.take);
            const rows = await db.query<Row>(`SELECT m.* FROM ${t('Messages')} m${w} ORDER BY m.${q('CreatedAt')} DESC, m.${q('Id')} DESC${page.sql}`, [...params, ...page.params]);
            return { items: rows.map(SqlMessagingStore.message), total };
        });
    }

    async listEvents(messageId: string) {
        return this.session(async (db, t, q) =>
            (await db.query<Row>(`SELECT * FROM ${t('MessageEvents')} WHERE ${q('MessageId')} = ? ORDER BY ${q('At')}, ${q('Id')}`, [messageId])).map((r) => ({
                messageId: String(r.MessageId),
                status: String(r.Status) as MessageEvent['status'],
                at: toIso(r.At) ?? '',
                detail: str(r.Detail),
            })),
        );
    }

    async countRecent(channel: Channel, address: string, since: string) {
        return this.session(async (db, t, q) =>
            num(
                (
                    await db.query<Row>(
                        `SELECT COUNT(*) AS ${q('N')} FROM ${t('MessageRecipients')} r JOIN ${t('Messages')} m ON m.${q('Id')} = r.${q('MessageId')} WHERE r.${q('Channel')} = ? AND r.${q('Address')} = ? AND r.${q('CreatedAt')} >= ? AND m.${q('Status')} NOT IN (${marks(NON_COUNTING.length)})`,
                        [channel, address.toLowerCase(), since, ...NON_COUNTING],
                    )
                )[0]?.N,
            ),
        );
    }

    async findByProviderMessageId(provider: string, providerMessageId: string) {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('Messages')} WHERE ${q('Provider')} = ? AND ${q('ProviderMessageId')} = ?`, [provider, providerMessageId]);
            return rows[0] ? SqlMessagingStore.message(rows[0]) : undefined;
        });
    }

    async stats(since: string): Promise<MessageStats> {
        return this.session(async (db, t, q) => {
            const byStatus: Record<string, number> = {};
            for (const r of await db.query<Row>(`SELECT ${q('Status')}, COUNT(*) AS ${q('N')} FROM ${t('Messages')} WHERE ${q('CreatedAt')} >= ? GROUP BY ${q('Status')}`, [since])) byStatus[String(r.Status)] = num(r.N);
            const providers = new Map<string, MessageStats['byProvider'][number]>();
            for (const r of await db.query<Row>(`SELECT ${q('Provider')}, ${q('Status')}, COUNT(*) AS ${q('N')} FROM ${t('Messages')} WHERE ${q('CreatedAt')} >= ? AND ${q('Provider')} IS NOT NULL GROUP BY ${q('Provider')}, ${q('Status')}`, [since])) {
                const id = String(r.Provider);
                const p = providers.get(id) ?? providers.set(id, { provider: id, sent: 0, delivered: 0, failed: 0, bounced: 0 }).get(id)!;
                const status = String(r.Status);
                if (status === 'sent') p.sent += num(r.N);
                else if (status === 'delivered') p.delivered += num(r.N);
                else if (status === 'failed') p.failed += num(r.N);
                else if (status === 'bounced' || status === 'complained') p.bounced += num(r.N);
            }
            return { byStatus, byProvider: [...providers.values()].sort((a, b) => (a.provider < b.provider ? -1 : 1)) };
        });
    }

    async deleteMessage(id: string) {
        await this.tx(async (db, t, q) => {
            for (const table of ['MessageEvents', 'MessageRecipients'] as const) await db.query(`DELETE FROM ${t(table)} WHERE ${q('MessageId')} = ?`, [id]);
            await db.query(`DELETE FROM ${t('MessageAttachments')} WHERE ${q('OwnerId')} = ?`, [id]);
            await db.query(`DELETE FROM ${t('Messages')} WHERE ${q('Id')} = ?`, [id]);
        });
    }

    async deleteOlderThan(before: string) {
        return this.tx(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT ${q('Id')} FROM ${t('Messages')} WHERE ${q('UpdatedAt')} < ? AND ${q('Status')} NOT IN ('queued', 'sending')`, [before]);
            const ids = rows.map((r) => String(r.Id));
            for (let i = 0; i < ids.length; i += 400) {
                const part = ids.slice(i, i + 400);
                for (const table of ['MessageEvents', 'MessageRecipients'] as const) {
                    await db.query(`DELETE FROM ${t(table)} WHERE ${q('MessageId')} IN (${marks(part.length)})`, part);
                }
                await db.query(`DELETE FROM ${t('MessageAttachments')} WHERE ${q('OwnerId')} IN (${marks(part.length)})`, part);
                await db.query(`DELETE FROM ${t('Messages')} WHERE ${q('Id')} IN (${marks(part.length)})`, part);
            }
            return ids.length;
        });
    }

    // ----------------------------------------------------------- templates

    private static template(r: Row): TemplateRecord {
        return {
            key: String(r.Key),
            channel: String(r.Channel) as Channel,
            language: String(r.Language),
            subject: str(r.Subject),
            text: String(r.Text ?? ''),
            html: str(r.Html),
            version: num(r.Version),
            updatedAt: toIso(r.UpdatedAt) ?? '',
            updatedBy: str(r.UpdatedBy),
            isDefault: false,
        };
    }

    async getTemplate(key: string, channel: Channel, language: string) {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('MessageTemplates')} WHERE ${q('Key')} = ? AND ${q('Channel')} = ? AND ${q('Language')} = ?`, [key, channel, language]);
            return rows[0] ? SqlMessagingStore.template(rows[0]) : undefined;
        });
    }

    async listTemplates() {
        return this.session(async (db, t, q) => (await db.query<Row>(`SELECT * FROM ${t('MessageTemplates')} ORDER BY ${q('Key')}, ${q('Channel')}, ${q('Language')}`)).map(SqlMessagingStore.template));
    }

    async saveTemplate(tpl: TemplateRecord) {
        await this.tx(async (db, t, q) => {
            const exists = (await db.query(`SELECT ${q('Key')} FROM ${t('MessageTemplates')} WHERE ${q('Key')} = ? AND ${q('Channel')} = ? AND ${q('Language')} = ?`, [tpl.key, tpl.channel, tpl.language])).length > 0;
            if (exists) {
                await db.query(
                    `UPDATE ${t('MessageTemplates')} SET ${q('Subject')} = ?, ${q('Text')} = ?, ${q('Html')} = ?, ${q('Version')} = ?, ${q('UpdatedAt')} = ?, ${q('UpdatedBy')} = ? WHERE ${q('Key')} = ? AND ${q('Channel')} = ? AND ${q('Language')} = ?`,
                    [tpl.subject, tpl.text, tpl.html, tpl.version, tpl.updatedAt, tpl.updatedBy, tpl.key, tpl.channel, tpl.language],
                );
            } else {
                await db.query(
                    `INSERT INTO ${t('MessageTemplates')} (${q('Key')}, ${q('Channel')}, ${q('Language')}, ${q('Subject')}, ${q('Text')}, ${q('Html')}, ${q('Version')}, ${q('UpdatedAt')}, ${q('UpdatedBy')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [tpl.key, tpl.channel, tpl.language, tpl.subject, tpl.text, tpl.html, tpl.version, tpl.updatedAt, tpl.updatedBy],
                );
            }
        });
    }

    async deleteTemplate(key: string, channel: Channel, language: string) {
        return this.tx(async (db, t, q) => {
            const where = `${q('Key')} = ? AND ${q('Channel')} = ? AND ${q('Language')} = ?`;
            const exists = (await db.query(`SELECT ${q('Key')} FROM ${t('MessageTemplates')} WHERE ${where}`, [key, channel, language])).length > 0;
            if (exists) await db.query(`DELETE FROM ${t('MessageTemplates')} WHERE ${where}`, [key, channel, language]);
            return exists;
        });
    }

    // --------------------------------------------------------- suppressions

    private static suppression(r: Row): SuppressionRecord {
        return { channel: String(r.Channel) as Channel, address: String(r.Address), reason: String(r.Reason) as SuppressionRecord['reason'], createdAt: toIso(r.CreatedAt) ?? '', detail: str(r.Detail) };
    }

    async getSuppression(channel: Channel, address: string) {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('MessageSuppressions')} WHERE ${q('Channel')} = ? AND ${q('Address')} = ?`, [channel, address]);
            return rows[0] ? SqlMessagingStore.suppression(rows[0]) : undefined;
        });
    }

    async listSuppressions(f: { channel?: Channel; q?: string; skip: number; take: number }) {
        return this.session(async (db, t, q) => {
            const where: string[] = [];
            const params: unknown[] = [];
            if (f.channel) (where.push(`${q('Channel')} = ?`), params.push(f.channel));
            if (f.q) (where.push(`${q('Address')} LIKE ? ESCAPE '!'`), params.push(`%${f.q.toLowerCase().replace(/[!%_]/g, (c) => `!${c}`)}%`));
            const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('MessageSuppressions')}${w}`, params))[0]?.N);
            const page = SqlMessagingStore.page(db.dialect, f.skip, f.take);
            const rows = await db.query<Row>(`SELECT * FROM ${t('MessageSuppressions')}${w} ORDER BY ${q('CreatedAt')} DESC, ${q('Address')}${page.sql}`, [...params, ...page.params]);
            return { items: rows.map(SqlMessagingStore.suppression), total };
        });
    }

    async addSuppression(r: SuppressionRecord) {
        return this.tx(async (db, t, q) => {
            if ((await db.query(`SELECT ${q('Address')} FROM ${t('MessageSuppressions')} WHERE ${q('Channel')} = ? AND ${q('Address')} = ?`, [r.channel, r.address])).length > 0) return false;
            await db.query(`INSERT INTO ${t('MessageSuppressions')} (${q('Channel')}, ${q('Address')}, ${q('Reason')}, ${q('CreatedAt')}, ${q('Detail')}) VALUES (?, ?, ?, ?, ?)`, [r.channel, r.address, r.reason, r.createdAt, r.detail ? r.detail.slice(0, 500) : null]);
            return true;
        });
    }

    async removeSuppression(channel: Channel, address: string) {
        return this.tx(async (db, t, q) => {
            const exists = (await db.query(`SELECT ${q('Address')} FROM ${t('MessageSuppressions')} WHERE ${q('Channel')} = ? AND ${q('Address')} = ?`, [channel, address])).length > 0;
            if (exists) await db.query(`DELETE FROM ${t('MessageSuppressions')} WHERE ${q('Channel')} = ? AND ${q('Address')} = ?`, [channel, address]);
            return exists;
        });
    }

    // ------------------------------------------------------------ providers

    async listProviders() {
        return this.session(async (db, t, q) =>
            (await db.query<Row>(`SELECT * FROM ${t('MessageProviders')} ORDER BY ${q('Priority')}, ${q('Id')}`)).map((r) => ({
                id: String(r.Id),
                type: String(r.Type),
                channels: json<Channel[]>(r.Channels, []),
                settings: json<Record<string, unknown>>(r.Settings, {}),
                priority: num(r.Priority),
                enabled: num(r.Enabled) === 1,
            })),
        );
    }

    async saveProvider(p: ProviderRecord) {
        await this.tx(async (db, t, q) => {
            const exists = (await db.query(`SELECT ${q('Id')} FROM ${t('MessageProviders')} WHERE ${q('Id')} = ?`, [p.id])).length > 0;
            const values = [p.type, JSON.stringify(p.channels), JSON.stringify(p.settings), p.priority, p.enabled ? 1 : 0];
            if (exists) await db.query(`UPDATE ${t('MessageProviders')} SET ${q('Type')} = ?, ${q('Channels')} = ?, ${q('Settings')} = ?, ${q('Priority')} = ?, ${q('Enabled')} = ? WHERE ${q('Id')} = ?`, [...values, p.id]);
            else await db.query(`INSERT INTO ${t('MessageProviders')} (${q('Type')}, ${q('Channels')}, ${q('Settings')}, ${q('Priority')}, ${q('Enabled')}, ${q('Id')}) VALUES (?, ?, ?, ?, ?, ?)`, [...values, p.id]);
        });
    }

    async deleteProvider(id: string) {
        return this.tx(async (db, t, q) => {
            const exists = (await db.query(`SELECT ${q('Id')} FROM ${t('MessageProviders')} WHERE ${q('Id')} = ?`, [id])).length > 0;
            if (exists) await db.query(`DELETE FROM ${t('MessageProviders')} WHERE ${q('Id')} = ?`, [id]);
            return exists;
        });
    }

    // -------------------------------------------------------------- capture

    async addCapture(r: CaptureRecord, attachments?: MessageAttachment[]) {
        await this.tx(async (db, t, q) => {
            await db.query(
                `INSERT INTO ${t('MessageCapture')} (${q('Id')}, ${q('MessageId')}, ${q('Channel')}, ${q('To')}, ${q('Subject')}, ${q('Text')}, ${q('Html')}, ${q('Data')}, ${q('Attachments')}, ${q('CreatedAt')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [r.id, r.messageId, r.channel, JSON.stringify(r.to), r.subject, r.text, r.html, r.data ? JSON.stringify(r.data) : null, r.attachments?.length ? JSON.stringify(r.attachments) : null, r.createdAt],
            );
            await SqlMessagingStore.putAttachments(db, t, q, r.id, attachments);
        });
    }

    private static captureRecord(r: Row): CaptureRecord {
        return {
            id: String(r.Id),
            messageId: String(r.MessageId),
            channel: String(r.Channel) as Channel,
            to: json<string[]>(r.To, []),
            subject: str(r.Subject),
            text: str(r.Text),
            html: str(r.Html),
            data: json<Record<string, unknown> | null>(r.Data, null),
            attachments: json<AttachmentInfo[]>(r.Attachments, []),
            createdAt: toIso(r.CreatedAt) ?? '',
        };
    }

    async getCapture(id: string) {
        return this.session(async (db, t, q) => {
            const rows = await db.query<Row>(`SELECT * FROM ${t('MessageCapture')} WHERE ${q('Id')} = ?`, [id]);
            return rows[0] ? SqlMessagingStore.captureRecord(rows[0]) : undefined;
        });
    }

    async listCapture(skip: number, take: number) {
        return this.session(async (db, t, q) => {
            const page = SqlMessagingStore.page(db.dialect, skip, take);
            const total = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('MessageCapture')}`))[0]?.N);
            const items = (await db.query<Row>(`SELECT * FROM ${t('MessageCapture')} ORDER BY ${q('CreatedAt')} DESC, ${q('Id')} DESC${page.sql}`, page.params)).map((r) => SqlMessagingStore.captureRecord(r));
            return { items, total };
        });
    }

    async deleteCaptureOlderThan(before: string) {
        return this.tx(async (db, t, q) => {
            const n = num((await db.query<Row>(`SELECT COUNT(*) AS ${q('N')} FROM ${t('MessageCapture')} WHERE ${q('CreatedAt')} < ?`, [before]))[0]?.N);
            if (n > 0) {
                await db.query(`DELETE FROM ${t('MessageAttachments')} WHERE ${q('OwnerId')} IN (SELECT ${q('Id')} FROM ${t('MessageCapture')} WHERE ${q('CreatedAt')} < ?)`, [before]);
                await db.query(`DELETE FROM ${t('MessageCapture')} WHERE ${q('CreatedAt')} < ?`, [before]);
            }
            return n;
        });
    }

    async clearCapture() {
        await this.session(async (db, t, q) => {
            await db.query(`DELETE FROM ${t('MessageAttachments')} WHERE ${q('OwnerId')} IN (SELECT ${q('Id')} FROM ${t('MessageCapture')})`);
            await db.query(`DELETE FROM ${t('MessageCapture')}`);
        });
    }
}
