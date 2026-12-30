import {
    DataExplorerDialect,
} from '@qodalis/server-abstractions';
import {
    DataExplorerWriteEstimate,
    queryTooLong,
} from './limits';
import {
    SQL_READINGS,
    STANDARD_READING,
    SqlReading,
    SqlToken,
    beginOpensBlock,
    isBlankSql,
    isNameToken,
    isPunctToken,
    isTsqlTokens,
    isWord,
    skipParentheses,
    sqlReadingFor,
    sqlReadingsFor,
    sqlTokenSets,
    startsRoutine,
    tokenizeSql,
} from './sql-lexer';
import {
    DataExplorerStatementKind,
    KIND_SEVERITY,
    ROUTINE_HEAD_TOKENS,
    SQL_CONTROL_FLOW_WORDS,
    SQL_ESTIMATE_REFUSED,
    SQL_KIND_BY_WORD,
    SQL_OTHER_WRITE_START_WORDS,
    SQL_OTHER_WRITE_WORDS,
    SQL_STATEMENT_START_WORDS,
    SQL_TSQL_RESERVED_WORDS,
} from './sql-lists';
import {
    hiddenStatementStart,
    isNameUse,
    isTransactSql,
    leadingWordIndex,
    readStartsFor,
    sqlOutsideAccessIn,
    sqlQueryTextIn,
    sqlReadOnlyError,
    sqlReadOnlyStructureError,
} from './sql-read-only';

/**
 * Whether a text read under `reading` may be T-SQL, whose control flow holds statements a `;` does not end: the SQL
 * Server reading, and the standard one (no dialect given).
 */
export function mayBeTransactSql(reading: SqlReading): boolean {
    return !!reading.unicodeLettersOnly || reading === STANDARD_READING;
}

/** Splits at the `;` that are outside strings, quoted identifiers and comments under `reading`; see {@link splitSqlStatements}. */
export function splitSqlStatementsAs(query: string, reading: SqlReading): string[] {
    const statements: string[] = [];
    let from = 0;
    const push = (to: number): void => {
        const statement = query.slice(from, to).trim();
        if (statement && !isBlankSql(statement, reading)) statements.push(statement);
    };
    // MySQL's /*! ... */ is one comment here: its `;` do not split (the checks read its text as MySQL runs it)
    const tokens = tokenizeSql(query, reading, false);
    const transactSql = mayBeTransactSql(reading);
    let first = 0;
    // Whether the statement so far holds a `BEGIN` that opens a block at depth 0 (kept as the tokens are read, so no token is read twice)
    let block = false;
    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (isPunctToken(t, '(')) depth++;
        else if (isPunctToken(t, ')')) depth--;
        else if (transactSql && depth === 0 && isWord(t, 'BEGIN') && beginOpensBlock(tokens, i)) block = true;
        if (!isPunctToken(t, ';')) continue;
        // A routine body or a T-SQL block runs to the end of the text: the rest is this one statement
        const head = tokens.slice(first, Math.min(i, first + ROUTINE_HEAD_TOKENS));
        if (startsRoutine(head) || (transactSql && (block || SQL_CONTROL_FLOW_WORDS.has(head[0]?.kind === 'word' ? head[0].value : '')))) break;
        push(t.start!);
        from = t.end!;
        first = i + 1;
        block = false;
        depth = 0;
    }
    push(query.length);
    return statements;
}

/**
 * Splits a SQL batch at the `;` that are outside strings, quoted identifiers, comments and (Postgres)
 * dollar quotes, under the one reading of `dialect` ({@link sqlReadingFor}). Statements are trimmed, keep
 * their own comments and never include the `;`; empty ones and ones holding only comments are dropped.
 * SQL Server runs statements without a `;` between them: such a chunk stays one element. Once a statement
 * starts with `CREATE`/`ALTER` of a procedure, function, trigger, event, package or rule (also with
 * `OR REPLACE`, `OR ALTER`, `DEFINER=...`, `TEMP`) or with a `BEGIN` that opens a block, the rest of
 * the text is that one statement: its body holds `;`. So it is, for SQL Server and when no dialect is given, once a
 * statement starts with `IF`, `WHILE`, `DECLARE` or `TRY` or holds a block `BEGIN` at depth 0 (`IF 1=0 BEGIN SELECT 1;
 * DELETE FROM b; END` is one statement). {@link statementKind} says the most severe kind of anything in such a piece.
 * MySQL's `/*! ... *\/` stays whole.
 */
