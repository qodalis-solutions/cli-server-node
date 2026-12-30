import {
    DataExplorerDialect,
    DataExplorerLanguage,
    DataExplorerProviderOptions,
    MONGO_READ_OPERATIONS,
    parseMongoQuery,
} from '@qodalis/server-abstractions';
import {
    esMaskError,
    esObjects,
    esReadOnlyError,
} from './elasticsearch-policy';
import {
    DataExplorerWriteEstimate,
    UNICODE_IDENTIFIER_MESSAGE,
    maskedColumnMessage,
    queryLengthError,
    queryTooLong,
} from './limits';
import {
    hasWriteStage,
    mongoMaskError,
    mongoObjectsOrError,
    mongoOutsideError,
    mongoParseMessage,
    mongoReadOnlyError,
    mongoRestrictedError,
    mongoWriteEstimate,
} from './mongo-policy';
import {
    foldName,
    isObjectAllowed,
    maskTextChecksOn,
} from './patterns';
import {
    redisObjects,
    redisReadOnlyError,
} from './redis-policy';
import {
    LONE_CARRIAGE_RETURN,
    SqlToken,
    UNICODE_IDENTIFIER,
    sqlTokenSets,
} from './sql-lexer';
import {
    DataExplorerStatementKind,
} from './sql-lists';
import {
    maskedScan,
    sqlMaskStructureError,
    sqlStatisticsError,
} from './sql-masks';
import {
    sqlObjectsOrUndefined,
    sqlUnfollowable,
} from './sql-objects';
import {
    identifierNameError,
    restrictedMaskCheck,
    restrictedObjectsCheck,
    unmodelledStatementError,
} from './sql-restricted';
import {
    sqlOutsideAccessIn,
    sqlQueryTextIn,
    sqlReadOnlyError,
} from './sql-read-only';
import {
    sqlIrreversible,
    sqlStatementKind,
    sqlWriteEstimate,
} from './sql-statements';

/**
 * Why a SQL statement reaches outside the database or the transaction, or undefined (also for a language that
 * is not SQL; a Mongo text is refused for `$out`, `$merge` and server-side JavaScript). The check of what a
 * read-only source must refuse whatever its provider does: functions that read or write files, large objects or
 * the server (`pg_read_file`, `lo_import`, `load_file`, `readfile`, `pg_ls_dir`), that act on another connection or
 * server (`dblink_exec`, `OPENQUERY`, `OPENROWSET`, `OPENDATASOURCE`), that change a session setting, a sequence
 * or a lock (`set_config`, `nextval`, `setval`, `pg_advisory_lock`), that stop a backend or reload the server
 * (`pg_terminate_backend`, `pg_cancel_backend`, `pg_reload_conf`), that hold the connection (`pg_sleep`, `SLEEP`,
 * `BENCHMARK`, `GET_LOCK`, `WAITFOR`), `INTO OUTFILE`, and the SQL Server statements that do not run in a transaction
 * (`SHUTDOWN`, `KILL`, `DBCC`, `RECONFIGURE`, `BACKUP`, `RESTORE`, `USE`, `CHECKPOINT`, `EXEC`, `xp_*`, `sp_OA*`).
 * The executor calls it for each statement of a read-only source, also when the provider only reads
 * (`readOnlyQueries`), where {@link readOnlyError} is not run. {@link readOnlyError} calls it too.
 * @param language - The source's language.
 * @param statement - One statement (or a whole text).
 * @param dialect - The source's dialect when known: SQL Server's words are refused for SQL Server and when it is
 * not known, `USE` and `KILL` also for MySQL, none for PostgreSQL and SQLite.
 * @returns The error text, or undefined when the statement reaches nowhere outside.
 */
export function outsideAccessError(
    language: DataExplorerLanguage | string,
    statement: string,
    dialect?: DataExplorerDialect,
): string | undefined {
    const tooLong = queryLengthError(statement);
    if (tooLong) return tooLong;
    switch (language) {
        case DataExplorerLanguage.Sql:
            return sqlOutsideAccessIn(sqlTokenSets(statement), statement, dialect);
        case DataExplorerLanguage.Shell:
        case DataExplorerLanguage.Json:
            return mongoOutsideError(statement);
        default:
            return undefined;
    }
}

