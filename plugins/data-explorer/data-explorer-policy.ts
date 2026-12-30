/**
 * `allowedObjects`, `maskColumns`, `dropColumns` and `readOnly` are a best-effort filter over query text, NOT a security
 * boundary: keep data that must stay hidden out of the database account's reach (column grants, views, a read-only login).
 * On a SQL source that restricts what may be read (`allowedObjects`, or masks and drops in `strict` masking) the checks accept only
 * the texts their recogniser can parse (`policy/sql-grammar.ts` reads ALL of the text under every reading of the dialect and refuses what
 * it cannot follow, naming the first such construct). That is a best-effort filter over text: engines differ in how they read names and
 * tokens, so it is not a guarantee.
 *
 * The data explorer policy: what stands between a query text from a signed-in user (permission `data:query`) and a
 * database. A read-only check per language, the objects a source allows (glob patterns over tables, collections,
 * keys and indices), the columns it masks or drops, the statements it may confirm. This file is the facade: it
 * re-exports the checks, which live by responsibility in `policy/`, bottom to top:
 *
 * - `patterns` (the linear wildcard matcher and the compiled patterns), `limits` (the length bound, the rate limiter,
 *   shared messages), `sql-lists` (every keyword and function list, as data), `sql-lexer` (tokens and readings);
 * - `sql-grammar` + `sql-restricted` (the recogniser of restricted SQL sources), `sql-read-only`, `sql-objects`, `sql-masks`,
 *   `sql-statements` (SQL), `mongo-policy`, `elasticsearch-policy`,
 *   `redis-policy`, `results` (masking results, listings, schemas, name case);
 * - `checks` (the checks by language), and this facade.
 *
 * What these checks cannot stop
 *
 * The checks read query text and every list they use is a denylist: it misses what extensions and later versions of
 * a database add. What they cannot see, they cannot stop:
 *
 * - Functions and procedures run code the checks cannot read. A user-defined function (also one in the `WHERE` of a
 *   write, which the confirmation count runs first) can read, write or call anything its owner can. Grant `EXECUTE`
 *   sparingly.
 * - Views, synonyms, inheritance children, foreign tables, Elasticsearch aliases and field aliases read what they point
 *   at. Allow a view only if everything under it may be shown.
 * - A bare SQL pattern (`orders`) matches that table in any schema or database of the server (`otherdb.dbo.orders`; a
 *   four-part linked-server name is refused). Use qualified patterns (`public.orders`) to pin one.
 * - Functions and views are the documented limit of the SQL checks, and JSON keys are hidden only when the whole JSON
 *   value is selected (the checks refuse the JSON operators and functions on a source that masks columns, not every
 *   function that could return a key).
 * - Filters on a masked field are allowed (SQL refuses them, Mongo and Elasticsearch do not): `find({email: /^a/})`
 *   and a `term` query tell, row by row, whether a value matches. Grant the field away if that matters.
 * - Catalogs and listings show names: `SHOW TABLES`, `SHOW TRIGGERS` (with their bodies), `information_schema` where it
 *   is allowed, `GET /_cat/indices` on a source without `allowedObjects`.
 * - Superuser and administrator functions are not all listed (`pg_file_settings`, `pg_hba_file_rules`,
 *   `pg_replication_origin_create`, `OPTION (QUERYTRACEON)`, `EXECUTE AS` with IMPERSONATE). Never connect with an
 *   administrator account.
 * - A mask in SQL works by the name of a result column: a table pattern such as `users.*` names no column of a result
 *   and masks nothing (use `allowedObjects` to hide a table), and a mask on a writable source can be defeated by
 *   copying a column into another table with `INSERT ... SELECT`.
 * - Writes on a writable source with `allowedObjects` can reach other tables through `ON DELETE CASCADE`, triggers
 *   and `INSERT ... SELECT` into an allowed table followed by a read. Use `readOnly: true` (the default) for masked
 *   data.
 * - "Read-only" is only as strong as the database makes it. On SQL Server it is a transaction that is rolled back, which
 *   does not undo `SHUTDOWN`, `KILL`, `DBCC`, `RECONFIGURE`, `BACKUP`, `RESTORE`, sequence steps or a `COMMIT` hidden in a
 *   text the checks missed; the other engines have the same kind of gap (DDL that commits, functions outside the
 *   transaction). The checks are best effort over text. Give the source a login that is only `db_datareader` (and `DENY`
 *   on what must stay hidden) on SQL Server, `SELECT` only elsewhere, when the data matters. Details of what the SQL
 *   checks read, and how, are in "How the SQL checks read a text" below.
 * - Redis evaluates `KEYS` and `SCAN MATCH` patterns itself: a pattern of many `*` is slow on Redis before 7.0.9, and
 *   `KEYS` on a large database blocks Redis. Prefer `SCAN`.
 * - A mask works by spelling: a database can read a different spelling, keyword or operator as the masked column (a collation that equates letters, a word that is both a keyword and a column name, PostgreSQL's `@` operator). The checks refuse every name with a non-ASCII character and read the words they know, but a column grant is the only certain mask.
 * - Masking is a convenience, not protection, where it cannot follow the text. `masking: 'results'` never refuses query text:
 *   only a result column whose name is a rule is masked or dropped, so an alias or an expression returns the real value and a
 *   sort or filter on a masked column tells its order (`masking: 'off'` applies no rule). In `strict`, PostgreSQL reads
 *   `u.quote_literal` as `quote_literal(u)`, a whole row as text: the checks refuse the names of the core functions that take a
 *   row, and cannot know a user-defined or extension function that does. Every function list (outside the transaction, query
 *   text, whole rows) is a deny-list that cannot be complete: the read-only transaction and the database account are the real
 *   protection.
 *
 * Give the source a database account that cannot read or change what must be protected.
 */