export function splitSqlStatements(query: string, dialect?: DataExplorerDialect): string[] {
    // A text over the length bound is not read: it stays one statement, and every check refuses it ({@link queryLengthError})
    if (queryTooLong(query)) return [query];
    return splitSqlStatementsAs(query, sqlReadingFor(dialect));
}

/** The index of the statement after a `WITH name [(columns)] AS [[NOT] MATERIALIZED] (...) [, ...]` prefix; -1 when it does not read so. */
export function skipCtes(tokens: SqlToken[]): number {
    let i = 1;
    if (isWord(tokens[i], 'RECURSIVE')) i++;
    // SQL Server: `WITH XMLNAMESPACES (...) SELECT ...`, or followed by `, name AS (...)`
    if (isWord(tokens[1], 'XMLNAMESPACES') && isPunctToken(tokens[2], '(')) {
        i = skipParentheses(tokens, 2);
        if (i < 0) return -1;
        if (!isPunctToken(tokens[i], ',')) return i;
        i++;
    }
    for (;;) {
        if (!isNameToken(tokens[i])) return -1;
        i++;
        if (isPunctToken(tokens[i], '(')) i = skipParentheses(tokens, i);
        if (i < 0 || !isWord(tokens[i], 'AS')) return -1;
        i++;
        if (isWord(tokens[i], 'NOT')) i++;
        if (isWord(tokens[i], 'MATERIALIZED')) i++;
        if (!isPunctToken(tokens[i], '(')) return -1;
        i = skipParentheses(tokens, i);
        if (i < 0) return -1;
        if (!isPunctToken(tokens[i], ',')) return i;
        i++;
    }
}

export const moreSevere = (a: DataExplorerStatementKind, b: DataExplorerStatementKind): DataExplorerStatementKind => (KIND_SEVERITY[b] > KIND_SEVERITY[a] ? b : a);

/** The tokens split at `;`, the parts with no token left out. */
export function sqlParts(tokens: SqlToken[]): SqlToken[][] {
    const parts: SqlToken[][] = [[]];
    for (const t of tokens) {
        if (isPunctToken(t, ';')) parts.push([]);
        else parts[parts.length - 1].push(t);
    }
    return parts.filter((part) => part.length > 0);
}

/**
 * Whether the tokens of one statement hold others a `;` does not end (see {@link splitSqlStatements}): a routine, a
 * `BEGIN` block, or (for a reading that may be T-SQL) a control-flow first word or a block `BEGIN` at depth 0.
 */
export function holdsOtherStatements(tokens: SqlToken[], reading: SqlReading): boolean {
    if (startsRoutine(tokens.slice(0, ROUTINE_HEAD_TOKENS))) return true;
    if (!mayBeTransactSql(reading)) return false;
    if (tokens[0]?.kind === 'word' && SQL_CONTROL_FLOW_WORDS.has(tokens[0].value)) return true;
    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
        if (isPunctToken(tokens[i], '(')) depth++;
        else if (isPunctToken(tokens[i], ')')) depth--;
        else if (depth === 0 && isWord(tokens[i], 'BEGIN') && beginOpensBlock(tokens, i)) return true;
    }
    return false;
}

/** Whether the tokens at `i` are a user or local variable name: `@` with a name written right after it (`@x`, `` @`a b` ``), not `@@` (a system variable). */
function variableAt(part: SqlToken[], i: number): boolean {
    const at = part[i];
    const name = part[i + 1];
    return isPunctToken(at, '@') && (name?.kind === 'word' || name?.kind === 'ident') && name.start !== undefined && name.start === at.end;
}

/**
 * Whether one statement (the tokens between `;`) only assigns or declares the statement's own variables, which changes no data
 * and no setting: MySQL `SET @x := 2` and `SET @x = 2, @y = 3`, T-SQL `SET @x = 1` and `DECLARE @x int, @y int = 2`. Every item
 * must start with `@name` (not `@@name`, not a setting or `GLOBAL`/`SESSION`/`LOCAL`/`ROLE`), a `SET` item continues with `=`
 * or `:=`, a comma at the top level must be followed by another `@name`, and no word that starts a statement
 * ({@link SQL_STATEMENT_START_WORDS}: `SET`, `EXEC`, `KILL`, a second `DECLARE`, ...) may stand at the top level of what is
 * assigned, since T-SQL runs a statement after another without a `;`. The value is read like any other text: a write word or a
 * call that reaches outside in it still makes the whole text a write.
 */