/**
 * Why a statement is refused on a source that has `allowedObjects`, `maskColumns` or `dropColumns`: it runs query
 * text or names objects as strings, which the object and column checks cannot read. SQL: the functions of
 * {@link SQL_QUERY_TEXT_FUNCTIONS_POSTGRES} and its sibling lists (`query_to_xml`, `crosstab`, `ts_rewrite`,
 * `dblink`, `OPENQUERY`, `sys.dm_db_stats_histogram`, `pragma_table_info`, ...), the procedures `sp_executesql`,
 * `sp_prepexec`, `xp_*`, ..., `EXEC`/`EXECUTE` in every form, and as statements `DO`, `CALL`, `PREPARE`, `DEALLOCATE`
 * and `CREATE`/`ALTER` of a function, procedure, trigger, event or rule. Mongo: server-side JavaScript. Other
 * languages: undefined. The executor calls it for each statement of such a source, before the object and column
 * checks. {@link objectsError} and {@link maskedColumnError} call it too.
 * @param language - The source's language.
 * @param statement - One statement (or a whole text).
 * @param dialect - The source's dialect when known: every reading is checked whatever it is (a quote or comment one
 * dialect skips cannot hide a statement another runs); for SQL Server and when it is not known `EXEC` is refused in every form (reserved there).
 * @returns The error text, or undefined.
 */
export function queryTextFunctionError(
    language: DataExplorerLanguage | string,
    statement: string,
    dialect?: DataExplorerDialect,
): string | undefined {
    return queryLengthError(statement) ?? restrictedQueryError(language, statement, undefined, dialect);
}

/**
 * Why a query is refused under `maskColumns`/`dropColumns` (before it runs). SQL: it names a masked
 * or dropped column other than as a plain item of the select list (`SELECT email AS e`,
 * `upper(email)`, `WHERE email = ...`), uses a whole row as a value, escapes a name, runs query text
 * ({@link queryTextFunctionError}) or reads a statistics catalog (`pg_stats`, `DBCC SHOW_STATISTICS`). Mongo and
 * Elasticsearch: it reads a masked field under another name (`distinct`, `'$email'`, `$$ROOT`, a key in
 * `$group`/`$project`, an aggregation, `sort`, `docvalue_fields`, a script, ...).
 */
export function maskedColumnError(options: DataExplorerProviderOptions, query: string, knownColumns?: ReadonlySet<string>, parameterNames?: ReadonlySet<string>): string | undefined {
    const tooLong = queryLengthError(query);
    if (tooLong) return tooLong;
    // Masking `results` and `off` never refuse query text: the rules apply to the result columns only
    if (!maskTextChecksOn(options)) return undefined;
    let tokenSets: SqlToken[][] | undefined;
    if (options.maskColumns?.length || options.dropColumns?.length) {
        // The masked scan words this one for masks
        if (options.language === DataExplorerLanguage.Sql) {
            if (UNICODE_IDENTIFIER.test(query)) return UNICODE_IDENTIFIER_MESSAGE;
            tokenSets = sqlTokenSets(query);
        }
        const restricted = restrictedQueryError(options.language, query, tokenSets, options.dialect);
        if (restricted) return restricted;
        const statistics = options.language === DataExplorerLanguage.Sql ? sqlStatisticsError(tokenSets!) : undefined;
        if (statistics) return statistics;
        if (options.language === DataExplorerLanguage.Sql) {
            // A name the checks cannot compare (non-ASCII, longer than the engine keeps) is refused before anything else is read
            const unreadable = identifierNameError(options, query, parameterNames);
            if (unreadable) return unreadable;
            // A text the grammar models is accepted only when it parses completely (see sql-restricted.ts); any other statement is refused when it holds a query
            const checked = restrictedMaskCheck(options, query, knownColumns, parameterNames);
            if (checked) return checked.error;
            const unmodelled = unmodelledStatementError(query, options.dialect, tokenSets!);
            if (unmodelled) return unmodelled;
        }
        const unfollowable = options.language === DataExplorerLanguage.Sql ? sqlUnfollowable(tokenSets!) : undefined;
        if (unfollowable) return unfollowable;
        const renamed = maskedFieldError(options, query);
        if (renamed) return renamed;
    }
    const { references, refused } = maskedScan(options, query, tokenSets, knownColumns, parameterNames);
    if (refused) return refused;
    // The shapes that rename or copy a masked column without naming it (alias lists, `*` in a set operation or a subquery, FOR XML, SELECT INTO)
    const structure = tokenSets && options.language === DataExplorerLanguage.Sql ? sqlMaskStructureError(tokenSets) : undefined;
    if (structure) return structure;
    const named = references.find((r) => !r.plain);
    return named ? maskedColumnMessage(named.name) : undefined;
}