export {
    outsideAccessError,
    queryTextFunctionError,
    maskedColumnError,
    maskedResultError,
    readOnlyError,
    queryParseError,
    queryObjects,
    objectsError,
    statementKind,
    writeEstimateQuery,
} from './policy/checks';
export {
    isReadOnly,
    missingPermissions,
    canUseSource,
    canExport,
    UNICODE_IDENTIFIER_MESSAGE,
    maskedColumnMessage,
    wholeRowMessage,
    DataExplorerRateLimiter,
    MAX_QUERY_LENGTH,
    queryLengthError,
} from './policy/limits';
export type {
    DataExplorerWriteEstimate,
} from './policy/limits';
export {
    MONGO_SERVER_SCRIPT_OPERATORS,
    mongoQueryCollections,
} from './policy/mongo-policy';
export {
    globToRegExp,
    matchesAny,
    isObjectAllowed,
    isSqlNameAllowed,
    maskingMode,
    maskTextChecksOn,
    ruleColumns,
    MASKING_MODES,
} from './policy/patterns';
export {
    objectAllowed,
    MASK,
    applyColumnPolicy,
    columnHit,
    nameCaseHint,
    ansiQuoteName,
    fixNameCase,
    filterSchema,
    filterListing,
} from './policy/results';
export {
    SQL_READINGS,
    sqlReadingFor,
    tokenizeSql,
} from './policy/sql-lexer';
export type {
    SqlReading,
} from './policy/sql-lexer';
export {
    SQL_QUERY_TEXT_FUNCTIONS_POSTGRES,
    SQL_DBLINK_FUNCTIONS,
    SQL_QUERY_TEXT_FUNCTIONS_MSSQL,
    SQL_QUERY_TEXT_PROCEDURES_MSSQL,
    SQL_OUTSIDE_FUNCTIONS_POSTGRES,
    SQL_OUTSIDE_FUNCTIONS_MYSQL,
    SQL_OUTSIDE_FUNCTIONS_SQLITE,
    SQL_SIDE_EFFECT_FUNCTIONS,
} from './policy/sql-lists';
export type {
    DataExplorerStatementKind,
} from './policy/sql-lists';
export {
    sqlObjects,
} from './policy/sql-objects';
export {
    recognise,
    INTERNAL_REFUSAL,
    MAX_DEPTH,
    MAX_NAME_PARTS_FOLLOWED,
    TSQL_TABLE_HINTS,
} from './policy/sql-grammar';
export type {
    Recognition,
    Refusal,
    GrammarDialect,
} from './policy/sql-grammar';
export {
    parseRestricted,
    restrictedObjectsCheck,
    restrictedMaskCheck,
} from './policy/sql-restricted';
export {
    splitSqlStatements,
} from './policy/sql-statements';
export { statementIrreversible } from './policy/checks';