export function isVariableStatement(part: SqlToken[]): boolean {
    const declare = isWord(part[0], 'DECLARE');
    if (!declare && !isWord(part[0], 'SET')) return false;
    let i = 1;
    for (;;) {
        if (!variableAt(part, i)) return false;
        i += 2;
        if (!declare) {
            if (isPunctToken(part[i], '=')) i++;
            else if (isPunctToken(part[i], ':') && isPunctToken(part[i + 1], '=') && part[i].end === part[i + 1].start) i += 2;
            else return false;
        }
        let depth = 0;
        for (; i < part.length; i++) {
            const t = part[i];
            if (isPunctToken(t, '(')) depth++;
            else if (isPunctToken(t, ')') && --depth < 0) return false;
            else if (depth === 0 && isPunctToken(t, ',')) break;
            else if (depth === 0 && t.kind === 'word' && SQL_STATEMENT_START_WORDS.has(t.value)) return false;
        }
        if (depth !== 0) return false;
        if (i >= part.length) return true;
        i++;
    }
}

/** The tokens from `i` to the next `;`. */
function statementFrom(tokens: SqlToken[], i: number): SqlToken[] {
    let end = i;
    while (end < tokens.length && !isPunctToken(tokens[end], ';')) end++;
    return tokens.slice(i, end);
}

/** The most severe kind of anything in a piece of several statements (any write word outside strings and comments counts), `read` when it holds none. */
export function mostSevereKind(tokens: SqlToken[], statement: string, dialect?: DataExplorerDialect): DataExplorerStatementKind {
    let kind: DataExplorerStatementKind = 'read';
    // Whether the statement (the part up to the last `;`) holds a SELECT and no INSERT: its INTO then creates a table
    let selectSeen = false;
    let insertSeen = false;
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (isPunctToken(t, ';')) {
            selectSeen = false;
            insertSeen = false;
            continue;
        }
        if (t.kind !== 'word') continue;
        // A statement of the statement's own variables changes nothing; any other SET (a setting, GLOBAL, ROLE, ...) is a write
        if (t.value === 'SET' && (i === 0 || isPunctToken(tokens[i - 1], ';')) && !isVariableStatement(statementFrom(tokens, i))) {
            kind = moreSevere(kind, 'other-write');
        }
        const call = isPunctToken(tokens[i + 1], '(');
        const byWord = SQL_KIND_BY_WORD[t.value];
        if (byWord && !(call && (t.value === 'REPLACE' || t.value === 'INSERT' || t.value === 'TRUNCATE'))) {
            kind = moreSevere(kind, byWord);
            if (t.value === 'INSERT' || t.value === 'REPLACE') insertSeen = true;
        } else if (t.value === 'SELECT') {
            selectSeen = true;
        } else if (t.value === 'INTO' && selectSeen && !insertSeen) {
            kind = moreSevere(kind, 'ddl');
        } else if (SQL_OTHER_WRITE_WORDS.has(t.value) || (SQL_OTHER_WRITE_START_WORDS.has(t.value) && (i === 0 || isPunctToken(tokens[i - 1], ';')))) {
            kind = moreSevere(kind, 'other-write');
        }
    }
    // A statement T-SQL starts with no `;` before it, or one that is no read (`DISABLE TRIGGER`, `RECEIVE`, `LISTEN`, ...): not provably a read
    if (transactSqlSource(dialect) && hiddenStatementStart(tokens, dialect) !== undefined) kind = moreSevere(kind, 'other-write');
    return sqlOutsideAccessIn([tokens], statement, dialect) !== undefined ? 'other-write' : kind;
}

export /** The kind of a `MERGE` by its actions: `delete` over `update` over `insert`. */
function mergeKind(tokens: SqlToken[]): DataExplorerStatementKind {
    let kind: DataExplorerStatementKind = 'insert';
    for (let i = 0; i + 1 < tokens.length; i++) {
        if (!isWord(tokens[i], 'THEN')) continue;
        if (isWord(tokens[i + 1], 'DELETE')) return 'delete';
        if (isWord(tokens[i + 1], 'UPDATE')) kind = 'update';
    }
    return kind;
}