/**
 * Why a result is withheld: a masked or dropped column the query selects is missing from the
 * result's columns (it came back under another name, e.g. SQL Server `FOR JSON`). `columns` are
 * the result's columns before masking.
 */
export function maskedResultError(
    options: DataExplorerProviderOptions,
    query: string,
    columns: readonly string[] | null | undefined,
    parameterNames?: ReadonlySet<string>,
): string | undefined {
    const tooLong = queryLengthError(query);
    if (tooLong) return tooLong;
    if (!maskTextChecksOn(options)) return undefined;
    // The same comparison as the mask itself ({@link foldName}): a spelling that folds to a masked column is masked in the result too
    const names = new Set((columns ?? []).map((c) => foldName(String(c))));
    const missing = maskedScan(options, query, undefined, undefined, parameterNames).references.find((r) => !names.has(foldName(r.name)));
    return missing ? maskedColumnMessage(missing.name) : undefined;
}

/** The refusals for a masked field read under another name, by language (Mongo and Elasticsearch). */
export function maskedFieldError(options: DataExplorerProviderOptions, query: string): string | undefined {
    switch (options.language) {
        case DataExplorerLanguage.Shell:
        case DataExplorerLanguage.Json:
            return mongoMaskError(options, query);
        case DataExplorerLanguage.Elasticsearch:
            return esMaskError(options, query);
        default:
            return undefined;
    }
}

// ── Checks ──────────────────────────────────────────────────────────

/**
 * Why a read-only source refuses the query, or undefined when it only reads. SQL: one statement that starts with a
 * read, holds no write word, and passes {@link outsideAccessError} (so a function that acts outside the transaction,
 * `SHUTDOWN`, `USE`, `EXEC` are refused too); a column or alias called `copy`, `call` or `execute` is no hit.
 * Mongo: the read operations, no `$out`/`$merge`, no server-side JavaScript. Redis: the read commands. Elasticsearch:
 * reads, by the percent-decoded path. A reserved word counts as a statement only in statement position (not after
 * `.` or `AS`, not as a column followed by `,`, `)`, `=`, an operator or `FROM`): `SELECT id, backup FROM t` reads.
 * @param dialect - The source's dialect when known: the SQL Server words (`USE`, `KILL`, `BACKUP`, ...) are refused for
 * SQL Server and when it is not known, `USE` and `KILL` also for MySQL, none for PostgreSQL and SQLite.
 */
export function readOnlyError(
    language: DataExplorerLanguage | string,
    query: string,
    dialect?: DataExplorerDialect,
): string | undefined {
    const tooLong = queryLengthError(query);
    if (tooLong) return tooLong;
    switch (language) {
        case DataExplorerLanguage.Sql:
            return sqlReadOnlyError(query, dialect);
        case DataExplorerLanguage.Shell:
        case DataExplorerLanguage.Json:
            // MongoDB sources use either language
            return mongoReadOnlyError(query);
        case DataExplorerLanguage.Redis:
            return redisReadOnlyError(query);
        case DataExplorerLanguage.Elasticsearch:
            return esReadOnlyError(query);
        default:
            return `Read-only source: ${language} queries cannot be checked; set readOnly: false to allow them`;
    }
}

/**
 * Why a query's text cannot be read at all, for a language the policy reads itself (Mongo); undefined when it
 * parses or the policy has no reader for the language. A text that cannot be read is no write: the read-only
 * check does not answer it `read_only` (see `statementRefusal`).
 */
export function queryParseError(language: DataExplorerLanguage | string, query: string): string | undefined {
    if (language !== DataExplorerLanguage.Shell && language !== DataExplorerLanguage.Json) return undefined;
    const parsed = parseMongoQuery(query);
    return 'error' in parsed ? mongoParseMessage(parsed.error) : undefined;
}

