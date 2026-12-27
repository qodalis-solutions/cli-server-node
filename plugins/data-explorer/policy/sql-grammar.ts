import { SqlToken, SqlTokenList, asciiLower } from './sql-lexer';

/*
 * THE RECOGNISER of restricted SQL sources (`allowedObjects`, or masks and drops in `strict` masking).
 *
 * The rule: a text is accepted only if ALL of it is read by the small positive grammar below. A construct the grammar does not model is not skipped:
 * the text is refused, with the first construct it could not follow and the form that is accepted. The grammar is a recursive-descent parser over
 * the tokens of ONE reading of the text (see `sqlReadingsFor`); the caller runs it under every reading of the source's dialect and accepts a text
 * only when every reading accepts it. The parser keeps facts (objects, column mentions, `*` items, bare names, positional references, JSON
 * operators); `sql-restricted.ts` judges them against the source's rules.
 *
 * Linear: every token is consumed once; the only look-ahead is bounded by MAX_DEPTH. Nesting deeper than MAX_DEPTH is refused (no recursion
 * past it, so no stack overflow).
 */

export type GrammarDialect = 'postgres' | 'mssql' | 'mysql' | 'sqlite';

/** One part of a name: the text without quotes, and whether it was quoted. */
export interface NamePart {
    text: string;
    quoted: boolean;
}

/** A table, view or other relation the text reads or writes (never a CTE of the text). */
export interface ObjectRef {
    parts: NamePart[];
    /** The index of its first token. */
    at: number;
}

/** A mention of a column by name (a bare name, or the last part of a dotted one). */
export interface Mention {
    name: string;
    /** Whether it is a plain item of the outermost select (decided when the statement ends). */
    plain: boolean;
    at: number;
    /** Where it stands ("in WHERE", "in an expression", ...). */
    clause: string;
    /** How it was used when it is no plain item: `qualifier` (a method or field of it: `email.value(...)`), `field` (`(x).email`). */
    use?: 'column' | 'qualifier' | 'field' | 'alias';
    /** The name written right before it and a dot (`u` in `u.email`), and the scope it was written in. */
    qual?: string;
    scope?: Scope;
}

/** A `*` or `alias.*`. */
export interface StarFact {
    at: number;
    /** A complete plain item of the outermost select (decided when the statement ends). */
    plain: boolean;
    /** Allowed anywhere: `COUNT(*)`, or the select list directly inside `EXISTS (...)`. */
    exempt: boolean;
    text: string;
}

/** A bare name used as a value: a column, or (when it names a table or alias of the scope) a whole row. */
export interface BareRef {
    name: string;
    at: number;
    scope: Scope;
}

/** `ORDER BY 2`, `GROUP BY 2`. */
export interface Positional {
    kind: 'ORDER BY' | 'GROUP BY' | 'DISTINCT ON';
    /** The position, or undefined for a numeric expression that can point at any item (`1 + 1`, `-2`). */
    n: number | undefined;
    at: number;
    select: SelectInfo | undefined;
}

export interface SelectItemInfo {
    kind: 'star' | 'column' | 'other';
    mention?: Mention;
}

export interface SelectInfo {
    items: SelectItemInfo[];
}

export class Scope {
    readonly rows = new Set<string>();
    constructor(readonly parent?: Scope) {}
    has(name: string): boolean {
        for (let s: Scope | undefined = this; s; s = s.parent) if (s.rows.has(name)) return true;
        return false;
    }
}

export interface JsonFact {
    at: number;
    what: string;
}

export interface Recognition {
    ok: true;
    objects: ObjectRef[];
    mentions: Mention[];
    stars: StarFact[];
    bareRefs: BareRef[];
    /** Names written before a dot (a table, alias or schema; a masked column used as a qualifier when it names none of the scope). */
    qualifiers: BareRef[];
    /** The indices of `NATURAL` joins. */
    naturals: number[];
    /** The indices of the column lists of CTEs (`WITH x(a, b) AS`): they rename columns. */
    aliasLists: number[];
    positionals: Positional[];
    json: JsonFact[];
    /** The text writes (INSERT, UPDATE, DELETE). */
    write: boolean;
    /** Whether a set operation stands at the top level of the statement. */
    setOperation: boolean;
}

export interface Refusal {
    ok: false;
    /** The refusal, as a sentence (names the construct and the accepted form). */
    error: string;
    /** The statement does not start with a word this grammar models: the caller may fall back. */
    unmodelled?: boolean;
}

export const MAX_DEPTH = 64;
/** A name with more parts than this (server.database.schema.table) is refused. */
export const MAX_NAME_PARTS_FOLLOWED = 3;

// ── Words ────────────────────────────────────────────────────────────

/** Structural words: never an unquoted alias, name or operand (unless the dialect lists them in {@link BARE_ALIAS_OK}). */
const STRUCTURAL: ReadonlySet<string> = new Set([
    'SELECT', 'FROM', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'FOR', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'JOIN', 'INNER',
    'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'ON', 'USING', 'WINDOW', 'QUALIFY', 'RETURNING', 'INTO', 'WITH', 'VALUES', 'SET', 'AS', 'AND', 'OR', 'NOT',
    'IS', 'IN', 'LIKE', 'ILIKE', 'BETWEEN', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'ESCAPE', 'COLLATE', 'OVER', 'FILTER', 'WITHIN', 'OUTER', 'APPLY', 'PIVOT',
    'UNPIVOT', 'OPTION', 'TABLESAMPLE', 'LATERAL', 'STRAIGHT_JOIN', 'DISTINCT', 'ALL', 'ANY', 'SOME', 'EXISTS', 'ASC', 'DESC', 'XOR', 'ONLY', 'TABLE', 'DEFAULT',
]);

/** The reserved words of SQL Server (Microsoft list): the only structural words there (the others are names: `SELECT 1 limit`). */
const TSQL_RESERVED: ReadonlySet<string> = new Set([
    'ADD', 'ALL', 'ALTER', 'AND', 'ANY', 'AS', 'ASC', 'AUTHORIZATION', 'BACKUP', 'BEGIN', 'BETWEEN', 'BREAK', 'BROWSE', 'BULK', 'BY', 'CASCADE',
    'CASE', 'CHECK', 'CHECKPOINT', 'CLOSE', 'CLUSTERED', 'COALESCE', 'COLLATE', 'COLUMN', 'COMMIT', 'COMPUTE', 'CONSTRAINT', 'CONTAINS',
    'CONTAINSTABLE', 'CONTINUE', 'CONVERT', 'CREATE', 'CROSS', 'CURRENT', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER',
    'CURSOR', 'DATABASE', 'DBCC', 'DEALLOCATE', 'DECLARE', 'DEFAULT', 'DELETE', 'DENY', 'DESC', 'DISTINCT', 'DISTRIBUTED', 'DOUBLE', 'DROP',
    'ELSE', 'END', 'ERRLVL', 'ESCAPE', 'EXCEPT', 'EXEC', 'EXECUTE', 'EXISTS', 'EXIT', 'EXTERNAL', 'FETCH', 'FILE', 'FILLFACTOR', 'FOR', 'FOREIGN',
    'FREETEXT', 'FREETEXTTABLE', 'FROM', 'FULL', 'FUNCTION', 'GOTO', 'GRANT', 'GROUP', 'HAVING', 'HOLDLOCK', 'IDENTITY', 'IDENTITY_INSERT',
    'IDENTITYCOL', 'IF', 'IN', 'INDEX', 'INNER', 'INSERT', 'INTERSECT', 'INTO', 'IS', 'JOIN', 'KEY', 'KILL', 'LEFT', 'LIKE', 'LINENO', 'MERGE',
    'NATIONAL', 'NOCHECK', 'NONCLUSTERED', 'NOT', 'NULL', 'NULLIF', 'OF', 'OFF', 'OFFSETS', 'ON', 'OPEN', 'OPENDATASOURCE', 'OPENQUERY',
    'OPENROWSET', 'OPENXML', 'OPTION', 'OR', 'ORDER', 'OUTER', 'OVER', 'PERCENT', 'PIVOT', 'PLAN', 'PRECISION', 'PRIMARY', 'PRINT', 'PROC',
    'PROCEDURE', 'PUBLIC', 'RAISERROR', 'READ', 'READTEXT', 'RECONFIGURE', 'REFERENCES', 'REPLICATION', 'RESTORE', 'RESTRICT', 'RETURN',
    'REVERT', 'REVOKE', 'RIGHT', 'ROLLBACK', 'ROWCOUNT', 'ROWGUIDCOL', 'RULE', 'SAVE', 'SCHEMA', 'SECURITYAUDIT', 'SELECT', 'SESSION_USER',
    'SET', 'SETUSER', 'SHUTDOWN', 'SOME', 'STATISTICS', 'SYSTEM_USER', 'TABLE', 'TABLESAMPLE', 'TEXTSIZE', 'THEN', 'TO', 'TOP', 'TRAN',
    'TRANSACTION', 'TRIGGER', 'TRUNCATE', 'TRY_CONVERT', 'TSEQUAL', 'UNION', 'UNIQUE', 'UNPIVOT', 'UPDATE', 'UPDATETEXT', 'USE', 'USER',
    'VALUES', 'VARYING', 'VIEW', 'WAITFOR', 'WHEN', 'WHERE', 'WHILE', 'WITH', 'WRITETEXT',
]);

/**
 * The structural words a dialect takes as a BARE table or item alias (live: PostgreSQL 17, MySQL 8.4, SQLite 3, SQL Server 2019 on Azure SQL Edge,
 * `SELECT 1 FROM t <word>`): the others are reserved there. Read with {@link isAliasWord}.
 */
const BARE_ALIAS_OK: Readonly<Record<GrammarDialect, ReadonlySet<string>>> = {
    postgres: new Set(['SET', 'VALUES', 'OPTION', 'QUALIFY']),
    mysql: new Set(['FULL', 'OFFSET', 'RETURNING']),
    sqlite: new Set(['OFFSET', 'WINDOW', 'FETCH', 'FOR', 'TABLESAMPLE', 'WITH', 'QUALIFY', 'OPTION']),
    mssql: new Set(),
};

/** What an unquoted word may be where a value stands although it is structural: constants of the SQL standard. */
const CONSTANT_WORDS: ReadonlySet<string> = new Set([
    'NULL', 'TRUE', 'FALSE', 'UNKNOWN', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'LOCALTIME', 'LOCALTIMESTAMP', 'CURRENT_USER', 'SESSION_USER',
    'USER', 'SYSTEM_USER', 'CURRENT_CATALOG', 'CURRENT_SCHEMA', 'CURRENT_ROLE', 'DEFAULT',
]);

/**
 * The words of {@link CONSTANT_WORDS} (and the neighbours that look like them) that a COLUMN may be named, per dialect, verified live on 2026-12-27
 * (PostgreSQL 17, MySQL 8.4, SQLite 3, SQL Server 2019 on Azure SQL Edge): `CREATE TABLE t ("word" text)` then `SELECT word FROM t` unquoted returns the
 * column. Where the engine reads such a word as a column, the grammar reads it as one too (a mention a mask rule applies to). The other constants
 * (`NULL`, `CURRENT_DATE`, `CURRENT_TIME`, `CURRENT_TIMESTAMP`, `DEFAULT`, and per dialect `USER`, `CURRENT_USER`, ... where the engine answers its own value)
 * stay constants. The table is in the README of the grammar's follow-up (Follow-up 8).
 */
const COLUMN_WORDS: Readonly<Record<GrammarDialect, ReadonlySet<string>>> = {
    postgres: new Set(['UNKNOWN', 'VALUE', 'VALUES', 'CURRENT', 'ROW']),
    mysql: new Set(['USER', 'SESSION_USER', 'SYSTEM_USER', 'CURRENT_ROLE', 'CURRENT_CATALOG', 'CURRENT_SCHEMA', 'UNKNOWN', 'VALUE', 'CURRENT']),
    mssql: new Set(['CURRENT_ROLE', 'CURRENT_CATALOG', 'UNKNOWN', 'TRUE', 'FALSE', 'LOCALTIME', 'LOCALTIMESTAMP', 'VALUE', 'ROW']),
    sqlite: new Set(['USER', 'CURRENT_USER', 'SESSION_USER', 'SYSTEM_USER', 'CURRENT_ROLE', 'CURRENT_CATALOG', 'CURRENT_SCHEMA', 'UNKNOWN', 'TRUE', 'FALSE', 'LOCALTIME', 'LOCALTIMESTAMP', 'VALUE', 'CURRENT', 'ROW']),
};

/**
 * The typed-literal words (`date '2020-01-01'`, `uuid '...'`) a dialect has (live): PostgreSQL every one of {@link TYPED_LITERAL_WORDS}; MySQL only `DATE`,
 * `TIME` and `TIMESTAMP`; SQL Server and SQLite none (there `date 'x'` is the column `date` with the alias `'x'`).
 */
const MYSQL_TYPED_LITERALS: ReadonlySet<string> = new Set(['DATE', 'TIME', 'TIMESTAMP']);