/** Whether a statement of a source of this dialect (none: any) may be T-SQL, whose statements follow each other with no `;`. */
function transactSqlSource(dialect: DataExplorerDialect | undefined): boolean {
    return isTransactSql(dialect);
}

function sqlStatementKindAs(statement: string, reading: SqlReading, dialect?: DataExplorerDialect): DataExplorerStatementKind {
    const tokens = tokenizeSql(statement, reading);
    // A character no database reads the same way (a Unicode space, a zero-width character, a control character, a fullwidth form) outside a string,
    // a quoted name and a comment: what the text does cannot be told, so it is not a read
    if (tokens.unclassified && (!dialect || sqlReadingsFor(dialect).includes(reading))) return 'other-write';
    const parts = sqlParts(tokens);
    // Several statements, a routine or a block in one piece: the most severe kind of anything in it
    if (parts.length > 1 || (parts.length === 1 && holdsOtherStatements(parts[0], reading))) return mostSevereKind(tokens, statement, dialect);
    // The statement itself: blank statements around it (`;; SELECT 1 ;`) are no part of it
    const statementTokens = parts[0] ?? tokens;
    // A read may be written in parentheses: `(SELECT 1) UNION (SELECT 2)`
    const lead = leadingWordIndex(statementTokens);
    const at = isWord(statementTokens[lead], 'WITH') && lead === 0 ? skipCtes(statementTokens) : lead;
    const first = at < 0 ? undefined : statementTokens[at];
    if (first?.kind !== 'word') return 'other-write';
    // Assigning or declaring the statement's own variables: what its values do is its kind (a read when they only read)
    if (at === 0 && isVariableStatement(statementTokens)) return mostSevereKind(statementTokens, statement, dialect);
    // MERGE is what its actions do: a `THEN DELETE` deletes, else a `THEN UPDATE` updates, else it inserts
    if (first.value === 'MERGE') return mergeKind(statementTokens);
    const byWord = SQL_KIND_BY_WORD[first.value];
    if (byWord) return byWord;
    if (!readStartsFor(dialect).has(first.value)) return 'other-write';
    // A read that holds no write word and reaches nowhere outside (the side-effect functions are among them)
    if (sqlReadOnlyStructureError(tokens, dialect) === undefined && sqlOutsideAccessIn([tokens], statement, dialect) === undefined && !(transactSqlSource(dialect) && hiddenStatementStart(statementTokens, dialect) !== undefined)) return 'read';
    // SELECT ... INTO creates a table
    return first.value === 'SELECT' && tokens.some((t) => isWord(t, 'INTO')) && !tokens.some((t) => isWord(t, 'INSERT')) ? 'ddl' : 'other-write';
}

/**
 * Under every reading, the most severe kind (a statement a reading hides a write in is that write). With the source's `dialect`
 * only what that database can run counts as a statement: the T-SQL rules (a statement after a read with no `;`) apply to SQL Server or
 * an unknown dialect, so `SELECT 1 open` on PostgreSQL or MySQL is a read.
 */
export function sqlStatementKind(statement: string, dialect?: DataExplorerDialect): DataExplorerStatementKind {
    let kind: DataExplorerStatementKind = 'read';
    for (const reading of SQL_READINGS) kind = moreSevere(kind, sqlStatementKindAs(statement, reading, dialect));
    return kind;
}

/**
 * Whether one SQL statement cannot be undone, or cannot be told to: `DROP`, `TRUNCATE`, `ALTER` with a `DROP` clause, and `DELETE` or `UPDATE` with no
 * `WHERE` of its own at the top level (a `WHERE` inside parentheses is a subquery's). Read under every reading ({@link SQL_READINGS}) as the other
 * checks are, after a `WITH` prefix: a reading that sees no condition, a character no database reads the same way, or text that does not start with a
 * statement word counts; so does a second statement start with no `;` before it where the dialect allows it (SQL Server, unknown). `MERGE` and a MySQL executable comment (slash, star, bang) are not told apart: they count too.
 */