/** The objects a query names, by language, or why they cannot be told; undefined when they cannot be told. */
export function queryObjectsOrError(
    language: DataExplorerLanguage | string,
    query: string,
    tokenSets?: SqlToken[][],
    dialect?: DataExplorerDialect,
): string[] | { error: string } | undefined {
    switch (language) {
        case DataExplorerLanguage.Sql:
            // A lone carriage return: the objects cannot be told (see sqlReadOnlyError)
            return LONE_CARRIAGE_RETURN.test(query) ? undefined : sqlObjectsOrUndefined(query, tokenSets, dialect);
        case DataExplorerLanguage.Shell:
        case DataExplorerLanguage.Json:
            return mongoObjectsOrError(query);
        case DataExplorerLanguage.Redis:
            return redisObjects(query);
        case DataExplorerLanguage.Elasticsearch:
            return esObjects(query);
        default:
            return undefined;
    }
}

/** The objects a query names, by language; undefined when they cannot be told (then refused under `allowedObjects`). */
export function queryObjects(language: DataExplorerLanguage | string, query: string): string[] | undefined {
    if (queryTooLong(query)) return undefined;
    const objects = queryObjectsOrError(language, query);
    return objects !== undefined && !Array.isArray(objects) ? undefined : objects;
}

/**
 * Why the query is refused under `allowedObjects`, or undefined: it runs query text ({@link queryTextFunctionError}), or
 * names an object no pattern allows. SQL objects are the tables it reads and the targets it writes, locks, grants
 * on, drops, renames or comments on; a statement whose target cannot be told (a first word the walker does not model,
 * `DROP INDEX name` without its table) is refused. Elasticsearch: every part of the decoded index list.
 */
export function objectsError(options: DataExplorerProviderOptions, query: string, parameterNames?: ReadonlySet<string>): string | undefined {
    const patterns = options.allowedObjects;
    if (!patterns?.length) return undefined;
    const tooLong = queryLengthError(query);
    if (tooLong) return tooLong;
    // A lone carriage return: the objects cannot be told (see sqlReadOnlyError)
    if (options.language === DataExplorerLanguage.Sql && LONE_CARRIAGE_RETURN.test(query)) return 'This source only accepts queries that name the objects they read';
    const tokenSets = options.language === DataExplorerLanguage.Sql ? sqlTokenSets(query) : undefined;
    const restricted = restrictedQueryError(options.language, query, tokenSets, options.dialect);
    if (restricted) return restricted;
    if (tokenSets) {
        const unreadable = identifierNameError(options, query, parameterNames);
        if (unreadable) return unreadable;
        // A text the grammar models: every object it names must be allowed, and the whole text must parse (see sql-restricted.ts)
        const checked = restrictedObjectsCheck(options, query, parameterNames);
        if (!('unmodelled' in checked)) return checked.error;
        const unmodelled = unmodelledStatementError(query, options.dialect, tokenSets);
        if (unmodelled) return unmodelled;
    }
    const unfollowable = tokenSets ? sqlUnfollowable(tokenSets) : undefined;
    if (unfollowable) return unfollowable;
    const objects = queryObjectsOrError(options.language, query, tokenSets, options.dialect);
    if (objects === undefined) return 'This source only accepts queries that name the objects they read';
    if (!Array.isArray(objects)) return objects.error;
    const denied = objects.find((o) => !isObjectAllowed(o, patterns, options.language));
    return denied ? `'${denied}' is not available on this source` : undefined;
}

/**
 * Why a query is refused on a source that restricts what it shows (`allowedObjects`, `maskColumns` or
 * `dropColumns`) whatever objects it names: SQL that runs query text or names a table as a string
 * (see {@link SQL_QUERY_TEXT_FUNCTIONS_POSTGRES}), and Mongo server-side JavaScript.
 */
export function restrictedQueryError(language: DataExplorerLanguage | string, query: string, tokenSets?: SqlToken[][], dialect?: DataExplorerDialect): string | undefined {
    switch (language) {
        case DataExplorerLanguage.Sql:
            return sqlQueryTextIn(tokenSets ?? sqlTokenSets(query), query, dialect);
        case DataExplorerLanguage.Shell:
        case DataExplorerLanguage.Json:
            return mongoRestrictedError(query);
        default:
            return undefined;
    }
}