/** SQL Server table hints, the only ones read: `WITH (hint, ...)`, or one of them alone in parentheses (live: `(NOLOCK)` works, `(NOLOCK, ROWLOCK)` does not). */
export const TSQL_TABLE_HINTS: ReadonlySet<string> = new Set([
    'NOLOCK', 'READUNCOMMITTED', 'READCOMMITTED', 'READCOMMITTEDLOCK', 'REPEATABLEREAD', 'SERIALIZABLE', 'HOLDLOCK', 'UPDLOCK', 'XLOCK', 'TABLOCK',
    'TABLOCKX', 'PAGLOCK', 'ROWLOCK', 'NOWAIT', 'READPAST', 'SNAPSHOT', 'NOEXPAND', 'FORCESEEK', 'FORCESCAN', 'KEEPIDENTITY', 'KEEPDEFAULTS', 'IGNORE_CONSTRAINTS',
    'IGNORE_TRIGGERS',
]);

const OPERATORS: ReadonlySet<string> = new Set([
    '+', '-', '*', '/', '%', '^', '&', '|', '~', '#', '<', '>', '=', '==', '<>', '!=', '<=', '>=', '<=>', '<<', '>>', '||', '->', '->>', '#>', '#>>', '@>', '<@',
    '?', '?|', '?&', '@?', '@@', '~*', '!~', '!~*', '~~', '!~~', '~~*', '!~~*', '&&', '<->', '<#>', '^@', '<<=', '>>=', '&<', '&>', '-|-', '<%', '%>', ':=',
]);
const JSON_OPERATORS: ReadonlySet<string> = new Set(['->', '->>', '#>', '#>>', '@>', '<@', '?', '?|', '?&', '@?', '@@']);
const COMPARISONS: ReadonlySet<string> = new Set(['=', '==', '<>', '!=', '<', '>', '<=', '>=', '<=>']);
const PREFIX_OPERATORS: ReadonlySet<string> = new Set(['-', '+', '~', '!']);
/** PostgreSQL's prefix operators beyond {@link PREFIX_OPERATORS}: `@` (absolute value; `@@` is two of them): `@id` is an operator and the column `id`, no parameter. */
const PG_PREFIX_OPERATORS: ReadonlySet<string> = new Set(['@']);
/** The query hints of `OPTION (...)` in SQL Server (one hint, or several joined by commas): `RECOMPILE`, `MAXDOP n`, `FORCE ORDER`, ... */
const TSQL_QUERY_HINTS: readonly (readonly string[])[] = [
    ['RECOMPILE'], ['MAXDOP', '#'], ['FAST', '#'], ['MAXRECURSION', '#'], ['FORCE', 'ORDER'], ['KEEP', 'PLAN'], ['KEEPFIXED', 'PLAN'], ['EXPAND', 'VIEWS'], ['ROBUST', 'PLAN'],
    ['HASH', 'GROUP'], ['ORDER', 'GROUP'], ['HASH', 'UNION'], ['MERGE', 'UNION'], ['CONCAT', 'UNION'], ['HASH', 'JOIN'], ['LOOP', 'JOIN'], ['MERGE', 'JOIN'],
    ['FORCE', 'EXTERNALPUSHDOWN'], ['DISABLE', 'EXTERNALPUSHDOWN'], ['OPTIMIZE', 'FOR', 'UNKNOWN'], ['NO_PERFORMANCE_SPOOL'],
];
const TYPED_LITERAL_WORDS: ReadonlySet<string> = new Set([
    'DATE', 'TIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIMETZ', 'INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'TEXT', 'VARCHAR', 'CHAR', 'BOOLEAN', 'BOOL', 'NUMERIC',
    'DECIMAL', 'FLOAT', 'REAL', 'JSON', 'JSONB', 'UUID', 'BYTEA', 'BIT', 'XML', 'MONEY',
]);
const INTERVAL_UNITS: ReadonlySet<string> = new Set([
    'YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'MICROSECOND', 'MILLISECOND', 'YEARS', 'MONTHS', 'WEEKS', 'DAYS', 'HOURS', 'MINUTES',
    'SECONDS', 'YEAR_MONTH', 'DAY_HOUR', 'DAY_MINUTE', 'DAY_SECOND', 'DAY_MICROSECOND', 'HOUR_MINUTE', 'HOUR_SECOND', 'HOUR_MICROSECOND', 'MINUTE_SECOND',
    'MINUTE_MICROSECOND', 'SECOND_MICROSECOND',
]);
const MYSQL_SELECT_MODIFIERS: ReadonlySet<string> = new Set(['SQL_NO_CACHE', 'SQL_CACHE', 'SQL_CALC_FOUND_ROWS', 'HIGH_PRIORITY', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT', 'SQL_BUFFER_RESULT', 'DISTINCTROW']);
/** Cast targets that name an object from a string: the cast resolves a hidden table, function, role or type by name. */
const REG_TYPE = /^reg(class|proc|procedure|oper|operator|type|role|namespace|config|dictionary|collation)$/i;

/** The words that may stand right after an alias: clause and join words (they show the word before was an alias). */
const ALIAS_FOLLOWERS: ReadonlySet<string> = new Set([
    'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'STRAIGHT_JOIN', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'EXCEPT',
    'INTERSECT', 'WINDOW', 'FETCH', 'FOR', 'ON', 'USING', 'FROM', 'INTO', 'RETURNING',
]);

const isW = (t: SqlToken | undefined, value: string): boolean => t?.kind === 'word' && t.value === value;
const isP = (t: SqlToken | undefined, value: string): boolean => t?.kind === 'punct' && t.value === value;
const isNameTok = (t: SqlToken | undefined): boolean => t?.kind === 'word' || t?.kind === 'ident';

class Stop {
    constructor(readonly error: string, readonly unmodelled = false) {}
}

/** The name written for a token in a message. */
function show(t: SqlToken | undefined): string {
    if (!t) return 'the end of the text';
    if (t.kind === 'literal') return t.value === 'S' ? 'a string literal' : `the number ${t.raw}`;
    const text = t.kind === 'ident' ? `"${t.raw}"` : t.raw;
    return `\`${text.length > 40 ? `${text.slice(0, 40)}...` : text}\``;
}

/**
 * The message of a text the recogniser failed on for a reason of its own (a bug, a stack overflow): the text is refused, never accepted and never
 * answered with a server error.
 */
export const INTERNAL_REFUSAL = 'This source only accepts queries its checks fully understand: the checks could not read this text to the end (an internal limit; make the query shorter or simpler)';

/**
 * Recognises one statement. `parameterNames` are the names of the request's parameters: on PostgreSQL the binder rewrites `@name` to `$n` for exactly
 * these names before the text reaches the server, so only they are parameters; any other `@name` is the prefix operator `@` (absolute value) and a column.
 * Any error of the recogniser itself refuses the text ({@link INTERNAL_REFUSAL}).
 */
export function recognise(tokens: SqlTokenList, dialect: GrammarDialect, tsqlWords: boolean = dialect === 'mssql', parameterNames?: ReadonlySet<string>): Recognition | Refusal {
    try {
        const parser = new Parser(tokens, dialect, tsqlWords, parameterNames);
        return parser.statement();
    } catch (e) {
        if (e instanceof Stop) return { ok: false, error: e.error, unmodelled: e.unmodelled };
        return { ok: false, error: INTERNAL_REFUSAL };
    }
}

interface Cte {
    text: string;
    quoted: boolean;
}

class Parser {
    private p = 0;
    private depth = 0;
    private clause = 'the query';
    private readonly objects: ObjectRef[] = [];
    private readonly mentions: Mention[] = [];
    private readonly stars: StarFact[] = [];
    private readonly bareRefs: BareRef[] = [];
    private readonly qualifiers: BareRef[] = [];
    private readonly naturals: number[] = [];
    private readonly aliasLists: number[] = [];
    private readonly positionals: Positional[] = [];
    private readonly json: JsonFact[] = [];
    /** CTE names of the enclosing queries, innermost last. */
    private readonly cteLevels: Map<string, Cte>[] = [];
    private write = false;
    private setOperation = false;
    private readonly pg: boolean;
    private readonly my: boolean;
    private readonly ms: boolean;
    private readonly lite: boolean;
    private readonly alias: ReadonlySet<string>;
    private readonly structural: ReadonlySet<string>;
    private scope = new Scope();
    /** The plain-item candidates of the outermost select (set while its items are read). */
    private candidates: { mention?: Mention; star?: StarFact }[] = [];
    private outermostInfo: SelectInfo | undefined;

    constructor(private readonly t: SqlTokenList, private readonly dialect: GrammarDialect, tsqlWords: boolean, private readonly parameterNames?: ReadonlySet<string>) {
        this.pg = dialect === 'postgres';
        this.my = dialect === 'mysql';
        this.ms = dialect === 'mssql';
        this.lite = dialect === 'sqlite';
        this.alias = BARE_ALIAS_OK[dialect];
        this.structural = tsqlWords ? TSQL_RESERVED : STRUCTURAL;
    }

    // ── Plumbing ─────────────────────────────────────────────────────

    private get tok(): SqlToken | undefined {
        return this.t[this.p];
    }
    private at(k: number): SqlToken | undefined {
        return this.t[this.p + k];
    }
    private word(value: string, k = 0): boolean {
        return isW(this.t[this.p + k], value);
    }
    private punct(value: string, k = 0): boolean {
        return isP(this.t[this.p + k], value);
    }
    private adjacent(k: number): boolean {
        const a = this.t[this.p + k];
        const b = this.t[this.p + k + 1];
        return !!a && !!b && a.end !== undefined && a.end === b.start;
    }

    /** The refusal: the construct (the token where the grammar stopped), where, and what was expected there. */
    private fail(expected: string, token: SqlToken | undefined = this.tok): never {
        const where = token?.start !== undefined ? ` at position ${token.start + 1}` : '';
        throw new Stop(`This source only accepts queries its checks fully understand: they cannot follow ${show(token)}${where} (expected ${expected}). Write the query with the forms the README of the data explorer lists under "What strict mode accepts"`);
    }

    private enter(): void {
        if (++this.depth > MAX_DEPTH) {
            throw new Stop(`This source only accepts queries its checks fully understand: the text nests parentheses, subqueries or expressions more than ${MAX_DEPTH} levels deep (flatten it)`);
        }
    }
    private leave(): void {
        this.depth--;
    }

    private expectPunct(value: string, expected = `\`${value}\``): void {
        if (!this.punct(value)) this.fail(expected);
        this.p++;
    }
    private expectWord(value: string, expected = `\`${value}\``): void {
        if (!this.word(value)) this.fail(expected);
        this.p++;
    }

    private withClause<T>(clause: string, run: () => T): T {
        const before = this.clause;
        this.clause = clause;
        try {
            return run();
        } finally {
            this.clause = before;
        }
    }

    private isStructural(t: SqlToken): boolean {
        return t.kind === 'word' && this.structural.has(t.value) && !this.alias.has(t.value);
    }
    /** A word or a quoted name that may be a bare alias. */
    private isAliasToken(t: SqlToken | undefined): boolean {
        if (!t) return false;
        if (t.kind === 'ident') return true;
        return t.kind === 'word' && !this.isStructural(t);
    }

    // ── Statement ────────────────────────────────────────────────────

    statement(): Recognition {
        const first = this.tok;
        if (!first) throw new Stop('This source only accepts queries its checks fully understand: the text is empty', true);
        if (first.kind === 'punct' && first.value === '(') {
            this.queryTop();
        } else if (first.kind === 'word') {
            switch (first.value) {
                case 'SELECT':
                case 'VALUES':
                    this.queryTop();
                    break;
                case 'WITH':
                    this.withStatement();
                    break;
                case 'INSERT':
                    this.insert();
                    break;
                case 'REPLACE':
                    if (this.my || this.lite) this.insert();
                    else throw new Stop('', true);
                    break;
                case 'UPDATE':
                    this.update();
                    break;
                case 'EXPLAIN':
                    // Never modelled: a plan of a text is no query the checks follow (the explain operation is the way; it never runs the statement)
                    throw new Stop('', true);
                case 'DELETE':
                    this.delete();
                    break;
                default:
                    throw new Stop('', true);
            }
        } else {
            throw new Stop('', true);
        }
        if (this.punct(';')) this.p++;
        if (this.p < this.t.length) {
            const next = this.tok;
            throw new Stop(
                `This source only accepts queries its checks fully understand: they cannot follow ${show(next)} at position ${(next?.start ?? 0) + 1} after the end of the statement (run ONE statement, optionally ended by \`;\`)`,
            );
        }
        this.finalise();
        return {
            ok: true,
            objects: this.objects,
            mentions: this.mentions,
            stars: this.stars,
            bareRefs: this.bareRefs,
            qualifiers: this.qualifiers,
            naturals: this.naturals,
            aliasLists: this.aliasLists,
            positionals: this.positionals,
            json: this.json,
            write: this.write,
            setOperation: this.setOperation,
        };
    }

    private finalise(): void {
        // A set operation at the top: no select is "the outermost one" whose items come back by their own names
        if (this.setOperation) return;
        for (const c of this.candidates) {
            if (c.mention) c.mention.plain = true;
            if (c.star) c.star.plain = true;
        }
    }

    private withStatement(): void {
        const level = this.withPrefix();
        try {
            const next = this.tok;
            if (isW(next, 'SELECT') || isW(next, 'VALUES') || isP(next, '(')) {
                this.queryTop();
            } else if (isW(next, 'INSERT')) {
                this.insert();
            } else if (isW(next, 'UPDATE')) {
                this.update();
            } else if (isW(next, 'DELETE')) {
                this.delete();
            } else {
                this.fail('SELECT, INSERT, UPDATE or DELETE after the WITH list');
            }
        } finally {
            this.cteLevels.splice(this.cteLevels.indexOf(level), 1);
        }
    }

    /** `WITH [RECURSIVE] name [(columns)] AS [[NOT] MATERIALIZED] (query) {, ...}`; pushes and returns the CTE level (the caller pops it). */
    private withPrefix(): Map<string, Cte> {
        this.expectWord('WITH');
        const recursive = this.word('RECURSIVE');
        if (recursive) this.p++;
        const level = new Map<string, Cte>();
        this.cteLevels.push(level);
        // Where a CTE's own name is the CTE inside its body (live, 2026-12-27): WITH RECURSIVE, SQL Server (implicitly) and SQLite; in PostgreSQL and MySQL
        // without RECURSIVE the name inside the body is the real table
        const selfVisible = recursive || this.ms || this.lite;
        for (;;) {
            const n = this.tok;
            if (!n || !(n.kind === 'ident' || (n.kind === 'word' && !this.isStructural(n)))) this.fail('a CTE name');
            const cte: Cte = { text: n!.raw, quoted: n!.kind === 'ident' };
            this.nameMention(this.p, n!.raw);
            this.p++;
            if (this.punct('(')) {
                // The column names of the CTE
                this.aliasLists.push(this.p);
                this.p++;
                for (;;) {
                    if (!isNameTok(this.tok)) this.fail('a column name');
                    this.p++;
                    if (this.punct(',')) {
                        this.p++;
                        continue;
                    }
                    break;
                }
                this.expectPunct(')');
            }
            this.expectWord('AS');
            if (this.word('NOT') && this.word('MATERIALIZED', 1)) this.p += 2;
            else if (this.word('MATERIALIZED')) this.p++;
            const key = cteKey(cte.text, cte.quoted);
            if (selfVisible) level.set(key, cte);
            this.expectPunct('(');
            if (this.word('INSERT') || this.word('UPDATE') || this.word('DELETE') || this.word('MERGE')) this.fail('a SELECT (a data-modifying CTE is not accepted)');
            this.withClause('a CTE', () => this.querySub());
            this.expectPunct(')');
            level.set(key, cte);
            if (this.punct(',')) {
                this.p++;
                continue;
            }
            break;
        }
        return level;
    }

    // ── Queries ──────────────────────────────────────────────────────

    /** The statement's query (`top`: its first select is the outermost one). */
    private queryTop(): void {
        this.query(true, false);
    }

    /** A query inside parentheses or a CTE: never the outermost. */
    private querySub(exists = false): void {
        this.enter();
        const outer = this.scope;
        this.scope = new Scope(outer);
        try {
            if (this.word('WITH')) {
                const level = this.withPrefix();
                this.query(false, exists);
                this.cteLevels.splice(this.cteLevels.indexOf(level), 1);
            } else {
                this.query(false, exists);
            }
        } finally {
            this.scope = outer;
            this.leave();
        }
    }

    /**
     * query := term { (UNION [ALL|DISTINCT] | INTERSECT [ALL|DISTINCT] | EXCEPT [ALL|DISTINCT]) term } [ORDER BY ...] [LIMIT ...] [OFFSET ...] [FETCH ...]
     * term := select | VALUES rows | '(' query ')'
     */
    private query(top: boolean, exists: boolean): void {
        let single: SelectInfo | undefined;
        let terms = 0;
        let isSelect = false;
        for (;;) {
            const isFirst = terms === 0;
            const info = this.queryTerm(top && isFirst, exists);
            terms++;
            if (isFirst) {
                single = info;
                isSelect = info !== undefined;
            }
            const t = this.tok;
            if (t?.kind === 'word' && (t.value === 'UNION' || t.value === 'INTERSECT' || t.value === 'EXCEPT' || (t.value === 'MINUS' && !this.pg && !this.ms))) {
                if (top || this.depth === 0) this.setOperation = true;
                this.p++;
                if (this.word('ALL') || this.word('DISTINCT')) this.p++;
                continue;
            }
            break;
        }
        if (terms > 1) single = undefined;
        this.queryTail(isSelect ? single : undefined);
    }

    private queryTerm(top: boolean, exists: boolean): SelectInfo | undefined {
        const t = this.tok;
        if (isP(t, '(')) {
            // A parenthesised query: only when a query starts after the run of parentheses
            let k = 1;
            while (isP(this.at(k), '(')) {
                if (++k > MAX_DEPTH) this.fail(`nesting of at most ${MAX_DEPTH} parentheses`);
            }
            if (!(isW(this.at(k), 'SELECT') || isW(this.at(k), 'WITH') || isW(this.at(k), 'VALUES'))) this.fail('a query in parentheses (SELECT, WITH or VALUES)');
            this.p++;
            this.querySub(exists);
            this.expectPunct(')');
            return undefined;
        }
        if (isW(t, 'VALUES')) {
            this.p++;
            this.withClause('a VALUES list', () => {
                for (;;) {
                    if (this.word('ROW') && this.my) this.p++;
                    this.expectPunct('(');
                    this.exprList(')');
                    if (this.punct(',')) {
                        this.p++;
                        continue;
                    }
                    break;
                }
            });
            return undefined;
        }
        if (isW(t, 'SELECT')) return this.select(top, exists);
        return this.fail('SELECT, VALUES or a query in parentheses');
    }

    private select(top: boolean, exists: boolean): SelectInfo {
        this.expectWord('SELECT');
        const info: SelectInfo = { items: [] };
        // Modifiers
        for (;;) {
            const t = this.tok;
            if (!t || t.kind !== 'word') break;
            if (t.value === 'ALL') {
                this.p++;
            } else if (t.value === 'DISTINCT') {
                this.p++;
                if (this.pg && this.word('ON')) {
                    this.p++;
                    this.expectPunct('(');
                    this.withClause('DISTINCT ON', () => {
                        this.orderOrGroupList('DISTINCT ON', info, top);
                        this.expectPunct(')');
                    });
                }
            } else if (this.my && (MYSQL_SELECT_MODIFIERS.has(t.value) || t.value === 'STRAIGHT_JOIN')) {
                this.p++;
            } else if (this.ms && t.value === 'TOP') {
                this.p++;
                this.withClause('TOP', () => {
                    if (this.punct('(')) {
                        this.p++;
                        this.enter();
                        this.expr();
                        this.leave();
                        this.expectPunct(')');
                    } else if (this.tok?.kind === 'literal' && this.tok.value === 'N') {
                        this.p++;
                    } else if (this.punct('@')) {
                        this.parameter();
                    } else {
                        this.fail('a number, a parameter or `(expression)` after TOP');
                    }
                });
                if (this.word('PERCENT')) this.p++;
                if (this.word('WITH') && this.word('TIES', 1)) this.p += 2;
            } else break;
        }
        // Items
        const inScope = this.scope;
        const starsBefore = this.stars.length;
        this.withClause('the select list', () => this.selectItems(info, top, exists, []));
        // The select list of an EXISTS subquery is exempt for a lone `*` only: any other item next to it is read like anywhere else
        if (exists && info.items.length > 1) for (let k = starsBefore; k < this.stars.length; k++) this.stars[k].exempt = false;
        if (this.word('INTO')) this.fail('no INTO (SELECT ... INTO copies data into a table; read the rows with a plain SELECT)');
        if (this.word('FROM')) {
            this.p++;
            this.withClause('FROM', () => this.fromList(inScope));
        }
        if (this.word('WHERE')) {
            this.p++;
            this.withClause('WHERE', () => this.expr());
        }
        if (this.word('GROUP') && this.word('BY', 1)) {
            this.p += 2;
            this.withClause('GROUP BY', () => {
                if (this.word('ALL') || this.word('DISTINCT')) this.p++;
                this.orderOrGroupList('GROUP BY', info, top);
            });
            if (this.word('WITH') && (this.word('ROLLUP', 1) || this.word('CUBE', 1))) this.p += 2;
        }
        if (this.word('HAVING')) {
            this.p++;
            this.withClause('HAVING', () => this.expr());
        }
        if (this.word('WINDOW') && (this.pg || this.my || this.lite) && isNameTok(this.at(1)) && this.word('AS', 2)) {
            this.p++;
            this.withClause('WINDOW', () => {
                for (;;) {
                    if (!isNameTok(this.tok)) this.fail('a window name');
                    this.p++;
                    this.expectWord('AS');
                    this.expectPunct('(');
                    this.windowSpec();
                    if (this.punct(',')) {
                        this.p++;
                        continue;
                    }
                    break;
                }
            });
        }
        if (top) this.outermostInfo = info;
        return info;
    }

    /**
     * items := item { ',' item }
     * item := '*' | name '.' '*' | [alias '='] expr [[AS] alias]      (`alias =` is SQL Server's)
     * `ends`: the words/puncts that may follow a complete plain item (for RETURNING and OUTPUT lists more than a select's).
     */
    private selectItems(info: SelectInfo, candidate: boolean, exists: boolean, ends: string[]): void {
        for (;;) {
            this.selectItem(info, candidate, exists, ends);
            if (this.punct(',')) {
                this.p++;
                continue;
            }
            break;
        }
    }

    private selectItem(info: SelectInfo, candidate: boolean, exists: boolean, ends: string[]): void {
        const start = this.tok;
        const startAt = this.p;
        // A bare `*`
        if (isP(start, '*')) {
            this.p++;
            const star = this.starFact(startAt, '*', exists);
            const plain = this.itemEnds(ends);
            info.items.push({ kind: 'star' });
            if (candidate && plain) this.candidates.push({ star });
            return;
        }
        // SQL Server: `alias = expression`
        let aliased = false;
        if (this.ms && (isNameTok(start) || start?.kind === 'literal') && this.punct('=', 1) && !this.punct('=', 2) && !this.punct('>', 2)) {
            if (start!.kind === 'word' && this.structural.has(start!.value)) this.fail('an alias before `=`');
            this.aliasMention(start!);
            this.p += 2;
            aliased = true;
        }
        const summary = this.expr();
        if (summary.k === 'star') {
            // `alias.*`: a complete item (nothing before or after it within the item)
            const plain = !aliased && this.itemEnds(ends);
            // The lone `alias.*` of an EXISTS select list is discarded like its `*` (nothing is applied to it: a cast, a call or an operator makes it no complete item)
            if (exists && plain) summary.star.exempt = true;
            info.items.push({ kind: 'star' });
            if (candidate && plain) this.candidates.push({ star: summary.star });
            return;
        }
        // Alias
        let hasAlias = aliased;
        if (this.word('AS')) {
            this.p++;
            const a = this.tok;
            if (a && (isNameTok(a) || (a.kind === 'literal' && a.value === 'S' && !this.pg)) && !(a.kind === 'word' && this.isStructural(a))) {
                this.aliasMention(a);
                this.p++;
            } else this.fail('an alias after AS');
            hasAlias = true;
        } else {
            const a = this.tok;
            if (a && (this.isAliasToken(a) || (a.kind === 'literal' && a.value === 'S' && !this.pg)) && this.aliasWordOk(a, true)) {
                this.aliasMention(a);
                this.p++;
                hasAlias = true;
            }
        }
        if (summary.k === 'col') {
            info.items.push({ kind: 'column', mention: summary.mention });
            if (candidate && !hasAlias && this.itemEnds(ends)) this.candidates.push({ mention: summary.mention });
        } else {
            info.items.push({ kind: 'other' });
        }
    }

    /** An alias of a select item is a name a result column goes by: an alias that is a masked column's name is a mention of it (refused as one). */
    private aliasMention(t: SqlToken): void {
        this.nameMention(this.p, t.kind === 'literal' ? t.raw.slice(1, -1) : t.raw);
    }

    /**
     * A name that stands as an alias (a column alias, a table or derived-table alias, a CTE name): the result and the scope go by it, so an alias that
     * is a masked or dropped column's name is a mention of that column that is no plain item: refused on a source that masks.
     */
    private nameMention(at: number, name: string): void {
        const m = this.mention(at, name, 'alias');
        m.clause = 'an alias';
    }

    /**
     * A structural word the dialect still takes as a bare alias (`FROM t option, u`) is an alias only where what follows shows it: `,`, `)`, `;`, the end of
     * the text or a clause or join word (`FROM t window w AS (...)` is a window clause, not the alias `window`). Other words need no such sign.
     */
    private aliasWordOk(t: SqlToken, itemList: boolean): boolean {
        if (t.kind !== 'word' || !this.structural.has(t.value)) return true;
        const n = this.at(1);
        if (!n) return true;
        if (n.kind === 'punct') return n.value === ',' || n.value === ')' || n.value === ';';
        return n.kind === 'word' && (itemList ? n.value === 'FROM' || ALIAS_FOLLOWERS.has(n.value) : ALIAS_FOLLOWERS.has(n.value));
    }

    /** Whether the select item just read is complete: `,`, FROM, the end of the text or `;` follow (plus `ends` for RETURNING and OUTPUT lists). */
    private itemEnds(ends: string[]): boolean {
        const t = this.tok;
        if (!t) return true;
        if (t.kind === 'punct') return t.value === ';' || t.value === ',' ;
        if (t.kind === 'word') return t.value === 'FROM' || ends.includes(t.value);
        return false;
    }

    private starFact(at: number, text: string, exists: boolean, exempt = false): StarFact {
        const fact: StarFact = { at, plain: false, exempt: exempt || exists, text };
        this.stars.push(fact);
        return fact;
    }

    /**
     * A list of ORDER BY / GROUP BY / DISTINCT ON terms. A term that is a numeric literal expression (`2`, `+2`, `(2)`, `2 COLLATE x`, `1 + 1`) is
     * positional: SQLite reads `+2`, `(2)` and `2 COLLATE NOCASE` as the position, PostgreSQL resolves `DISTINCT ON (2)` like ORDER BY. `n` is the position when
     * the term reduces to one integer, else `undefined` (it can point anywhere: refused when the select list holds a masked item or a `*`).
     */
    private orderOrGroupList(kind: 'ORDER BY' | 'GROUP BY' | 'DISTINCT ON', info: SelectInfo | undefined, top: boolean): void {
        for (;;) {
            const startAt = this.p;
            const mentions = this.mentions.length;
            this.expr();
            const numeric = this.mentions.length === mentions ? this.numericTerm(startAt, this.p) : undefined;
            if (numeric !== undefined) this.positionals.push({ kind, n: numeric.n, at: startAt, select: top ? info : undefined });
            if (kind === 'ORDER BY') {
                if (this.word('ASC') || this.word('DESC')) this.p++;
                else if (this.word('USING') && this.tok) this.fail('ASC or DESC');
                if (this.word('NULLS') && (this.word('FIRST', 1) || this.word('LAST', 1))) this.p += 2;
            }
            if (this.punct(',')) {
                this.p++;
                continue;
            }
            break;
        }
    }

    /**
     * Whether the tokens `[from, to)` are a numeric literal expression: only numbers, operators, parentheses and `COLLATE name` (no name, no call, no
     * parameter). `n` is its value when it reduces to one integer (`2`, `+2`, `(2)`, `2 COLLATE NOCASE`), else undefined.
     */
    private numericTerm(from: number, to: number): { n: number | undefined } | undefined {
        let numbers = 0;
        let only: number | undefined;
        let simple = true;
        for (let k = from; k < to; k++) {
            const t = this.t[k];
            if (t.kind === 'literal') {
                if (t.value !== 'N') return undefined;
                numbers++;
                only = /^\d+$/.test(t.raw) ? Number(t.raw) : undefined;
            } else if (t.kind === 'punct') {
                if (t.value === '+' || t.value === '(' || t.value === ')') continue;
                if (t.value === ',' || t.value === '.' || t.value === ';' || t.value === '[' || t.value === ']' || t.value === ':' || t.value === '@' || t.value === '$' || t.value === '?') return undefined;
                simple = false;
            } else if (t.kind === 'word' && t.value === 'COLLATE') {
                // `COLLATE name` (or `COLLATE "name"`): the collation is no value
                k++;
                while (k + 2 < to && this.t[k + 1]?.kind === 'punct' && this.t[k + 1].value === '.') k += 2;
            } else {
                return undefined;
            }
        }
        if (numbers === 0) return undefined;
        return { n: simple && numbers === 1 ? only : undefined };
    }

    /** ORDER BY, LIMIT, OFFSET, FETCH after a query (for a single select: its info, for positions). */
    private queryTail(info: SelectInfo | undefined): void {
        const top = info !== undefined && this.depth === 0;
        if (this.word('ORDER') && this.word('BY', 1)) {
            this.p += 2;
            this.withClause('ORDER BY', () => this.orderOrGroupList('ORDER BY', info, top));
            if (this.word('WITH') && this.word('ROLLUP', 1)) this.p += 2;
        }
        // LIMIT n [OFFSET m] | LIMIT m, n | LIMIT ALL; OFFSET n [ROW|ROWS]; FETCH {FIRST|NEXT} [n] [PERCENT] {ROW|ROWS} {ONLY|WITH TIES}
        this.withClause('LIMIT', () => {
            if (this.word('LIMIT') && !this.ms) {
                this.p++;
                if (this.word('ALL')) this.p++;
                else {
                    this.expr();
                    if (this.punct(',') && (this.my || this.lite)) {
                        this.p++;
                        this.expr();
                    }
                }
            }
            if (this.word('OFFSET')) {
                this.p++;
                this.expr();
                if (this.word('ROW') || this.word('ROWS')) this.p++;
            }
            if (this.word('FETCH') && (this.word('FIRST', 1) || this.word('NEXT', 1))) {
                this.p += 2;
                if (!(this.word('ROW') || this.word('ROWS'))) {
                    this.expr();
                    if (this.word('PERCENT')) this.p++;
                }
                if (this.word('ROW') || this.word('ROWS')) this.p++;
                else this.fail('ROW or ROWS');
                if (this.word('ONLY')) this.p++;
                else if (this.word('WITH') && this.word('TIES', 1)) this.p += 2;
                else this.fail('ONLY or WITH TIES');
            }
        });
        const t = this.tok;
        if (isW(t, 'FOR')) {
            const k = this.at(1);
            if (isW(k, 'JSON') || isW(k, 'XML')) this.fail('no FOR JSON or FOR XML (select the columns and read the rows as they are)');
            // `FOR SHARE [OF t, ...] [NOWAIT | SKIP LOCKED]` (PostgreSQL, MySQL) reads the same rows; the read-only check decides whether a source may take locks
            if (isW(k, 'SHARE') && (this.pg || this.my)) {
                this.p += 2;
                if (this.word('OF')) {
                    this.p++;
                    for (;;) {
                        if (!isNameTok(this.tok)) this.fail('a table name after OF');
                        this.p++;
                        while (this.punct('.') && isNameTok(this.at(1))) this.p += 2;
                        if (this.punct(',')) {
                            this.p++;
                            continue;
                        }
                        break;
                    }
                }
                if (this.word('NOWAIT')) this.p++;
                else if (this.word('SKIP') && this.word('LOCKED', 1)) this.p += 2;
            } else {
                this.fail('no FOR UPDATE locks (FOR SHARE is the lock that is followed)');
            }
        } else if (isW(t, 'LOCK') && this.my && this.word('IN', 1) && this.word('SHARE', 2) && this.word('MODE', 3)) {
            this.p += 4;
        }
        if (isW(this.tok, 'OPTION') && this.ms && this.depth === 0) this.tsqlQueryHints();
        const end = this.tok;
        if (isW(end, 'OPTION') && this.ms) this.fail('OPTION (...) at the end of the statement only');
        if (isW(end, 'LOCK') || isW(end, 'INTO')) this.fail('the end of the query');
    }

    /** SQL Server's `OPTION (hint, ...)` with the hints of {@link TSQL_QUERY_HINTS} (others are not followed). */
    private tsqlQueryHints(): void {
        this.p++;
        this.expectPunct('(', '`(` after OPTION');
        for (;;) {
            const matched = TSQL_QUERY_HINTS.find((pattern) =>
                pattern.every((w, k) => {
                    const tk = this.at(k);
                    return w === '#' ? tk?.kind === 'literal' && tk.value === 'N' && /^\d+$/.test(tk.raw) : isW(tk, w);
                }),
            );
            if (!matched) this.fail('a query hint (RECOMPILE, MAXDOP n, FAST n, FORCE ORDER, HASH JOIN, ...; other hints are not followed)');
            this.p += matched.length;
            if (this.punct(',')) {
                this.p++;
                continue;
            }
            break;
        }
        this.expectPunct(')');
    }

    // ── FROM ─────────────────────────────────────────────────────────

    private fromList(scope: Scope): void {
        for (;;) {
            this.fromItem(scope);
            if (this.punct(',')) {
                this.p++;
                continue;
            }
            break;
        }
    }

    private fromItem(scope: Scope): void {
        this.enter();
        this.tablePrimary(scope);
        for (;;) {
            if (!this.joinStarts()) break;
            this.join(scope);
        }
        this.leave();
    }

    private joinStarts(): boolean {
        const t = this.tok;
        if (!t || t.kind !== 'word') return false;
        switch (t.value) {
            case 'JOIN':
            case 'INNER':
            case 'LEFT':
            case 'RIGHT':
            case 'FULL':
            case 'NATURAL':
                return true;
            case 'CROSS':
                return true;
            case 'OUTER':
                return this.ms && this.word('APPLY', 1);
            case 'STRAIGHT_JOIN':
                return this.my;
            default:
                return false;
        }
    }

    private join(scope: Scope): void {
        let natural = false;
        let cross = false;
        let straight = false;
        let joinKindWritten = false;
        if (this.word('STRAIGHT_JOIN')) straight = true;
        if (this.word('NATURAL')) {
            natural = true;
            this.p++;
            if (this.word('INNER')) this.p++;
            else if (this.word('LEFT') || this.word('RIGHT') || this.word('FULL')) {
                this.p++;
                if (this.word('OUTER')) this.p++;
            }
        } else if (this.word('CROSS')) {
            this.p++;
            if (this.word('APPLY')) {
                if (!this.ms) this.fail('JOIN after CROSS');
                this.p++;
                this.apply(scope);
                return;
            }
            cross = true;
        } else if (this.word('OUTER')) {
            this.p++;
            this.expectWord('APPLY');
            this.apply(scope);
            return;
        } else if (this.word('INNER')) {
            this.p++;
            joinKindWritten = true;
        } else if (this.word('LEFT') || this.word('RIGHT') || this.word('FULL')) {
            this.p++;
            if (this.word('OUTER')) this.p++;
            joinKindWritten = true;
        }
        const t = this.tok;
        if (this.ms && t?.kind === 'word' && (t.value === 'LOOP' || t.value === 'HASH' || t.value === 'MERGE') && this.word('JOIN', 1) && joinKindWritten) {
            // `INNER HASH JOIN`, `LEFT OUTER LOOP JOIN`: the join algorithm, the same rows
            this.p++;
        } else if (this.ms && t?.kind === 'word' && (t.value === 'LOOP' || t.value === 'HASH' || t.value === 'MERGE' || t.value === 'REMOTE') && this.word('JOIN', 1)) {
            this.fail('JOIN (a join hint is accepted after INNER, LEFT, RIGHT or FULL [OUTER] only; REMOTE is not followed)');
        }
        if (straight) this.p++;
        else this.expectWord('JOIN');
        this.tablePrimary(scope);
        // A join inside the right side without its own condition (`a JOIN b JOIN c ON .. ON ..`) is not followed
        if (natural) {
            // The caller refuses it on a source that masks columns (it merges columns by name)
            this.naturals.push(this.p - 1);
        } else if (this.word('ON')) {
            this.p++;
            this.withClause('ON', () => this.expr());
        } else if (this.word('USING') && this.punct('(', 1)) {
            this.p += 2;
            this.withClause('USING', () => {
                for (;;) {
                    const n = this.tok;
                    if (!isNameTok(n)) this.fail('a column name in USING (...)');
                    this.mention(this.p, n!.raw, 'column');
                    this.p++;
                    if (this.punct(',')) {
                        this.p++;
                        continue;
                    }
                    break;
                }
            });
            this.expectPunct(')');
            // PostgreSQL 16: `USING (id) AS j`
            if (this.pg && this.word('AS')) {
                this.p++;
                if (!isNameTok(this.tok)) this.fail('an alias');
                this.p++;
            }
        } else if (!cross && !(this.my || this.lite)) {
            this.fail('ON <condition> or USING (<columns>) after the joined table');
        }
    }

    /** `CROSS APPLY (query) alias` / `OUTER APPLY (query) alias` (SQL Server). */
    private apply(scope: Scope): void {
        if (!this.punct('(')) this.fail('a subquery in parentheses after APPLY (table functions are not followed)');
        this.derived(scope);
    }

    /** `( query ) alias`: the subquery reads with the enclosing scopes visible (LATERAL, APPLY) and needs an alias. */
    private derived(scope: Scope): void {
        this.expectPunct('(');
        if (!(this.word('SELECT') || this.word('WITH') || this.punct('('))) this.fail('a subquery (SELECT ...; VALUES lists and table constructors are not followed)');
        this.withClause('a subquery', () => this.querySub());
        this.expectPunct(')');
        this.tableAlias(scope, true);
    }

    private tablePrimary(scope: Scope): void {
        const t = this.tok;
        if (!t) this.fail('a table name or a subquery');
        // LATERAL (PostgreSQL, MySQL): only with a subquery
        if (isW(t, 'LATERAL') && (this.pg || this.my)) {
            this.p++;
            if (!this.punct('(')) this.fail('a subquery in parentheses after LATERAL (table functions are not followed)');
            this.derived(scope);
            return;
        }
        if (isP(t, '(')) {
            // A subquery, or a parenthesised join
            let k = 1;
            while (isP(this.at(k), '(')) {
                if (++k > MAX_DEPTH) this.fail(`nesting of at most ${MAX_DEPTH} parentheses`);
            }
            const first = this.at(k);
            if (isW(first, 'SELECT') || isW(first, 'WITH')) {
                this.derived(scope);
                return;
            }
            this.p++;
            this.enter();
            this.fromItem(scope);
            this.leave();
            this.expectPunct(')');
            if (this.word('AS') || (this.isAliasToken(this.tok) && !this.joinStarts())) this.fail('no alias on a parenthesised join (alias each table inside)');
            return;
        }
        if (t.kind === 'literal') this.fail('a table name (VALUES lists and table constructors are not followed)');
        if (isW(t, 'ONLY')) this.fail('a table name (ONLY is not followed)');
        if (isW(t, 'TABLE') || isW(t, 'VALUES') || isW(t, 'ROWS')) this.fail('a table name or a subquery');
        // MySQL's `FROM DUAL`: no table (the word is reserved; `DUAL` is never a table there)
        if (this.my && isW(t, 'DUAL') && !this.punct('.', 1) && !this.punct('(', 1)) {
            this.p++;
            return;
        }
        const nameAt = this.p;
        const parts = this.tableName();
        // A function in the FROM list, or a T-SQL table hint written in parentheses
        if (this.punct('(')) {
            if (this.legacyHint()) {
                this.p += 3;
                this.recordTable(parts, nameAt, scope);
                this.tableAlias(scope, false, parts);
                this.tableTrailers();
                return;
            }
            const name = parts.map((x) => x.text).join('.');
            this.fail(`a table name (the function call ${name}(...) in FROM is not followed; table-valued functions are not accepted)`, this.t[nameAt]);
        }
        this.recordTable(parts, nameAt, scope);
        if (this.my && this.word('PARTITION') && this.punct('(', 1)) {
            this.p += 2;
            for (;;) {
                if (!isNameTok(this.tok)) this.fail('a partition name');
                this.p++;
                if (this.punct(',')) {
                    this.p++;
                    continue;
                }
                break;
            }
            this.expectPunct(')');
        }
        this.tableAlias(scope, false, parts);
        this.tableTrailers();
    }

    /** SQL Server's table hint in parentheses without WITH: exactly one hint word (live: `(NOLOCK)` works, `(NOLOCK, ROWLOCK)` is a syntax error). */
    private legacyHint(): boolean {
        return this.ms && this.punct('(') && this.at(1)?.kind === 'word' && TSQL_TABLE_HINTS.has(this.at(1)!.value) && this.punct(')', 2);
    }

    /** Hints, sampling and index hints that follow a table and its alias. */
    private tableTrailers(): void {
        for (;;) {
            if (this.legacyHint()) {
                this.p += 3;
                continue;
            }
            const t = this.tok;
            if (!t || t.kind !== 'word') return;
            if (this.ms && t.value === 'WITH' && this.punct('(', 1)) {
                this.p += 2;
                for (;;) {
                    const h = this.tok;
                    if (!(h?.kind === 'word' && TSQL_TABLE_HINTS.has(h.value))) this.fail(`a table hint (${[...TSQL_TABLE_HINTS].slice(0, 8).join(', ')}, ...)`);
                    this.p++;
                    if (this.punct(',')) {
                        this.p++;
                        continue;
                    }
                    break;
                }
                this.expectPunct(')');
                continue;
            }
            if (t.value === 'TABLESAMPLE' && (this.pg || this.ms)) {
                this.p++;
                this.withClause('TABLESAMPLE', () => {
                    if (this.pg) {
                        if (!isNameTok(this.tok)) this.fail('a sampling method (BERNOULLI or SYSTEM)');
                        this.p++;
                    } else if (this.word('SYSTEM')) {
                        this.p++;
                    }
                    this.expectPunct('(');
                    this.exprList(')', this.ms);
                    if (this.word('REPEATABLE')) {
                        this.p++;
                        this.expectPunct('(');
                        this.exprList(')');
                    }
                });
                continue;
            }
            if (this.my && (t.value === 'USE' || t.value === 'FORCE' || t.value === 'IGNORE') && (this.word('INDEX', 1) || this.word('KEY', 1))) {
                this.p += 2;
                if (this.word('FOR')) {
                    this.p++;
                    if (this.word('JOIN')) this.p++;
                    else if ((this.word('ORDER') || this.word('GROUP')) && this.word('BY', 1)) this.p += 2;
                    else this.fail('JOIN, ORDER BY or GROUP BY');
                }
                this.expectPunct('(');
                if (!this.punct(')')) {
                    for (;;) {
                        if (!isNameTok(this.tok)) this.fail('an index name');
                        this.p++;
                        if (this.punct(',')) {
                            this.p++;
                            continue;
                        }
                        break;
                    }
                }
                this.expectPunct(')');
                continue;
            }
            if (this.lite && t.value === 'INDEXED' && this.word('BY', 1) && isNameTok(this.at(2))) {
                this.p += 3;
                continue;
            }
            if (this.lite && t.value === 'NOT' && this.word('INDEXED', 1)) {
                this.p += 2;
                continue;
            }
            if (t.value === 'PIVOT' || t.value === 'UNPIVOT') this.fail('no PIVOT or UNPIVOT');
            if (t.value === 'FOR' && this.word('SYSTEM_TIME', 1)) this.fail('no FOR SYSTEM_TIME');
            return;
        }
    }

    /** `[AS] alias`; `required` for a subquery. A column alias list after it is not followed. */
    private tableAlias(scope: Scope, required: boolean, parts?: NamePart[]): void {
        let name: string | undefined;
        if (this.word('AS')) {
            this.p++;
            const a = this.tok;
            if (!a || !(a.kind === 'ident' || (a.kind === 'word' && !this.isStructural(a)))) this.fail('an alias after AS');
            name = a!.raw;
            this.nameMention(this.p, name);
            this.p++;
        } else {
            const a = this.tok;
            if (a && this.isAliasToken(a) && this.aliasWordOk(a, false) && !(this.ms && a.kind === 'word' && (a.value === 'WITH' || a.value === 'TABLESAMPLE'))) {
                // A word that starts a join, a clause or a hint is no alias (structural words are excluded already; dialect words follow)
                if (a.kind === 'word' && this.isTrailerWord(a)) {
                    name = undefined;
                } else {
                    name = a.raw;
                    this.nameMention(this.p, name);
                    this.p++;
                }
            }
        }
        if (name === undefined) {
            if (required) this.fail('an alias after the subquery (`(SELECT ...) AS name`)');
        } else {
            scope.rows.add(rowKey(name));
            if (this.punct('(') && !this.legacyHint()) this.fail('no column alias list after the alias (`AS x(a, b)` renames columns; alias the columns in the subquery instead)');
        }
    }

    /** Dialect words that follow a table without being its alias (index hints, `NATURAL`, ...). */
    private isTrailerWord(t: SqlToken): boolean {
        if (this.my) return t.value === 'USE' || t.value === 'FORCE' || t.value === 'IGNORE' || t.value === 'PARTITION' || (t.value === 'LOCK' && this.word('IN', 1) && this.word('SHARE', 2));
        if (this.lite) return t.value === 'INDEXED' || t.value === 'NOT';
        return false;
    }

    private recordTable(parts: NamePart[], at: number, scope: Scope): void {
        scope.rows.add(rowKey(parts[parts.length - 1].text));
        if (parts.length === 1 && this.isCte(parts[0])) return;
        this.objects.push({ parts, at });
    }

    private isCte(part: NamePart): boolean {
        const key = cteKey(part.text, part.quoted);
        for (let i = this.cteLevels.length - 1; i >= 0; i--) if (this.cteLevels[i].has(key)) return true;
        return false;
    }

    /** A table name: `[[catalog.]schema.]name` (an empty schema in SQL Server's `db..table`; `#temp` tables in SQL Server). */
    private tableName(): NamePart[] {
        const parts: NamePart[] = [];
        const first = this.tok;
        if (this.ms && isP(first, '#')) {
            // `#local`: a name of this session; `##global` is every session's and is refused
            const second = this.at(1);
            if (isP(second, '#') && this.adjacent(0)) this.fail('a table name (global temporary tables `##name` are not accepted)');
            if (!isNameTok(second) || !this.adjacent(0)) this.fail('a table name');
            parts.push({ text: `#${second!.raw}`, quoted: false });
            this.p += 2;
        } else if (first && (first.kind === 'ident' || (first.kind === 'word' && !this.structural.has(first.value)))) {
            if (this.ms && first.kind === 'ident' && first.raw.startsWith('##')) this.fail('a table name (global temporary tables `##name` are not accepted)');
            parts.push({ text: first.raw, quoted: first.kind === 'ident' });
            this.p++;
        } else {
            this.fail('a table name (a plain or quoted name, optionally schema-qualified)');
        }
        while (this.punct('.')) {
            const n = this.at(1);
            if (this.ms && isP(n, '.')) {
                // `db..table`
                parts.push({ text: '', quoted: false });
                this.p++;
                continue;
            }
            if (!(n && (n.kind === 'ident' || (n.kind === 'word' && !this.structural.has(n.value))))) {
                if (isP(n, '*')) this.fail('a table name (`name.*` is not a table)');
                this.fail('a name after the dot');
            }
            if (parts.length >= MAX_NAME_PARTS_FOLLOWED) this.fail(`a table name of at most ${MAX_NAME_PARTS_FOLLOWED} parts (catalog.schema.name; linked-server names are not accepted)`, n);
            parts.push({ text: n!.raw, quoted: n!.kind === 'ident' });
            this.p += 2;
        }
        return parts;
    }

    // ── Expressions ──────────────────────────────────────────────────

    /** The summary of an expression: a lone column, a lone `alias.*`, or anything else. */
    private expr(noAnd = false, noIn = false): Summary {
        return this.exprCore(noAnd, noIn);
    }

    private exprList(close: string, allowTail = false): void {
        this.enter();
        if (this.punct(close)) {
            this.p++;
            this.leave();
            return;
        }
        for (;;) {
            this.expr();
            if (allowTail && (this.word('PERCENT') || this.word('ROWS'))) this.p++;
            if (this.punct(',')) {
                this.p++;
                continue;
            }
            break;
        }
        this.expectPunct(close);
        this.leave();
    }

    /**
     * Every production that can call itself (directly or through another) goes through `enter()`: {@link RECURSIVE_PRODUCTIONS} lists them, a test holds
     * the list to the source. `exprCore` is the one entry of every expression (and `BETWEEN a AND b` re-enters it), so no expression nests past MAX_DEPTH.
     */
    private exprCore(noAnd: boolean, noIn: boolean): Summary {
        this.enter();
        try {
            return this.exprLoop(noAnd, noIn);
        } finally {
            this.leave();
        }
    }

    private exprLoop(noAnd: boolean, noIn: boolean): Summary {
        let summary = this.operand();
        for (;;) {
            const t = this.tok;
            if (!t) break;
            if (t.kind === 'punct') {
                const op = this.operatorAt();
                if (!op) break;
                if (JSON_OPERATORS.has(op.text)) this.json.push({ at: this.p, what: op.text });
                this.p += op.length;
                // `= ANY (...)`, `<> ALL (...)`
                if (COMPARISONS.has(op.text) && (this.word('ANY') || this.word('SOME') || this.word('ALL')) && this.punct('(', 1)) {
                    this.p += 2;
                    this.subqueryOrList();
                    summary = OTHER;
                    continue;
                }
                this.operand();
                summary = OTHER;
                continue;
            }
            if (t.kind !== 'word') break;
            const v = t.value;
            if (v === 'AND' || v === 'OR' || v === 'XOR') {
                if (noAnd && v !== 'XOR') break;
                this.p++;
                this.operand();
                summary = OTHER;
                continue;
            }
            if ((v === 'DIV' || v === 'MOD') && this.my) {
                this.p++;
                this.operand();
                summary = OTHER;
                continue;
            }
            if (v === 'IS') {
                this.p++;
                if (this.word('NOT')) this.p++;
                if (this.word('NULL') || this.word('TRUE') || this.word('FALSE') || this.word('UNKNOWN')) this.p++;
                else if (this.word('DISTINCT') && this.word('FROM', 1)) {
                    this.p += 2;
                    this.operand();
                } else if (this.lite && !this.word('JSON')) {
                    this.operand();
                } else if (this.word('JSON')) {
                    this.p++;
                } else this.fail('NULL, TRUE, FALSE, UNKNOWN or DISTINCT FROM after IS');
                summary = OTHER;
                continue;
            }
            if (v === 'ISNULL' || v === 'NOTNULL') {
                if (this.ms) break;
                this.p++;
                summary = OTHER;
                continue;
            }
            let not = false;
            let k = 0;
            if (v === 'NOT') {
                not = true;
                k = 1;
            }
            const w = this.at(k);
            if (w?.kind === 'word') {
                if (w.value === 'BETWEEN') {
                    this.p += k + 1;
                    if (this.word('SYMMETRIC') || this.word('ASYMMETRIC')) this.p++;
                    this.exprCore(true, noIn);
                    this.expectWord('AND', 'AND in BETWEEN ... AND ...');
                    this.exprCore(true, noIn);
                    summary = OTHER;
                    continue;
                }
                if (w.value === 'IN' && !noIn) {
                    this.p += k + 1;
                    if (!this.punct('(')) this.fail('a list or a subquery in parentheses after IN (`IN <table>` is not followed)');
                    this.p++;
                    this.subqueryOrList();
                    summary = OTHER;
                    continue;
                }
                if (w.value === 'LIKE' || w.value === 'ILIKE' || w.value === 'RLIKE' || w.value === 'REGEXP' || w.value === 'GLOB' || w.value === 'MATCH') {
                    this.p += k + 1;
                    this.operand();
                    if (this.word('ESCAPE')) {
                        this.p++;
                        this.operand();
                    }
                    summary = OTHER;
                    continue;
                }
                if (w.value === 'SIMILAR' && this.word('TO', k + 1)) {
                    this.p += k + 2;
                    this.operand();
                    if (this.word('ESCAPE')) {
                        this.p++;
                        this.operand();
                    }
                    summary = OTHER;
                    continue;
                }
                if (w.value === 'MEMBER' && this.my) this.fail('a plain expression (MEMBER OF is not followed)');
            }
            if (not) this.fail('LIKE, IN, BETWEEN or SIMILAR TO after NOT');
            break;
        }
        return summary;
    }

    /** The binary operator at the cursor: the longest known one made of adjacent punctuation tokens. */
    private operatorAt(): { text: string; length: number } | undefined {
        let text = '';
        let best: { text: string; length: number } | undefined;
        for (let k = 0; k < 4; k++) {
            const t = this.at(k);
            if (!t || t.kind !== 'punct') break;
            if (k > 0 && !this.adjacent(k - 1)) break;
            text += t.value;
            if (OPERATORS.has(text)) best = { text, length: k + 1 };
        }
        // `::` is a cast, `=>` a named argument: neither is a binary operator
        if (best && best.text === '::') return undefined;
        return best;
    }

    /** `( ... )` after `IN (` or `ANY (`: a subquery or an expression list; the open parenthesis is consumed. */
    private subqueryOrList(): void {
        if (this.word('SELECT') || this.word('WITH') || this.word('VALUES')) {
            this.withClause('a subquery', () => this.querySub());
            this.expectPunct(')');
        } else {
            this.withClause('an expression', () => this.exprList(')'));
        }
    }

    /** One operand with its prefix operators and postfix forms. */
    private operand(): Summary {
        // Prefix operators (a loop, so a long run of them cannot recurse)
        let prefixed = false;
        for (;;) {
            const t = this.tok;
            if (t?.kind === 'punct' && PREFIX_OPERATORS.has(t.value)) {
                this.p++;
                prefixed = true;
                continue;
            }
            // PostgreSQL: `@` is the prefix operator "absolute value" (`@id` reads the column `id`); it is a parameter only where the binder will rewrite it
            if (this.pg && t?.kind === 'punct' && PG_PREFIX_OPERATORS.has(t.value) && !this.isBoundParameter()) {
                this.p++;
                prefixed = true;
                continue;
            }
            if (isW(t, 'NOT') && !this.word('LIKE', 1)) {
                this.p++;
                prefixed = true;
                continue;
            }
            if (isW(t, 'BINARY') && this.my) {
                this.p++;
                prefixed = true;
                continue;
            }
            break;
        }
        let summary = this.primary();
        summary = this.postfix(summary);
        return prefixed ? OTHER : summary;
    }

    private postfix(summary: Summary): Summary {
        for (;;) {
            const t = this.tok;
            if (!t) return summary;
            if (t.kind === 'punct') {
                if (t.value === ':' && this.punct(':', 1) && this.adjacent(0)) {
                    this.p += 2;
                    this.castType();
                    summary = OTHER;
                    continue;
                }
                if (t.value === '[' && this.pg) {
                    this.p++;
                    this.enter();
                    for (;;) {
                        if (!this.punct(':') && !this.punct(']')) this.expr();
                        if (this.punct(':')) {
                            this.p++;
                            continue;
                        }
                        break;
                    }
                    this.leave();
                    this.expectPunct(']');
                    summary = OTHER;
                    continue;
                }
                if (t.value === '.' && this.afterClose()) {
                    // `(expression).field` or `call(...).method(...)`
                    const n = this.at(1);
                    if (isP(n, '*')) this.fail('no `(expression).*` (a whole row used as a value)');
                    if (!isNameTok(n)) this.fail('a field name after the dot');
                    this.mention(this.p + 1, n!.raw, 'field');
                    this.p += 2;
                    if (this.punct('(')) {
                        this.p++;
                        this.callArgs(asciiLower(n!.raw));
                    }
                    summary = OTHER;
                    continue;
                }
                return summary;
            }
            if (t.kind === 'word') {
                if (t.value === 'COLLATE') {
                    this.p++;
                    if (!isNameTok(this.tok) && this.tok?.kind !== 'literal') this.fail('a collation name');
                    this.p++;
                    while (this.punct('.') && isNameTok(this.at(1))) this.p += 2;
                    summary = OTHER;
                    continue;
                }
                if (t.value === 'AT' && this.word('TIME', 1) && this.word('ZONE', 2)) {
                    this.p += 3;
                    this.enter();
                    this.operand();
                    this.leave();
                    summary = OTHER;
                    continue;
                }
                if (t.value === 'AT' && this.word('LOCAL', 1)) {
                    this.p += 2;
                    summary = OTHER;
                    continue;
                }
            }
            return summary;
        }
    }

    /** Whether the token before the cursor closes an expression (`)` or `]`). */
    private afterClose(): boolean {
        const before = this.t[this.p - 1];
        return isP(before, ')') || isP(before, ']');
    }

    private primary(): Summary {
        const t = this.tok;
        if (!t) return this.fail('an expression');
        switch (t.kind) {
            case 'literal':
                this.p++;
                return OTHER;
            case 'punct':
                return this.primaryPunct(t);
            case 'ident':
                if (t.dq && !this.punct('.', 1) && !this.punct('(', 1)) {
                    // A string where a value stands (MySQL without ANSI_QUOTES); the ANSI reading reads a name and is checked too
                    this.p++;
                    return OTHER;
                }
                return this.nameOrCall();
            default:
                return this.primaryWord(t);
        }
    }

    private primaryPunct(t: SqlToken): Summary {
        switch (t.value) {
            case '(': {
                this.p++;
                this.enter();
                try {
                    if (this.word('SELECT') || this.word('WITH')) {
                        this.withClause('a subquery', () => this.querySub());
                        this.expectPunct(')');
                        return OTHER;
                    }
                    if (this.punct(')')) {
                        // `()`: an empty grouping set
                        this.p++;
                        return OTHER;
                    }
                    this.withClause('an expression', () => {
                        for (;;) {
                            this.expr();
                            if (this.punct(',')) {
                                this.p++;
                                continue;
                            }
                            break;
                        }
                    });
                    if (this.word('UNION') || this.word('INTERSECT') || this.word('EXCEPT')) this.fail('a plain expression in parentheses (a set operation of parenthesised queries is not followed inside an expression)');
                    this.expectPunct(')');
                } finally {
                    this.leave();
                }
                return OTHER;
            }
            case '?':
                this.p++;
                if (this.tok?.kind === 'literal' && this.tok.value === 'N' && this.adjacent(-1)) this.p++;
                return OTHER;
            case ':':
            case '$':
                // SQL Server has no `$name` parameters: `$IDENTITY`, `$ROWGUID` and `$action` read the identity column, the rowguid column or the MERGE action under another name
                if (this.ms) return this.fail('an expression (`$IDENTITY`, `$ROWGUID` and `$action` stand for columns under another name and are not followed)');
                if (isNameTok(this.at(1)) && this.adjacent(0)) {
                    this.p += 2;
                    return OTHER;
                }
                return this.fail('a value');
            case '@':
                return this.parameter();
            case '*':
                return this.fail('an expression (`*` stands only as a whole select item or inside COUNT(...))');
            default:
                return this.fail('an expression');
        }
    }

    /**
     * PostgreSQL: whether the `@` at the cursor starts `@name` with `name` one of the request's parameters (the binder rewrites it to `$n`: the server never
     * sees the `@`). Exact name, no space between; the same rule the binder applies (it binds only when the request has parameters).
     */
    private isBoundParameter(): boolean {
        const n = this.at(1);
        return !!this.parameterNames && !!n && isNameTok(n) && n.kind === 'word' && this.adjacent(0) && this.parameterNames.has(n.raw);
    }

    /** `@name`, `@@name`, `@@global.name` (variables and parameters). */
    private parameter(): Summary {
        this.p++;
        if (this.punct('@') && this.adjacent(-1)) this.p++;
        if (!isNameTok(this.tok) || !this.adjacent(-1)) this.fail('a parameter name after `@`');
        this.p++;
        while (this.punct('.') && isNameTok(this.at(1)) && this.my) this.p += 2;
        return OTHER;
    }

    private primaryWord(t: SqlToken): Summary {
        const v = t.value;
        const next = this.at(1);
        // Prefixed strings, only where the dialect has the form (live, 2026-12-27; elsewhere `n'x'` is the name `n` with the alias `'x'`):
        // `N'x'` SQL Server (upper case only), MySQL, PostgreSQL; `E'x'` PostgreSQL; `B'01'` MySQL, PostgreSQL; `X'1F'` MySQL, PostgreSQL, SQLite;
        // `_charset'x'` MySQL
        if (next?.kind === 'literal' && next.value === 'S' && this.adjacent(0) && this.prefixedString(t)) {
            this.p += 2;
            return OTHER;
        }
        // A word the engine can read as a column of that name stays a column here (a mask rule on that name applies); live per dialect
        if (COLUMN_WORDS[this.dialect].has(v) && !isP(next, '(') && !(next?.kind === 'literal' && next.value === 'S' && this.typedLiteralWord(v))) {
            return this.nameOrCall();
        }
        switch (v) {
            case 'NULL':
            case 'TRUE':
            case 'FALSE':
            case 'UNKNOWN':
                this.p++;
                return OTHER;
            case 'CASE':
                return this.caseExpression();
            case 'EXISTS':
                if (this.punct('(', 1)) {
                    this.p += 2;
                    this.enter();
                    if (!(this.word('SELECT') || this.word('WITH') || this.word('VALUES'))) this.fail('a subquery (SELECT ...) after EXISTS (');
                    this.withClause('a subquery', () => this.querySub(true));
                    this.leave();
                    this.expectPunct(')');
                    return OTHER;
                }
                break;
            case 'GROUPING':
                if (this.word('SETS', 1) && this.punct('(', 2)) {
                    this.p += 2;
                    return this.primaryPunct(this.tok!);
                }
                break;
            case 'ARRAY':
                if (this.punct('[', 1) && this.pg) {
                    this.p += 2;
                    this.enter();
                    this.exprList(']');
                    this.leave();
                    return OTHER;
                }
                break;
            case 'INTERVAL':
                // `INTERVAL '1 day'` is PostgreSQL's, `INTERVAL expr unit` MySQL's; SQL Server and SQLite have none (`interval 'x'` is a column and its alias)
                if ((this.pg || this.my) && (next?.kind === 'literal' || (this.my && next && !isP(next, '(') && !isP(next, '.') && !(next.kind === 'punct')))) {
                    this.p++;
                    this.enter();
                    this.operand();
                    this.leave();
                    if (this.tok?.kind === 'word' && INTERVAL_UNITS.has(this.tok.value)) {
                        this.p++;
                        if (this.word('TO') && this.at(1)?.kind === 'word' && INTERVAL_UNITS.has(this.at(1)!.value)) this.p += 2;
                    }
                    return OTHER;
                }
                break;
            default:
                break;
        }
        // Typed literal: `date '2020-01-01'`
        if (next?.kind === 'literal' && next.value === 'S' && !isP(this.at(1), '(')) {
            if (this.typedLiteralWord(v)) {
                this.p += 2;
                return OTHER;
            }
            if (this.pg && REG_TYPE.test(t.raw)) this.fail(`no cast to ${t.raw.toLowerCase()} (it resolves an object by name)`);
        }
        if (isP(next, '(') && !(this.structural.has(v) && !this.isFunctionWord(v))) {
            return this.nameOrCall();
        }
        if (CONSTANT_WORDS.has(v)) {
            this.p++;
            return OTHER;
        }
        if (this.structural.has(v) && !this.alias.has(v)) {
            return this.fail('an expression (a column name, a literal, a function call, CASE, EXISTS or a subquery)');
        }
        return this.nameOrCall();
    }

    /** Whether the word is a typed-literal type of the dialect (`date '2020-01-01'`): PostgreSQL all of them, MySQL `DATE`, `TIME`, `TIMESTAMP`, the others none. */
    private typedLiteralWord(v: string): boolean {
        return this.pg ? TYPED_LITERAL_WORDS.has(v) : this.my ? MYSQL_TYPED_LITERALS.has(v) : false;
    }

    /** Whether the word is the prefix of a string literal written right after it (`N'x'`, `X'1F'`, `B'01'`, `E'x'`, `_utf8'x'`) in this dialect. */
    private prefixedString(t: SqlToken): boolean {
        const v = t.value;
        if (v === 'N') return this.ms ? t.raw === 'N' : this.my || this.pg;
        if (v === 'X') return this.my || this.pg || this.lite;
        if (v === 'B') return this.my || this.pg;
        if (v === 'E') return this.pg;
        return this.my && /^_[A-Z0-9]+$/.test(v);
    }

    /** Structural words that are functions too (`LEFT(x, 2)`, `REPLACE`, `IF`, `INSERT(...)`, `VALUES(col)`, `COALESCE`). */
    private isFunctionWord(v: string): boolean {
        return v === 'LEFT' || v === 'RIGHT' || v === 'INSERT' || v === 'REPLACE' || v === 'VALUES' || v === 'IF' || v === 'DEFAULT' || v === 'USER' || v === 'COALESCE' || v === 'NULLIF' || v === 'CONVERT' || v === 'TRY_CONVERT' || v === 'DATABASE' || v === 'SCHEMA' || v === 'ROW';
    }

    private caseExpression(): Summary {
        this.p++;
        this.enter();
        try {
            if (!this.word('WHEN')) this.expr();
            let whens = 0;
            while (this.word('WHEN')) {
                this.p++;
                this.expr();
                this.expectWord('THEN');
                this.expr();
                whens++;
            }
            if (!whens) this.fail('WHEN after CASE');
            if (this.word('ELSE')) {
                this.p++;
                this.expr();
            }
            this.expectWord('END');
        } finally {
            this.leave();
        }
        return OTHER;
    }

    /** A dotted name (column, table alias, schema) or a function call: `a`, `a.b`, `a.b.c`, `a.*`, `f(...)`, `s.f(...)`. */
    private nameOrCall(): Summary {
        const startAt = this.p;
        const parts: SqlToken[] = [];
        const first = this.tok!;
        parts.push(first);
        this.p++;
        let star = false;
        while (this.punct('.')) {
            const n = this.at(1);
            if (isP(n, '*')) {
                star = true;
                this.p += 2;
                break;
            }
            if (!isNameTok(n)) this.fail('a name after the dot');
            // A keyword that cannot be a name, written after a dot
            parts.push(n!);
            this.p += 2;
            if (parts.length > 4) this.fail('a name of at most four parts', n);
        }
        if (star) {
            const fact = this.starFact(startAt, `${parts.map((x) => x.raw).join('.')}.*`, false);
            // The qualifier of `alias.*`
            for (const q of parts) this.qualifier(q);
            return { k: 'star', star: fact };
        }
        if (this.punct('(')) {
            // A function call: the parts are its (schema) qualifier and name
            const name = parts[parts.length - 1];
            for (let i = 0; i < parts.length - 1; i++) this.qualifier(parts[i], startAt + i * 2);
            this.p++;
            const lname = asciiLower(name.raw);
            if (isJsonFunction(lname)) this.json.push({ at: startAt, what: `${name.raw}(...)` });
            this.callArgs(lname);
            return OTHER;
        }
        const last = parts[parts.length - 1];
        for (let i = 0; i < parts.length - 1; i++) this.qualifier(parts[i], startAt + i * 2);
        const mention = this.mention(startAt + (parts.length - 1) * 2, last.raw, 'column');
        if (parts.length > 1) {
            mention.qual = parts[parts.length - 2].raw;
            mention.scope = this.scope;
        }
        if (parts.length === 1) this.bareRefs.push({ name: first.raw, at: startAt, scope: this.scope });
        return { k: 'col', mention };
    }

    /** A name used before a dot: a table, alias or schema, or (not in scope) a masked column whose method or field is used. */
    private qualifier(t: SqlToken, at = this.p): void {
        this.qualifiers.push({ name: t.raw, at, scope: this.scope });
    }

    private mention(at: number, name: string, use: Mention['use']): Mention {
        const m: Mention = { name, plain: false, at, clause: this.clause, use };
        this.mentions.push(m);
        return m;
    }

    /** After `(` of a function call: the arguments and what may follow the call. */
    private callArgs(name: string): void {
        this.enter();
        try {
            this.argList(name);
            // After the call: FILTER (WHERE ...), WITHIN GROUP (ORDER BY ...), OVER (...), IGNORE|RESPECT NULLS
            for (;;) {
                const t = this.tok;
                if (!t || t.kind !== 'word') break;
                if (t.value === 'FILTER' && this.punct('(', 1) && this.word('WHERE', 2)) {
                    this.p += 3;
                    this.withClause('FILTER', () => this.expr());
                    this.expectPunct(')');
                    continue;
                }
                if (t.value === 'WITHIN' && this.word('GROUP', 1) && this.punct('(', 2)) {
                    this.p += 3;
                    this.expectWord('ORDER');
                    this.expectWord('BY');
                    this.withClause('ORDER BY', () => this.orderOrGroupList('ORDER BY', undefined, false));
                    this.expectPunct(')');
                    continue;
                }
                if (t.value === 'OVER') {
                    this.p++;
                    if (this.punct('(')) {
                        this.p++;
                        this.windowSpec();
                    } else if (isNameTok(this.tok)) {
                        this.p++;
                    } else {
                        this.fail('a window name or `(...)` after OVER');
                    }
                    continue;
                }
                if ((t.value === 'IGNORE' || t.value === 'RESPECT') && this.word('NULLS', 1)) {
                    this.p += 2;
                    continue;
                }
                break;
            }
        } finally {
            this.leave();
        }
    }

    private argList(fname: string): void {
        if (this.punct(')')) {
            this.p++;
            return;
        }
        // A subquery as the only argument: ARRAY(SELECT ...), EXISTS-like calls
        if (this.word('SELECT') || this.word('WITH')) {
            this.withClause('a subquery', () => this.querySub());
            this.expectPunct(')');
            return;
        }
        if (this.word('DISTINCT') || this.word('ALL')) this.p++;
        if (fname === 'trim' && (this.word('BOTH') || this.word('LEADING') || this.word('TRAILING')) && !this.punct(',', 1)) this.p++;
        const isCount = fname === 'count' || fname === 'count_big';
        for (;;) {
            if (this.punct('*')) {
                if (!(isCount && this.punct(')', 1))) this.fail('an argument (`*` stands only inside COUNT(*))');
                this.starFact(this.p, '*', false, true);
                this.p++;
            } else {
                // Named arguments: `name => value`, `name := value`
                const n = this.tok;
                if (n && isNameTok(n) && ((this.punct('=', 1) && this.punct('>', 2)) || (this.punct(':', 1) && this.punct('=', 2))) && this.adjacent(1)) this.p += 3;
                const summary = this.withClause(this.clauseOfCall(fname), () => this.expr(false, fname === 'position'));
                if (summary.k === 'star' && isCount) {
                    // count(u.*): the star is exempt
                    summary.star.exempt = true;
                }
                this.argTrailers();
            }
            if (this.punct(',')) {
                this.p++;
                continue;
            }
            break;
        }
        if (this.word('ORDER') && this.word('BY', 1)) {
            this.p += 2;
            this.withClause('ORDER BY', () => this.orderOrGroupList('ORDER BY', undefined, false));
        }
        if (this.word('SEPARATOR')) {
            this.p++;
            if (this.tok?.kind !== 'literal') this.fail('a string after SEPARATOR');
            this.p++;
        }
        if (this.word('LIMIT') && this.my) {
            this.p++;
            this.expr();
        }
        this.expectPunct(')');
    }

    private clauseOfCall(_fname: string): string {
        return this.clause === 'the select list' ? 'an expression in the select list' : this.clause;
    }

    /** What may follow an argument: `AS type`, `FROM x`, `FOR x`, `IN x`, `PLACING x`, `USING name`, `IGNORE NULLS`. */
    private argTrailers(): void {
        for (;;) {
            const t = this.tok;
            if (!t || t.kind !== 'word') return;
            if (t.value === 'AS') {
                this.p++;
                this.castTypeInParentheses();
            } else if (t.value === 'FROM' || t.value === 'FOR' || t.value === 'PLACING') {
                this.p++;
                this.expr();
            } else if (t.value === 'IN') {
                this.p++;
                this.expr();
            } else if (t.value === 'USING') {
                this.p++;
                if (!isNameTok(this.tok)) this.fail('a character set name after USING');
                this.p++;
            } else if ((t.value === 'IGNORE' || t.value === 'RESPECT') && this.word('NULLS', 1)) {
                this.p += 2;
            } else {
                return;
            }
        }
    }

    // ── Types ────────────────────────────────────────────────────────

    /** The type after `::`: `name`, `schema.name`, `name(n, m)`, `name[]`, and the multi-word types. */
    private castType(): void {
        const t = this.tok;
        if (!t || !isNameTok(t) || (t.kind === 'word' && this.structural.has(t.value) && !this.alias.has(t.value) && t.value !== 'ROW')) this.fail('a type name after `::`');
        if (REG_TYPE.test(t!.raw)) this.fail(`no cast to ${t!.raw.toLowerCase()} (it resolves an object by name)`);
        let last = t!;
        this.p++;
        while (this.punct('.') && isNameTok(this.at(1))) {
            last = this.at(1)!;
            if (REG_TYPE.test(last.raw)) this.fail(`no cast to ${last.raw.toLowerCase()} (it resolves an object by name)`);
            this.p += 2;
        }
        const v = last.kind === 'word' ? last.value : '';
        // Multi-word types
        if (v === 'DOUBLE' && this.word('PRECISION')) this.p++;
        else if ((v === 'CHARACTER' || v === 'CHAR' || v === 'BIT') && this.word('VARYING')) this.p++;
        this.typeArgs();
        if ((v === 'TIMESTAMP' || v === 'TIME') && (this.word('WITH') || this.word('WITHOUT')) && this.word('TIME', 1) && this.word('ZONE', 2)) {
            this.p += 3;
        }
        while (this.pg && this.punct('[')) {
            this.p++;
            if (this.tok?.kind === 'literal') this.p++;
            this.expectPunct(']');
        }
    }

    private typeArgs(): void {
        if (!this.punct('(')) return;
        this.p++;
        for (;;) {
            const a = this.tok;
            if (a?.kind === 'literal' || (a?.kind === 'word' && (a.value === 'MAX' || a.value === 'CHAR' || a.value === 'BYTE'))) this.p++;
            else this.fail('a number in the type arguments');
            if (this.punct(',')) {
                this.p++;
                continue;
            }
            break;
        }
        this.expectPunct(')');
    }

    /** The type in `CAST(x AS type)`: words, optional arguments, up to `)` or `,`. */
    private castTypeInParentheses(): void {
        let words = 0;
        for (;;) {
            const t = this.tok;
            if (!t || isP(t, ')') || isP(t, ',')) break;
            if (t.kind === 'word' || t.kind === 'ident') {
                if (REG_TYPE.test(t.raw)) this.fail(`no cast to ${t.raw.toLowerCase()} (it resolves an object by name)`);
                this.p++;
                while (this.punct('.') && isNameTok(this.at(1))) {
                    if (REG_TYPE.test(this.at(1)!.raw)) this.fail(`no cast to ${this.at(1)!.raw.toLowerCase()} (it resolves an object by name)`);
                    this.p += 2;
                }
                words++;
                if (words > 8) this.fail('a type name');
                continue;
            }
            if (isP(t, '(')) {
                this.typeArgs();
                continue;
            }
            if (isP(t, '[') && this.pg) {
                this.p++;
                if (this.tok?.kind === 'literal') this.p++;
                this.expectPunct(']');
                continue;
            }
            this.fail('a type name');
        }
        if (!words) this.fail('a type name');
    }

    // ── Windows ──────────────────────────────────────────────────────

    /** `[name] [PARTITION BY ...] [ORDER BY ...] [ROWS|RANGE|GROUPS frame] )`: the open parenthesis is consumed. */
    private windowSpec(): void {
        this.enter();
        try {
            if (isNameTok(this.tok) && !this.word('PARTITION') && !this.word('ORDER') && !this.word('ROWS') && !this.word('RANGE') && !this.word('GROUPS')) this.p++;
            if (this.word('PARTITION') && this.word('BY', 1)) {
                this.p += 2;
                this.withClause('PARTITION BY', () => this.exprList0());
            }
            if (this.word('ORDER') && this.word('BY', 1)) {
                this.p += 2;
                this.withClause('ORDER BY', () => this.orderOrGroupList('ORDER BY', undefined, false));
            }
            if (this.word('ROWS') || this.word('RANGE') || this.word('GROUPS')) {
                this.p++;
                this.withClause('a window frame', () => {
                    if (this.word('BETWEEN')) {
                        this.p++;
                        this.frameBound();
                        this.expectWord('AND');
                        this.frameBound();
                    } else {
                        this.frameBound();
                    }
                    if (this.word('EXCLUDE')) {
                        this.p++;
                        if (this.word('CURRENT')) this.p += 2;
                        else if (this.word('NO')) this.p += 2;
                        else if (this.word('GROUP') || this.word('TIES')) this.p++;
                        else this.fail('CURRENT ROW, GROUP, TIES or NO OTHERS');
                    }
                });
            }
            this.expectPunct(')');
        } finally {
            this.leave();
        }
    }

    private exprList0(): void {
        for (;;) {
            this.expr();
            if (this.punct(',')) {
                this.p++;
                continue;
            }
            break;
        }
    }

    private frameBound(): void {
        if (this.word('UNBOUNDED') && (this.word('PRECEDING', 1) || this.word('FOLLOWING', 1))) {
            this.p += 2;
        } else if (this.word('CURRENT') && this.word('ROW', 1)) {
            this.p += 2;
        } else {
            this.expr();
            if (this.word('PRECEDING') || this.word('FOLLOWING')) this.p++;
            else this.fail('PRECEDING or FOLLOWING');
        }
    }

    // ── Writes ───────────────────────────────────────────────────────

    private target(scope: Scope): void {
        const at = this.p;
        if (this.word('ONLY')) this.fail('a table name (ONLY is not followed)');
        const parts = this.tableName();
        this.recordTable(parts, at, scope);
    }

    /** `[AS] alias` of a write's target that is no SET, FROM, WHERE, USING or OUTPUT. */
    private targetAlias(scope: Scope): void {
        if (this.word('AS')) {
            this.p++;
            if (!isNameTok(this.tok)) this.fail('an alias after AS');
            scope.rows.add(rowKey(this.tok!.raw));
            this.nameMention(this.p, this.tok!.raw);
            this.p++;
            return;
        }
        const a = this.tok;
        if (a && this.isAliasToken(a) && !(a.kind === 'word' && (a.value === 'SET' || a.value === 'WHERE' || a.value === 'FROM' || a.value === 'USING' || a.value === 'VALUES' || a.value === 'OUTPUT' || a.value === 'DEFAULT' || a.value === 'ON'))) {
            scope.rows.add(rowKey(a.raw));
            this.nameMention(this.p, a.raw);
            this.p++;
        }
    }

    /** SQL Server's `TOP (n) [PERCENT]` after INSERT, UPDATE or DELETE. */
    private writeTop(): void {
        if (!(this.ms && this.word('TOP'))) return;
        this.p++;
        this.withClause('TOP', () => {
            if (this.punct('(')) {
                this.p++;
                this.expr();
                this.expectPunct(')');
            } else if (this.tok?.kind === 'literal') {
                this.p++;
            } else {
                this.fail('a number or `(expression)` after TOP');
            }
        });
        if (this.word('PERCENT')) this.p++;
    }

    private insert(): void {
        this.write = true;
        const scope = this.scope;
        this.p++;
        this.writeTop();
        // INSERT OR REPLACE / IGNORE (SQLite, MySQL)
        if (this.word('OR') && this.at(1)?.kind === 'word') this.p += 2;
        if (this.word('IGNORE') && this.my) this.p++;
        if (this.word('INTO')) this.p++;
        else if (!this.ms) this.fail('INTO after INSERT');
        this.target(scope);
        if (this.word('AS') && !this.ms) this.targetAlias(scope);
        if (this.punct('(') && !(this.word('SELECT', 1) || this.word('WITH', 1) || this.punct('(', 1))) {
            // The column list (a name is a mention of the column, which a masked column is refused in)
            this.p++;
            this.withClause('the INSERT column list', () => {
                for (;;) {
                    const n = this.tok;
                    if (!isNameTok(n)) this.fail('a column name');
                    this.mention(this.p, n!.raw, 'column');
                    this.p++;
                    if (this.punct('.') && isNameTok(this.at(1))) {
                        this.mentions.pop();
                        this.mention(this.p + 1, this.at(1)!.raw, 'column');
                        this.p += 2;
                    }
                    if (this.punct(',')) {
                        this.p++;
                        continue;
                    }
                    break;
                }
            });
            this.expectPunct(')');
        }
        if (this.word('OUTPUT') && this.ms) this.outputItems();
        if (this.word('DEFAULT') && this.word('VALUES', 1)) {
            this.p += 2;
        } else if (this.word('VALUES') || this.word('SELECT') || this.word('WITH') || this.punct('(')) {
            this.insertSource();
        } else {
            this.fail('VALUES, SELECT or DEFAULT VALUES');
        }
        // Upserts
        if (this.word('ON')) {
            if (this.word('CONFLICT', 1) && (this.pg || this.lite)) {
                this.p += 2;
                if (this.punct('(')) {
                    this.p++;
                    this.withClause('ON CONFLICT', () => this.exprList(')'));
                    if (this.word('WHERE')) {
                        this.p++;
                        this.withClause('ON CONFLICT', () => this.expr());
                    }
                } else if (this.word('ON') && this.word('CONSTRAINT', 1)) {
                    this.p += 3;
                }
                this.expectWord('DO');
                if (this.word('NOTHING')) this.p++;
                else {
                    this.expectWord('UPDATE');
                    this.expectWord('SET');
                    this.assignments();
                    if (this.word('WHERE')) {
                        this.p++;
                        this.withClause('WHERE', () => this.expr());
                    }
                }
            } else if (this.word('DUPLICATE', 1) && this.word('KEY', 2) && this.word('UPDATE', 3) && this.my) {
                this.p += 4;
                this.assignments();
            } else {
                this.fail('ON CONFLICT or ON DUPLICATE KEY UPDATE');
            }
        }
        if (this.word('RETURNING') && !this.ms && !this.my) this.returning();
    }

    private insertSource(): void {
        this.withClause('the inserted rows', () => this.querySub());
    }

    private returning(): void {
        this.p++;
        const info: SelectInfo = { items: [] };
        // PostgreSQL 18: `old` and `new` are rows (the whole row before and after) in a RETURNING list: a bare use of either is a whole row
        const outer = this.scope;
        if (this.pg) {
            this.scope = new Scope(outer);
            this.scope.rows.add('old');
            this.scope.rows.add('new');
        }
        try {
            this.withClause('RETURNING', () => this.selectItems(info, true, false, []));
        } finally {
            this.scope = outer;
        }
    }

    private outputItems(): void {
        this.p++;
        const info: SelectInfo = { items: [] };
        this.withClause('OUTPUT', () => this.selectItems(info, true, false, ['FROM', 'WHERE', 'VALUES', 'SELECT', 'DEFAULT', 'WITH']));
        if (this.word('INTO')) this.fail('no OUTPUT ... INTO (it copies values into a table)');
    }

    private assignments(): void {
        this.withClause('SET', () => {
            for (;;) {
                if (this.punct('(')) {
                    this.p++;
                    for (;;) {
                        if (!isNameTok(this.tok)) this.fail('a column name');
                        this.mention(this.p, this.tok!.raw, 'column');
                        this.p++;
                        if (this.punct(',')) {
                            this.p++;
                            continue;
                        }
                        break;
                    }
                    this.expectPunct(')');
                } else {
                    // `col`, `alias.col`, `schema.alias.col`
                    if (!isNameTok(this.tok)) this.fail('a column name before `=`');
                    let last = this.tok!;
                    let at = this.p;
                    this.p++;
                    while (this.punct('.') && isNameTok(this.at(1))) {
                        last = this.at(1)!;
                        at = this.p + 1;
                        this.p += 2;
                    }
                    this.mention(at, last.raw, 'column');
                }
                if (!this.punct('=')) this.fail('`=` in an assignment');
                this.p++;
                this.expr();
                if (this.punct(',')) {
                    this.p++;
                    continue;
                }
                break;
            }
        });
    }

    private update(): void {
        this.write = true;
        const scope = this.scope;
        this.p++;
        this.writeTop();
        if (this.word('OR') && this.at(1)?.kind === 'word') this.p += 2;
        if (this.word('IGNORE') && this.my) this.p++;
        if (this.my && (this.word('LOW_PRIORITY') || this.word('IGNORE'))) this.p++;
        // SQL Server: `UPDATE u SET ... FROM users u JOIN ...`: the target may be an alias of the FROM list, so it is recorded after that list is read
        const deferred = this.ms ? this.deferTarget() : undefined;
        if (!deferred) this.target(scope);
        this.targetAlias(scope);
        const before = new Set(scope.rows);
        // MySQL: `UPDATE a JOIN b ON ... SET ...`
        while (this.my && this.joinStarts()) this.join(scope);
        this.expectWord('SET');
        this.assignments();
        if (this.word('OUTPUT') && this.ms) this.outputItems();
        if (this.word('FROM')) {
            this.p++;
            this.withClause('FROM', () => this.fromList(scope));
        }
        if (deferred) {
            // The target is an alias of the FROM list only when that list (not the target's own alias) introduced the name
            const key = deferred.parts.length === 1 ? rowKey(deferred.parts[0].text) : undefined;
            if (!(key !== undefined && scope.rows.has(key) && !before.has(key))) this.recordTable(deferred.parts, deferred.at, scope);
        }
        if (this.word('WHERE')) {
            this.p++;
            this.withClause('WHERE', () => this.expr());
        }
        this.queryTail(undefined);
        if (this.word('RETURNING') && !this.ms && !this.my) this.returning();
    }

    /** SQL Server's UPDATE target, read but not recorded yet. */
    private deferTarget(): { parts: NamePart[]; at: number } | undefined {
        const at = this.p;
        if (this.word('ONLY')) this.fail('a table name (ONLY is not followed)');
        const parts = this.tableName();
        return { parts, at };
    }

    private delete(): void {
        this.write = true;
        const scope = this.scope;
        this.p++;
        this.writeTop();
        if (this.my && (this.word('LOW_PRIORITY') || this.word('QUICK') || this.word('IGNORE'))) this.p++;
        // `DELETE a[, b] FROM list` (MySQL, SQL Server): the targets are tables or aliases of the FROM list
        if ((this.my || this.ms) && isNameTok(this.tok) && !this.word('FROM') && (this.word('FROM', 1) || this.punct(',', 1))) {
            const targets: SqlToken[] = [];
            for (;;) {
                if (!isNameTok(this.tok)) this.fail('a table or alias name');
                targets.push(this.tok!);
                this.p++;
                if (this.punct(',') && this.my) {
                    this.p++;
                    continue;
                }
                break;
            }
            this.expectWord('FROM');
            this.withClause('FROM', () => this.fromList(scope));
            for (const t of targets) {
                if (!scope.rows.has(rowKey(t.raw))) this.fail('a delete target that is a table or alias of the FROM list', t);
            }
            if (this.word('WHERE')) {
                this.p++;
                this.withClause('WHERE', () => this.expr());
            }
            this.queryTail(undefined);
            return;
        }
        if (this.word('FROM')) this.p++;
        else if (!this.ms) this.fail('FROM after DELETE');
        this.target(scope);
        this.targetAlias(scope);
        if (this.word('OUTPUT') && this.ms) this.outputItems();
        if (this.word('USING') && (this.pg || this.my)) {
            this.p++;
            this.withClause('USING', () => this.fromList(scope));
        } else if (this.word('FROM') && this.ms) {
            this.p++;
            this.withClause('FROM', () => this.fromList(scope));
        }
        if (this.word('WHERE')) {
            this.p++;
            this.withClause('WHERE', () => this.expr());
        }
        this.queryTail(undefined);
        if (this.word('RETURNING') && !this.ms && !this.my) this.returning();
    }
}

type Summary = { k: 'other' } | { k: 'col'; mention: Mention } | { k: 'star'; star: StarFact };
const OTHER: Summary = { k: 'other' };

/** The key a CTE name and a reference to it must share: exact text, and the same quoting. */
function cteKey(text: string, quoted: boolean): string {
    return `${quoted ? '"' : '\''}${text}`;
}

/** The name a row (a table, an alias, a CTE) goes by in a comparison with a bare name: ASCII lower case, trailing spaces gone. */
export function rowKey(name: string): string {
    return asciiLower(name).replace(/ +$/, '');
}

/**
 * Functions that read INSIDE a JSON value (extract a key or an element, search, open it as rows): a masked key comes out of them as a plain value the
 * result mask cannot see (JSON masking: see the README). Functions that only build JSON from values (`to_json`, `row_to_json`, `json_build_object`,
 * `json_agg`, `JSON_OBJECT`) return a JSON string, which the result mask reads like any other.
 */
const JSON_READERS = /^(jsonb?_(extract|path|each|array_elements|object_keys|populate|to_record|to_recordset|strip_nulls|set|insert|delete|pretty|typeof|array_length)|json_(value|query|unquote|contains|search|keys|table|length|depth|valid|modify|replace|remove|overlaps|storage)|openjson|isjson|json_path_|jsonb_path_)/;
function isJsonFunction(lower: string): boolean {
    return JSON_READERS.test(lower);
}

export { Parser as _Parser };
/**
 * The productions of the recogniser that recurse, each through `this.enter()` (one counter, MAX_DEPTH): the entry of every expression (`exprCore`,
 * which `BETWEEN` re-enters), expression lists, subqueries, FROM items, `CASE`, `EXISTS`, call arguments, window specifications, parentheses, `ARRAY[...]`,
 * subscripts, `AT TIME ZONE` and `INTERVAL` operands, `TOP (...)`. Python and .NET refuse the same shapes at the same depth.
 */
export const RECURSIVE_PRODUCTIONS: readonly string[] = ['exprCore', 'exprList', 'querySub', 'fromItem', 'caseExpression', 'callArgs', 'windowSpec', 'primaryPunct', 'primaryWord', 'postfix'];
/** The words an engine can read as a column although SQL takes them for constants, per dialect (live facts; see {@link COLUMN_WORDS}). */
export { COLUMN_WORDS as COLUMN_WORDS_BY_DIALECT };