export function sqlIrreversible(statement: string, dialect?: DataExplorerDialect): boolean {
    if (statement.includes('/*!') || statement.includes('/*M!')) return true;
    for (const reading of SQL_READINGS) {
        const tokens = tokenizeSql(statement, reading);
        if (tokens.unclassified) return true;
        const parts = sqlParts(tokens);
        if (parts.length !== 1) return true;
        const part = parts[0];
        const lead = leadingWordIndex(part);
        const at = isWord(part[lead], 'WITH') && lead === 0 ? skipCtes(part) : lead;
        const first = at < 0 ? undefined : part[at];
        if (first?.kind !== 'word') return true;
        if (first.value === 'DROP' || first.value === 'TRUNCATE' || first.value === 'MERGE') return true;
        // SQL Server (and an unknown dialect) runs a statement that follows another with no `;`: a second statement start inside the text is several statements
        if (isTransactSql(dialect) && isTsqlTokens(part)) {
            let nest = 0;
            for (let i = at + 1; i < part.length; i++) {
                const t = part[i];
                if (isPunctToken(t, '(')) nest++;
                else if (isPunctToken(t, ')')) nest--;
                else if (nest === 0 && t.kind === 'word' && t.value !== 'SELECT' && t.value !== 'WITH' && !(t.value === 'SET' && first.value === 'UPDATE') && SQL_STATEMENT_START_WORDS.has(t.value) && (!isNameUse(part, i, dialect) || SQL_TSQL_RESERVED_WORDS.has(t.value))) return true;
            }
        }
        if (first.value === 'ALTER') {
            if (part.some((t) => isWord(t, 'DROP'))) return true;
            continue;
        }
        if (first.value === 'DELETE' || first.value === 'UPDATE') {
            let depth = 0;
            let where = false;
            for (let i = at + 1; i < part.length; i++) {
                if (isPunctToken(part[i], '(')) depth++;
                else if (isPunctToken(part[i], ')')) depth--;
                else if (depth === 0 && isWord(part[i], 'WHERE')) where = true;
            }
            if (!where || depth !== 0) return true;
        }
    }
    return false;
}

export function sqlEstimateAs(statement: string, reading: SqlReading, dialect?: DataExplorerDialect): DataExplorerWriteEstimate | undefined {
    const tokens = tokenizeSql(statement, reading);
    const first = tokens[0];
    if (first?.kind !== 'word' || tokens.some((t) => isPunctToken(t, ';'))) return undefined;
    // MySQL runs the text of /*! ... */: what it holds is not what the other readings see
    if (statement.includes('/*!') || statement.includes('/*M!')) return undefined;
    const update = first.value === 'UPDATE';
    let i = 1;
    if (!update) {
        if (first.value !== 'DELETE' || !isWord(tokens[1], 'FROM')) return undefined;
        i = 2;
    }
    if (!isNameToken(tokens[i])) return undefined;
    const nameStart = i;
    const parts = [tokens[i++].raw];
    while (isPunctToken(tokens[i], '.') && isNameToken(tokens[i + 1])) {
        parts.push(tokens[i + 1].raw);
        i += 2;
    }
    const table = statement.slice(tokens[nameStart].start, tokens[i - 1].end);
    // UPDATE <table> SET ...; DELETE FROM <table> [WHERE ...]: an alias, a second table or a hint is not an estimate
    if (update ? !isWord(tokens[i], 'SET') : i < tokens.length && !isWord(tokens[i], 'WHERE')) return undefined;
    let depth = 0;
    let lowest = 0;
    let where: SqlToken | undefined;
    let end = statement.length;
    // The words after the table (after `SET` for an update: that one is the clause) are all read, also behind ORDER BY
    for (let j = update ? i + 1 : i; j < tokens.length; j++) {
        const t = tokens[j];
        if (isPunctToken(t, '(')) depth++;
        else if (isPunctToken(t, ')')) lowest = Math.min(lowest, --depth);
        if (depth !== 0 || t.kind !== 'word') continue;
        if (update && t.value === 'FROM') return undefined;
        // A word that changes which rows the write touches or starts another statement ends the estimate, unless it stands as
        // a name (`WHERE open = 1`, `AND show`, `limit = 5`): after an operand it never does
        // On SQL Server (and for an unknown dialect) a reserved word is never a name
        if ((SQL_ESTIMATE_REFUSED.has(t.value) || SQL_STATEMENT_START_WORDS.has(t.value)) && (!isNameUse(tokens, j, dialect) || (isTransactSql(dialect) && isTsqlTokens(tokens) && SQL_TSQL_RESERVED_WORDS.has(t.value)))) return undefined;
        if (t.value === 'WHERE' && !where) {
            where = t;
        } else if (t.value === 'ORDER' && where && end === statement.length) {
            // ORDER BY does not change how many rows match
            end = t.start!;
        }
    }
    // The parentheses of the text balance, and never close more than they opened
    if (depth !== 0 || lowest < 0) return undefined;
    const condition = where ? statement.slice(where.end, end).trim() : undefined;
    if (where && !condition) return undefined;
    // The condition goes in parentheses on lines of its own: in T-SQL no statement can start inside them, and the newline
    // keeps a trailing `--` comment of the condition from taking the closing one
    return { object: parts.join('.'), countQuery: `SELECT COUNT(*) FROM ${table}${condition ? ` WHERE (\n${condition}\n)` : ''}` };
}