/**
 * What one statement does, by language. SQL: the first keyword after comments and a `WITH` prefix (a CTE
 * followed by `INSERT`, `UPDATE` or `DELETE` is that write; `SELECT ... INTO` is `ddl`); a statement that
 * reads but holds a write word, or calls a function that acts outside the transaction, is `other-write`. A piece
 * that holds several statements, a routine or a T-SQL block is the most severe kind of anything in it (`ddl` wins
 * over the data writes, `delete` over `update` over `insert`; `other-write` over all; `read` when it holds no write). Mongo: by operation; a text the reader refuses is `other-write`.
 * Redis and Elasticsearch: `read` when the read-only check accepts it, else `other-write`.
 */
export function statementKind(language: DataExplorerLanguage | string, statement: string, dialect?: DataExplorerDialect): DataExplorerStatementKind {
    if (queryTooLong(statement)) return 'other-write';
    switch (language) {
        case DataExplorerLanguage.Sql:
            return sqlStatementKind(statement, dialect);
        case DataExplorerLanguage.Shell:
        case DataExplorerLanguage.Json: {
            const parsed = parseMongoQuery(statement);
            if ('error' in parsed) return 'other-write';
            if (parsed.kind === 'show') return 'read';
            // $out and $merge write a collection, whatever the operation reads
            if (hasWriteStage(parsed.args)) return 'other-write';
            if (MONGO_READ_OPERATIONS.includes(parsed.operation)) return 'read';
            if (parsed.operation.startsWith('insert')) return 'insert';
            if (parsed.operation.startsWith('update')) return 'update';
            if (parsed.operation.startsWith('delete')) return 'delete';
            return 'other-write';
        }
        case DataExplorerLanguage.Redis:
        case DataExplorerLanguage.Elasticsearch:
            return readOnlyError(language, statement) === undefined ? 'read' : 'other-write';
        default:
            return 'other-write';
    }
}

/**
 * Whether one statement cannot be undone, or cannot be told to (only meaningful for a statement that writes): SQL `DROP`, `TRUNCATE`, `ALTER ... DROP`,
 * `DELETE` and `UPDATE` with no condition (see {@link sqlIrreversible}); Mongo `deleteMany` / `updateMany` (and any `delete*` / `update*` but the
 * `One` forms) with an empty or missing filter, and a text the Mongo reader refuses. Other languages: false.
 */
export function statementIrreversible(language: DataExplorerLanguage | string, statement: string, dialect?: DataExplorerDialect): boolean {
    switch (language) {
        case DataExplorerLanguage.Sql:
            return sqlIrreversible(statement, dialect);
        case DataExplorerLanguage.Shell:
        case DataExplorerLanguage.Json: {
            const parsed = parseMongoQuery(statement);
            if ('error' in parsed) return true;
            if (parsed.kind !== 'call') return false;
            if (!/^(delete|update)/.test(parsed.operation) || parsed.operation === 'deleteOne' || parsed.operation === 'updateOne') return false;
            const filter = parsed.args[0];
            return filter === undefined || filter === null || typeof filter !== 'object' || Array.isArray(filter) || Object.keys(filter).length === 0;
        }
        default:
            return false;
    }
}

/**
 * The count that tells what a write touches, or undefined when it cannot be told safely. The caller must
 * (a) run the full policy (read-only where it applies, `objectsError`, `maskedColumnError`) on the original
 * statement before asking for the estimate, and (b) run `countQuery` through the same policy and, on a source
 * that has one, its read-only path (the count must not become a way to learn a masked column or to write):
 * the estimate itself holds `countQuery` to one read (one statement under every SQL reading, accepted by
 * {@link readOnlyError}), but it does not check what that read names. SQL: exactly
 * `UPDATE <one table> SET ... [WHERE ...]` or `DELETE FROM <one table> [WHERE ...]` (no join, table list,
 * `USING`, subquery target, `RETURNING`/`OUTPUT`, `LIMIT`/`TOP` or CTE): `SELECT COUNT(*) FROM <table> [WHERE <the
 * same condition>]`. Mongo `updateOne`, `updateMany`, `deleteOne`, `deleteMany`: `countDocuments` of the filter.
 */
export function writeEstimateQuery(
    language: DataExplorerLanguage | string,
    statement: string,
    dialect?: DataExplorerDialect,
): DataExplorerWriteEstimate | undefined {
    if (queryTooLong(statement)) return undefined;
    switch (language) {
        case DataExplorerLanguage.Sql:
            return sqlWriteEstimate(statement, dialect);
        case DataExplorerLanguage.Shell:
        case DataExplorerLanguage.Json:
            return mongoWriteEstimate(statement);
        default:
            return undefined;
    }
}