/**
 * The statement as a count of the rows it touches. With a dialect, read as that dialect; without one the
 * estimate must be the same under every reading ({@link SQL_READINGS}). In both cases the statement must be a
 * single statement under every reading, and the count query a single read under every reading too.
 * The condition goes in parentheses on lines of its own (`SELECT COUNT(*) FROM t WHERE (\n<condition>\n)`), so in T-SQL
 * no statement can start inside it and a trailing `--` cannot take the closing parenthesis. No estimate when the
 * condition's parentheses do not balance, when it holds at depth 0 a word that starts a statement, or when it calls a
 * function of {@link outsideAccessError}, {@link queryTextFunctionError} or one `statementKind` calls a write.
 */
export function sqlWriteEstimate(statement: string, dialect: DataExplorerDialect | undefined): DataExplorerWriteEstimate | undefined {
    for (const reading of SQL_READINGS) {
        if (tokenizeSql(statement, reading).some((t) => isPunctToken(t, ';'))) return undefined;
    }
    let estimate: DataExplorerWriteEstimate | undefined;
    if (dialect) {
        estimate = sqlEstimateAs(statement, sqlReadingFor(dialect), dialect);
    } else {
        for (const reading of SQL_READINGS) {
            const here = sqlEstimateAs(statement, reading, dialect);
            if (!here || (estimate && (estimate.object !== here.object || estimate.countQuery !== here.countQuery))) return undefined;
            estimate = here;
        }
    }
    if (!estimate) return undefined;
    // What is built is checked as a text the database will run: one read, however its quotes and comments are read, that
    // calls nothing that reaches outside, runs query text or writes (the condition runs before anyone confirmed), and whose
    // one pair of parentheses around the condition closes at the very end under every reading
    const countQuery = estimate.countQuery;
    if (sqlReadOnlyError(countQuery) !== undefined) return undefined;
    const tokenSets = sqlTokenSets(countQuery);
    if (sqlOutsideAccessIn(tokenSets, countQuery, undefined) !== undefined || sqlQueryTextIn(tokenSets, countQuery) !== undefined) return undefined;
    if (sqlStatementKind(countQuery) !== 'read') return undefined;
    for (const [index, reading] of SQL_READINGS.entries()) {
        if (splitSqlStatementsAs(countQuery, reading).length !== 1 || !conditionWrapped(tokenSets[index])) return undefined;
    }
    return estimate;
}

/** Whether the count query has no condition, or its condition's parentheses (the first `WHERE (`) open and close at the very end: the last token closes them, and they stay open until then. */
export function conditionWrapped(tokens: SqlToken[]): boolean {
    const where = tokens.findIndex((t, i) => isWord(t, 'WHERE') && isPunctToken(tokens[i + 1], '('));
    if (where < 0) return !tokens.some((t) => isWord(t, 'WHERE'));
    let depth = 0;
    for (let i = where + 1; i < tokens.length; i++) {
        if (isPunctToken(tokens[i], '(')) depth++;
        else if (isPunctToken(tokens[i], ')')) depth--;
        if (depth < 0 || (depth === 0 && i !== tokens.length - 1)) return false;
    }
    return depth === 0 && isPunctToken(tokens[tokens.length - 1], ')');
}
