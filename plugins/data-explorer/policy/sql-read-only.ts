import {
    DataExplorerDialect,
} from '@qodalis/cli-server-abstractions';
import {
    LONE_CARRIAGE_RETURN,
    SqlToken,
    SqlTokenList,
    UNICODE_IDENTIFIER,
    asciiLower,
    asciiUpper,
    beginOpensBlock,
    describeUnclassified,
    isPunctToken,
    isQualifierDot,
    isTsqlTokens,
    isWord,
    sqlTokenSets,
    startsRoutine,
    unclassifiedCharacter,
} from './sql-lexer';
import {
    NO_WORDS,
    ROUTINE_HEAD_TOKENS,
    SQL_BARE_PROCEDURE_SET,
    SQL_FUNCTION_WORDS,
    SQL_KIND_BY_WORD,
    SQL_NAME_AFTER_PUNCTUATION,
    SQL_NAME_AFTER_WORDS,
    SQL_NAME_AFTER_WORDS_TSQL,
    SQL_NAME_BEFORE_PUNCTUATION,
    SQL_NAME_BEFORE_PUNCTUATION_TSQL,
    SQL_NAME_BEFORE_WORDS,
    SQL_NAME_BEFORE_WORDS_TSQL,
    SQL_NOT_A_CALL_NEXT,
    SQL_NOT_A_CALL_PUNCTUATION,
    SQL_OUTSIDE_FUNCTION_PREFIXES,
    SQL_OUTSIDE_FUNCTION_SET,
    SQL_QUERY_TEXT_FUNCTION_PREFIXES,
    SQL_QUERY_TEXT_FUNCTION_SET,
    SQL_READ_STARTS,
    SQL_READ_STARTS_MSSQL,
    SQL_AFTER_ALIAS_WORDS_TSQL,
    SQL_COMPLETE_ALONE_WORDS,
    SQL_ROUTINE_WORDS,
    SQL_SERVER_WORDS_MYSQL,
    SQL_TEXT_STATEMENT_WORDS,
    SQL_TSQL_CONTEXTUAL_WORDS,
    SQL_TSQL_FLOW_RESERVED,
    SQL_TSQL_FLOW_WORDS,
    SQL_TSQL_SERVER_STARTS,
    SQL_TSQL_STATEMENT_STARTS,
    SQL_TSQL_WRITE_WORDS,
    SQL_WRITE_WORDS,
} from './sql-lists';

export const startsWithAny = (name: string, prefixes: readonly string[]): boolean => prefixes.some((p) => name.startsWith(p));
export const isQueryTextFunction = (name: string): boolean => SQL_QUERY_TEXT_FUNCTION_SET.has(name) || startsWithAny(name, SQL_QUERY_TEXT_FUNCTION_PREFIXES);
export const isOutsideFunction = (name: string): boolean => SQL_OUTSIDE_FUNCTION_SET.has(name) || startsWithAny(name, SQL_OUTSIDE_FUNCTION_PREFIXES);
export const isBareProcedure = (name: string): boolean => SQL_BARE_PROCEDURE_SET.has(name) || name.startsWith('xp_') || name.startsWith('sp_oa');

/** Whether a source of this dialect is read as T-SQL: SQL Server, and a source whose dialect is not known (it may be SQL Server). */
export const isTransactSql = (dialect: DataExplorerDialect | undefined): boolean => !dialect || dialect === 'mssql';

/**
 * The server words refused for a dialect by the name heuristic ({@link isNameUse}): `USE` and `KILL` for MySQL, none else. SQL Server and an
 * unknown dialect are not here: their reserved words are refused by {@link tsqlReservedHit}, with no name heuristic.
 */
export function serverWordsFor(dialect: DataExplorerDialect | undefined): ReadonlySet<string> {
    return dialect === 'mysql' ? SQL_SERVER_WORDS_MYSQL : NO_WORDS;
}

/** The words a read starts with for a dialect: `SELECT` and `WITH` for SQL Server, the wider set otherwise (also when the dialect is not known). */
export const readStartsFor = (dialect: DataExplorerDialect | undefined): ReadonlySet<string> => (dialect === 'mssql' ? SQL_READ_STARTS_MSSQL : SQL_READ_STARTS);

/** The index of the first token that is no opening parenthesis: `(SELECT 1) UNION (SELECT 2)` starts with its first word. */
export function leadingWordIndex(tokens: SqlToken[]): number {
    let i = 0;
    while (isPunctToken(tokens[i], '(')) i++;
    return i;
}

/** The tokens split at `;`, the empty parts left out. */
export function splitAtSemicolons(tokens: SqlToken[]): SqlToken[][] {
    const parts: SqlToken[][] = [[]];
    for (const t of tokens) {
        if (isPunctToken(t, ';')) parts.push([]);
        else parts[parts.length - 1].push(t);
    }
    return parts.filter((part) => part.length > 0);
}

/**
 * Whether the word at `i` is used as a name (a column, an alias, a qualifier) and so is no statement or clause, whatever
 * its spelling: after `.` or `AS` (`o.lock`, `AS set`), after `[` (a bracketed name read without brackets), as an operand
 * (after `SELECT`, `,`, `BY`, `WHERE`, `AND`, `=`, ... and no number or string before it), followed by `,`, `)`, `=`, an
 * operator, `.`, `AS`, `AND`, ... or by `FROM` (`SELECT id, backup FROM t`; not after `DELETE`: `DELETE FROM t` is a
 * statement), a MySQL index hint (`FROM t USE INDEX (i)`), or `SHOW CREATE` (`SHOW CREATE TABLE t` reads). The first
 * word of a statement never is one. The operator words are the ones of the dialect (`ILIKE` is one for PostgreSQL only: for SQL Server and
 * an unknown dialect it is a name). It judges words that are NOT reserved on SQL Server; the reserved ones have no name use there
 * ({@link tsqlReservedHit}).
 */
export function isNameUse(tokens: SqlToken[], i: number, dialect?: DataExplorerDialect): boolean {
    return nameByPrevious(tokens, i, dialect) || nameByNext(tokens, i, dialect);
}

/** The part of {@link isNameUse} that reads what comes before the word. */
export function nameByPrevious(tokens: SqlToken[], i: number, dialect?: DataExplorerDialect): boolean {
    const t = tokens[i];
    const prev = tokens[i - 1];
    if (i === 0 || isPunctToken(prev, ';')) return false;
    if (isQualifierDot(tokens, i - 1) || isWord(prev, 'AS') || isPunctToken(prev, '[')) return true;
    if (t.value === 'CREATE' && isWord(prev, 'SHOW')) return true;
    if (!t.literalBefore) {
        if (prev.kind === 'punct' && SQL_NAME_AFTER_PUNCTUATION.has(prev.value)) return true;
        if (prev.kind === 'word' && (isTransactSql(dialect) ? SQL_NAME_AFTER_WORDS_TSQL : SQL_NAME_AFTER_WORDS).has(prev.value)) return true;
    }
    return false;
}

/** The part of {@link isNameUse} that reads what comes after the word. */
export function nameByNext(tokens: SqlToken[], i: number, dialect?: DataExplorerDialect): boolean {
    const t = tokens[i];
    if (i === 0 || isPunctToken(tokens[i - 1], ';')) return false;
    const next = tokens[i + 1];
    // A number or a string between the word and the next token (`THROW 50000, 'x', 1`, `ATTACH 'x' AS y`) is an argument: no operand
    if (next && !next.literalBefore) {
        if (next.kind === 'punct' && (isTransactSql(dialect) ? SQL_NAME_BEFORE_PUNCTUATION_TSQL : SQL_NAME_BEFORE_PUNCTUATION).has(next.value)) return true;
        if (next.kind === 'word') {
            if ((isTransactSql(dialect) ? SQL_NAME_BEFORE_WORDS_TSQL : SQL_NAME_BEFORE_WORDS).has(next.value)) return true;
            if (next.value === 'FROM' && t.value !== 'DELETE') return true;
            // USE INDEX (i), USE KEY FOR JOIN (i)
            if (t.value === 'USE' && (next.value === 'INDEX' || next.value === 'KEY') && (isPunctToken(tokens[i + 2], '(') || isWord(tokens[i + 2], 'FOR'))) return true;
        }
    }
    return false;
}

/**
 * Whether the `EXEC`/`EXECUTE` word at `i` is `EXECUTE AS LOGIN = '...'`, `EXECUTE AS USER = '...'`, `EXECUTE AS 'name'`,
 * `EXECUTE AS CALLER|SELF|OWNER` (SQL Server: the later statements run as another login or user). `SELECT execute AS
 * user FROM t` is a column with an alias and is not one.
 */
export function isExecuteAs(tokens: SqlToken[], i: number): boolean {
    const as = tokens[i + 1];
    if (!isWord(as, 'AS')) return false;
    if (as!.stringNext) return true;
    const kind = tokens[i + 2];
    if (kind?.kind !== 'word') return false;
    if (kind.value === 'LOGIN' || kind.value === 'USER') return isPunctToken(tokens[i + 3], '=');
    if (kind.value === 'CALLER' || kind.value === 'SELF' || kind.value === 'OWNER') {
        const after = tokens[i + 3];
        return !(isPunctToken(after, ',') || isPunctToken(after, ')') || isWord(after, 'FROM'));
    }
    return false;
}

/**
 * Whether the `EXEC`/`EXECUTE` word at `i` runs something rather than names a column or alias, for the dialects where it can be a name
 * (PostgreSQL, MySQL, SQLite; on SQL Server and for an unknown dialect `EXEC` is reserved and every one is a call): it starts a statement,
 * stands in an `INSERT ... EXEC` (depth 0 of a statement that starts with `INSERT`), or is followed by what a call is
 * followed by: `(`, `@`, a string, a quoted name, or a name that is no clause word. `first` is the first token of the statement.
 */
export function isExecCall(tokens: SqlToken[], i: number, first: SqlToken | undefined, depth: number): boolean {
    const prev = tokens[i - 1];
    if (i === 0 || isPunctToken(prev, ';')) return true;
    if (depth === 0 && isWord(first, 'INSERT')) return true;
    if (isQualifierDot(tokens, i - 1) || isWord(prev, 'AS')) return false;
    if (tokens[i].stringNext) return true;
    const next = tokens[i + 1];
    if (!next) return false;
    // A call is followed by `(`, `@`, `#` (a temporary procedure), a string or a name; an operator, a comma or a closing parenthesis shows a column
    if (next.kind === 'punct') return !SQL_NOT_A_CALL_PUNCTUATION.has(next.value) || (next.value === '.' && isPunctToken(tokens[i + 2], '.'));
    if (next.kind === 'ident') return true;
    if (next.value === 'N' && next.stringNext) return true;
    return !SQL_NOT_A_CALL_NEXT.has(next.value);
}

/**
 * The refusal for a text that holds a character no database reads the same way outside strings, quoted names and comments (a
 * Unicode space, a zero-width character, a control character, a fullwidth form: SQL Server skips many as white space, MySQL and
 * PostgreSQL read them as part of a name, and which one holds depends on the connection's character set), naming it and where it is; undefined when none.
 */
export function unclassifiedError(tokenSets: readonly SqlTokenList[], prefix: string, dialect?: DataExplorerDialect): string | undefined {
    const found = unclassifiedCharacter(tokenSets, dialect);
    return found ? `${prefix}: the text holds ${describeUnclassified(found)}, which databases read differently; use plain spaces and ASCII punctuation outside strings and quoted names` : undefined;
}

const NON_ASCII = /[^\x00-\x7f]/;

/**
 * The refusal, on a source that restricts what it shows, for a name written with characters that normalise (Unicode NFKC) to another
 * string: a fullwidth `ｅｍａｉｌ`, a ligature, the long s `ſ`, the Kelvin sign. SQL Server (width-insensitive collations) and MySQL
 * (some collations) resolve such a name to the plain one, so a name check by spelling would not see it. Undefined when none.
 */
export function lookAlikeNameError(tokenSets: readonly SqlToken[][], prefix: string): string | undefined {
    for (const tokens of tokenSets) {
        for (const t of tokens) {
            if (t.kind === 'punct' || !NON_ASCII.test(t.raw)) continue;
            if (t.raw.normalize('NFKC') !== t.raw) return `${prefix}: the name ${t.raw.slice(0, 40)} is written with characters that look like others (${t.raw.normalize('NFKC').slice(0, 40)}); write it the plain way`;
        }
    }
    return undefined;
}

/**
 * Whether the `FETCH` at `i` pages a read, by the grammar `[OFFSET n ROW[S]] FETCH {NEXT|FIRST} n ROW[S] ONLY|WITH TIES`: `NEXT` or `FIRST`
 * follows (and not `FROM`: `FETCH NEXT FROM cursor` is a cursor statement), and a `ROW`/`ROWS` followed by `ONLY` or `WITH` ends the count at
 * the same parenthesis depth, within a few tokens. The `OFFSET` is required by SQL Server (the text is a syntax error there without it, so
 * nothing runs) and optional in standard SQL, PostgreSQL, Oracle and DB2: `FETCH FIRST 10 ROWS ONLY` stays a read for a source of unknown dialect.
 */
function fetchPagesRead(tokens: SqlToken[], i: number): boolean {
    if (!(isWord(tokens[i + 1], 'NEXT') || isWord(tokens[i + 1], 'FIRST')) || isWord(tokens[i + 2], 'FROM')) return false;
    let depth = 0;
    for (let k = i + 2; k < tokens.length && k <= i + 64; k++) {
        const t = tokens[k];
        if (isPunctToken(t, '(')) depth++;
        else if (isPunctToken(t, ')')) depth--;
        else if (depth === 0 && (isWord(t, 'FROM') || isWord(t, 'INTO'))) return false;
        else if (depth === 0 && (isWord(t, 'ROW') || isWord(t, 'ROWS'))) return isWord(tokens[k + 1], 'ONLY') || isWord(tokens[k + 1], 'WITH');
    }
    return false;
}

/**
 * Whether the `MERGE` at `i` is a join hint, the one place a reserved write word stands in a read: `INNER|LEFT|RIGHT|FULL [OUTER] MERGE JOIN`, or
 * `MERGE JOIN` and `MERGE UNION` right inside the parentheses of an `OPTION (...)` list.
 */
function mergeIsHint(tokens: SqlToken[], i: number, depth: number, openers: (string | undefined)[]): boolean {
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (isWord(next, 'JOIN')) {
        if (prev?.kind === 'word' && ['INNER', 'LEFT', 'RIGHT', 'FULL'].includes(prev.value)) return true;
        if (isWord(prev, 'OUTER') && tokens[i - 2]?.kind === 'word' && ['LEFT', 'RIGHT', 'FULL'].includes(tokens[i - 2].value)) return true;
    }
    return depth > 0 && openers[openers.length - 1] === 'OPTION' && (isWord(next, 'JOIN') || isWord(next, 'UNION')) && (isPunctToken(prev, '(') || isPunctToken(prev, ','));
}

/**
 * The first token of one statement (the tokens between `;`) that is a T-SQL RESERVED word of `anyDepth` (at any parenthesis depth) or of
 * `topLevel` (at the top level), counted from the token at `from`. SQL Server never takes a reserved word as an unquoted name, and one
 * starts the next statement right after a complete select item or table reference with no `;` (`SELECT 1 ilike DROP TABLE t`,
 * `SELECT 1 x COMMIT`, `SELECT 1 KILL 53`, `SELECT 1 DELETE ..t`, `SELECT 1 eSELECT 2`; all verified on SQL Server), so there is NO name
 * rule here: no operand, alias, `AS` or `.` exception. The grammar exceptions are exactly: `OFFSET ... ROWS FETCH {NEXT|FIRST} ... ROWS ONLY`,
 * `CASE ... END` (and its `ELSE`), and `MERGE` as a join hint ({@link mergeIsHint}). A word in brackets or quotes is a quoted name,
 * never a word token. `flow`: the statement is led by control flow (`IF`, `WHILE`, `BEGIN`, `DECLARE`, ...), where `BEGIN` that opens a block,
 * `END` and the other flow words are structure; a `BEGIN` that opens no block (`BEGIN TRAN`, `BEGIN DIALOG`), `END CONVERSATION` and a
 * `FETCH` that pages no read are statements even there. One pass, no scan behind a token (the `FETCH` look-ahead is bounded).
 */
export function tsqlReservedHit(
    part: SqlToken[],
    anyDepth: ReadonlySet<string>,
    topLevel: ReadonlySet<string>,
    from: number,
    flow: boolean,
): SqlToken | undefined {
    let depth = 0;
    const openers: (string | undefined)[] = [];
    const cases: number[] = [];
    for (let i = 0; i < part.length; i++) {
        const t = part[i];
        if (t.kind === 'punct') {
            if (t.value === '(') {
                openers.push(part[i - 1]?.kind === 'word' ? part[i - 1].value : undefined);
                depth++;
            } else if (t.value === ')') {
                openers.pop();
                depth--;
            }
            continue;
        }
        if (t.kind !== 'word') continue;
        const v = t.value;
        if (v === 'CASE') {
            cases.push(depth);
            continue;
        }
        if (i < from) continue;
        const top = depth <= 0;
        if (v === 'END') {
            if (cases.length && cases[cases.length - 1] === depth) {
                cases.pop();
                continue;
            }
            if (top && isWord(part[i + 1], 'CONVERSATION')) return t;
            if (top && !flow && topLevel.has('END')) return t;
            continue;
        }
        if (v === 'ELSE') {
            if (cases.length && cases[cases.length - 1] === depth) continue;
            if (top && !flow && topLevel.has('ELSE')) return t;
            continue;
        }
        if (v === 'BEGIN' && flow) {
            if (top && !beginOpensBlock(part, i)) return t;
            continue;
        }
        if (v === 'FETCH') {
            if (top && topLevel.has('FETCH') && !fetchPagesRead(part, i)) return t;
            continue;
        }
        if (v === 'MERGE' && mergeIsHint(part, i, depth, openers)) continue;
        // `SHOW CREATE TABLE t` (MySQL; for SQL Server a procedure call with a syntax error: nothing runs): only right behind a leading SHOW
        if (v === 'CREATE' && i === from && isWord(part[i - 1], 'SHOW')) continue;
        if (anyDepth.has(v) || (top && topLevel.has(v))) return t;
    }
    return undefined;
}

/** The reserved words a read may not hold at the top level after its first token (statement starts and control flow). */
const TSQL_READ_TOP_LEVEL: ReadonlySet<string> = new Set([...SQL_TSQL_STATEMENT_STARTS, ...SQL_TSQL_FLOW_RESERVED]);
/** The ones inside a statement led by control flow: `DECLARE` is structure there, `BEGIN`/`FETCH` have their own reading. */
const TSQL_FLOW_TOP_LEVEL: ReadonlySet<string> = new Set([...[...SQL_TSQL_STATEMENT_STARTS].filter((w) => w !== 'DECLARE'), 'BEGIN', 'FETCH']);
const NO_WORDS_SET: ReadonlySet<string> = new Set();
/** Read starts of other databases that SQL Server runs as a procedure call (`SHOW @p = 1`). */
const SQL_NOT_READS_TSQL: ReadonlySet<string> = new Set(['SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN']);

/**
 * Why a read-only SQL text is refused for reaching outside the database or the transaction, over the token sets of
 * every reading: the functions of {@link SQL_OUTSIDE_FUNCTIONS_POSTGRES} and its sibling lists, `INTO OUTFILE`, the
 * SQL Server procedures `xp_*` and `sp_OA*`, and the statements that are not transactional (`SHUTDOWN`, `KILL`, `DBCC`,
 * `RECONFIGURE`, `BACKUP`, `RESTORE`, `USE`, `WAITFOR`, `CHECKPOINT`, `EXEC`). A name counts as a function only
 * when a `(` follows it, a statement word only as a word (never a quoted name). A text with a character no database reads the same way
 * ({@link unclassifiedError}) is refused first.
 */
export function sqlOutsideAccessIn(tokenSets: SqlTokenList[], query: string, dialect: DataExplorerDialect | undefined): string | undefined {
    const prefix = 'Read-only source';
    if (LONE_CARRIAGE_RETURN.test(query)) return `${prefix}: end lines with \\n or \\r\\n`;
    // A name written with Unicode escapes would hide a refused function from the check by name
    if (UNICODE_IDENTIFIER.test(query)) return `${prefix}: write names without Unicode escapes (U&"...")`;
    const unclassified = unclassifiedError(tokenSets, prefix, dialect);
    if (unclassified) return unclassified;
    const serverWords = serverWordsFor(dialect);
    for (const tokens of tokenSets) {
        // SQL Server: the statements that are not transactional, and EXEC, anywhere at the top level (reserved words, no name use), in the tokens of its own reading
        const tsql = isTransactSql(dialect) && isTsqlTokens(tokens);
        if (tsql) {
            for (const part of splitAtSemicolons(tokens)) {
                const hit = tsqlReservedHit(part, NO_WORDS_SET, SQL_TSQL_SERVER_STARTS, 0, true);
                if (hit) return `${prefix}: ${hit.value} is not allowed`;
            }
        }
        let first: SqlToken | undefined;
        let depth = 0;
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (t.kind === 'punct') {
                if (t.value === ';') {
                    first = undefined;
                    depth = 0;
                } else if (t.value === '(') {
                    depth++;
                } else if (t.value === ')') {
                    depth--;
                }
                continue;
            }
            first ??= t;
            const name = asciiLower(t.raw);
            if (isBareProcedure(name)) return `${prefix}: ${name} is not allowed`;
            const next = tokens[i + 1];
            if (isPunctToken(next, '(') && isOutsideFunction(name)) return `${prefix}: function ${name} is not allowed`;
            if (t.kind !== 'word') continue;
            if (serverWords.has(t.value) && !isNameUse(tokens, i, dialect)) return `${prefix}: ${t.value} is not allowed`;
            // The sequence advance of SQL Server is not undone by a rollback
            if (t.value === 'NEXT' && isWord(next, 'VALUE') && isWord(tokens[i + 2], 'FOR')) return `${prefix}: NEXT VALUE FOR is not allowed`;
            if ((t.value === 'EXEC' || t.value === 'EXECUTE') && !tsql && isExecCall(tokens, i, first, depth)) return `${prefix}: ${t.value} is not allowed`;
            if (t.value === 'INTO' && (isWord(next, 'OUTFILE') || isWord(next, 'DUMPFILE'))) return `${prefix}: INTO ${next!.value} is not allowed`;
        }
    }
    return undefined;
}

/**
 * Why a SQL text is refused on a source with `allowedObjects`, `maskColumns` or `dropColumns`: it runs query text,
 * names objects as strings, or creates a routine whose body the object checks cannot read, holds a character no database
 * reads the same way ({@link unclassifiedError}), or writes a name with look-alike characters ({@link lookAlikeNameError}).
 * Over the token sets of every reading: the functions of {@link SQL_QUERY_TEXT_FUNCTIONS_POSTGRES} and its sibling lists, `EXEC`/`EXECUTE`
 * in every form (on SQL Server and for an unknown dialect every one: it is reserved), and (as statements) `DO`, `CALL`, `PREPARE`,
 * `DEALLOCATE`, `CREATE`/`ALTER` of a function, procedure, trigger, event or rule. A function name counts only
 * when a `(` follows it and a statement word only at the start of a statement, so a column called `prepare` or `do` is no hit.
 */
export function sqlQueryTextIn(tokenSets: SqlTokenList[], query: string, dialect?: DataExplorerDialect): string | undefined {
    const prefix = 'This source restricts objects or columns';
    if (LONE_CARRIAGE_RETURN.test(query)) return `${prefix}: end lines with \\n or \\r\\n`;
    if (UNICODE_IDENTIFIER.test(query)) return `${prefix}: write names without Unicode escapes (U&"...")`;
    const unclassified = unclassifiedError(tokenSets, prefix, dialect);
    if (unclassified) return unclassified;
    const lookAlike = lookAlikeNameError(tokenSets, prefix);
    if (lookAlike) return lookAlike;
    for (const tokens of tokenSets) {
        const tsql = isTransactSql(dialect) && isTsqlTokens(tokens);
        let first: SqlToken | undefined;
        let depth = 0;
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (t.kind === 'punct') {
                if (t.value === ';') {
                    first = undefined;
                    depth = 0;
                } else if (t.value === '(') {
                    depth++;
                } else if (t.value === ')') {
                    depth--;
                }
                continue;
            }
            const atStart = first === undefined;
            first ??= t;
            const name = asciiLower(t.raw);
            if (isBareProcedure(name)) return `${prefix}: ${name} is not allowed`;
            if (isPunctToken(tokens[i + 1], '(') && isQueryTextFunction(name)) return `${prefix}: function ${name} is not allowed`;
            // A definition (a default, a check, a generated column, an index expression) runs its functions on every write
            // or read of the table: the functions that reach outside are refused there too (`DEFAULT nextval('s')` is how a
            // sequence is used, and stays)
            if (isPunctToken(tokens[i + 1], '(') && isOutsideFunction(name) && name !== 'nextval' && name !== 'setval' && (isWord(first, 'CREATE') || isWord(first, 'ALTER'))) {
                return `${prefix}: function ${name} is not allowed in a definition`;
            }
            if (t.kind !== 'word') continue;
            if (atStart && SQL_TEXT_STATEMENT_WORDS.has(t.value)) return `${prefix}: ${t.value} is not allowed`;
            if ((t.value === 'EXEC' || t.value === 'EXECUTE') && (tsql || isExecCall(tokens, i, first, depth))) {
                const callee = tokens[i + 1]?.kind === 'punct' ? undefined : asciiLower(tokens[i + 1]?.raw ?? '');
                return callee !== undefined && isBareProcedure(callee)
                    ? `${prefix}: ${callee} is not allowed`
                    : `${prefix}: ${t.value} of query text is not allowed`;
            }
            if (
                (t.value === 'CREATE' || t.value === 'ALTER') &&
                (atStart ? startsRoutine(tokens.slice(i, i + ROUTINE_HEAD_TOKENS)) : routineFollows(tokens, i))
            ) {
                return `${prefix}: ${t.value} of a routine is not allowed`;
            }
        }
    }
    return undefined;
}

/** Whether `CREATE`/`ALTER` at `i`, not at the start of a statement, is followed (after `OR REPLACE`/`OR ALTER`) by a routine word. */
export function routineFollows(tokens: SqlToken[], i: number): boolean {
    let k = i + 1;
    if (isWord(tokens[k], 'OR') && (isWord(tokens[k + 1], 'REPLACE') || isWord(tokens[k + 1], 'ALTER'))) k += 2;
    const u = tokens[k];
    return u?.kind === 'word' && SQL_ROUTINE_WORDS.has(u.value);
}

export function sqlReadOnlyError(query: string, dialect?: DataExplorerDialect): string | undefined {
    if (LONE_CARRIAGE_RETURN.test(query)) return 'Read-only source: end lines with \\n or \\r\\n';
    // A name written with Unicode escapes would hide a refused function from the check by name
    if (UNICODE_IDENTIFIER.test(query)) return 'Read-only source: write names without Unicode escapes (U&"...")';
    const tokenSets = sqlTokenSets(query);
    const unclassified = unclassifiedError(tokenSets, 'Read-only source', dialect);
    if (unclassified) return unclassified;
    for (const tokens of tokenSets) {
        const error = sqlReadOnlyStructureError(tokens, dialect);
        if (error) return error;
        // SQL Server runs a statement after a read with no `;` (`SELECT 1 DISABLE TRIGGER t ON x`): one that is no read is refused
        const hidden = isTransactSql(dialect) ? hiddenStatementStart(tokens, dialect) : undefined;
        if (hidden) return `Read-only source: ${asciiUpper(hidden.raw)} is not allowed`;
    }
    return sqlOutsideAccessIn(tokenSets, query, dialect);
}

/**
 * The statement structure a read-only source needs: one statement, starting with a read (`SELECT` or `WITH` for SQL Server; leading
 * parentheses are skipped: `(SELECT 1) UNION (SELECT 2)`), holding no write word. For SQL Server and an unknown dialect the reserved write
 * words (`INSERT`, `DROP`, `SET`, `INTO`, `COMMIT`, ...) have no name use ({@link tsqlReservedHit}); the other write words (`LOCK`, `REPLACE`, ...)
 * and every word of the other dialects keep the name rules of {@link isNameUse}.
 */
export function sqlReadOnlyStructureError(tokens: SqlToken[], dialect?: DataExplorerDialect): string | undefined {
    const nonEmpty = splitAtSemicolons(tokens);
    if (nonEmpty.length !== 1) return 'Read-only source: run one statement at a time';
    const statement = nonEmpty[0];
    const lead = leadingWordIndex(statement);
    const first = statement[lead];
    if (first?.kind !== 'word' || !readStartsFor(dialect).has(first.value)) {
        return dialect === 'mssql'
            ? 'Read-only source: only SELECT or WITH queries are allowed'
            : 'Read-only source: only SELECT, WITH, EXPLAIN, SHOW, DESCRIBE, VALUES or TABLE queries are allowed';
    }
    // The T-SQL rules judge the tokens of the SQL Server reading only: the server reads its own text that way (a `[use]` is a quoted name there)
    const tsql = isTransactSql(dialect) && isTsqlTokens(tokens);
    // Not known to be SQL Server: T-SQL runs `SHOW @p = 1` as `EXEC SHOW @p = 1`, a call of a procedure named SHOW. No other database has a statement
    // of that shape (a variable right behind the word), so it is refused; the plain `SHOW TABLES` of MySQL stays a read
    if (!dialect && tsql && SQL_NOT_READS_TSQL.has(first.value) && isPunctToken(statement[lead + 1], '@')) return 'Read-only source: a call of a procedure is not allowed';
    if (tsql) {
        const hit = tsqlReservedHit(statement, SQL_TSQL_WRITE_WORDS, TSQL_READ_TOP_LEVEL, lead + 1, false);
        if (hit) return `Read-only source: ${hit.value} is not allowed`;
    }
    // A source that is SQL Server reads its text the SQL Server way only: the words of the other readings (where `[use]` is a `[`, a word and a `]`) are no statement
    // there, and the write words that are no T-SQL word (`LOCK`, `PRAGMA`, `ATTACH`, `VACUUM`, `UPSERT`, `REPLACE` ...) are plain names, none of them starts a statement there
    if (dialect === 'mssql') return undefined;
    for (let i = 0; i < statement.length; i++) {
        const t = statement[i];
        if (t.kind !== 'word' || !SQL_WRITE_WORDS.has(t.value)) continue;
        // Judged above, with no name use
        if (tsql && SQL_TSQL_WRITE_WORDS.has(t.value)) continue;
        if (SQL_FUNCTION_WORDS.has(t.value) && statement[i + 1]?.value === '(') continue;
        // A column, an alias or a qualified name called `lock`, `set`, `grant`, ...; `SHOW CREATE TABLE t` reads
        if (isNameUse(statement, i, dialect)) continue;
        return `Read-only source: ${t.value} is not allowed`;
    }
    return undefined;
}

/** What right after a word shows it is an operand, in T-SQL: an operator, a comma, a closing bracket, a dot (not `::` and `?`, which are PostgreSQL's). */
const OPERAND_FOLLOWERS: ReadonlySet<string> = new Set([',', ')', ']', '}', '=', '<', '>', '|', '&', '^', '~', '!', '.', '%', '/']);

/**
 * Whether a T-SQL statement word that is NOT reserved ({@link SQL_TSQL_CONTEXTUAL_WORDS}: `DISABLE`, `ENABLE`, `RECEIVE`, `SEND`, `GET`, `MOVE`,
 * `THROW`, ...), standing at the top level after a read, is used as a NAME: only (a) right after a qualifying `.` ({@link isQualifierDot}), (b)
 * right after `AS` or `[`, (c) as an operand (after `SELECT`, `,`, `BY`, `WHERE`, an operator, ... with no literal between), or (d) as the alias of
 * a select item or table reference: it follows a complete operand (a name, a quoted name, `)` or a literal) and what follows can only continue
 * the select (the end of the text, `;`, `,`, `)` or a word of {@link SQL_AFTER_ALIAS_WORDS_TSQL}) with no literal after it. Anything else
 * (`SELECT 1 x DISABLE TRIGGER ALL ON t`, `SELECT 1 send ON CONVERSATION @h`) is the statement; when undecidable it is one. The operator words are
 * the T-SQL ones: `ILIKE` is a name there and shows nothing.
 */
export function statementWordIsName(tokens: SqlToken[], i: number): boolean {
    const t = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (i === 0 || isPunctToken(prev, ';')) return false;
    if (isQualifierDot(tokens, i - 1) || isWord(prev, 'AS') || isPunctToken(prev, '[')) return true;
    if (!t.literalBefore) {
        if (prev.kind === 'punct' && SQL_NAME_AFTER_PUNCTUATION.has(prev.value)) return true;
        if (prev.kind === 'word' && SQL_NAME_AFTER_WORDS_TSQL.has(prev.value)) return true;
    }
    const completes = t.literalBefore || prev.kind === 'ident' || (prev.kind === 'punct' && prev.value === ')') || (prev.kind === 'word' && !SQL_NAME_AFTER_WORDS_TSQL.has(prev.value));
    // A word an operator, a comma or a closing parenthesis follows is an operand (`WHERE use = 1`, `f(use)`, `use.x`); `-`, `+` and `*` are
    // not here: `KILL -2` is a statement. A literal after the word (`KILL 53`) is no operand.
    if (!t.literalNext && next?.kind === 'punct' && OPERAND_FOLLOWERS.has(next.value)) return true;
    // A statement that is complete with no argument is read as that statement at the end of a read; `SEND ON CONVERSATION` is SEND's own syntax
    if (SQL_COMPLETE_ALONE_WORDS.has(t.value) || (t.value === 'SEND' && isWord(next, 'ON'))) return false;
    if (!completes || t.literalNext) return false;
    return next === undefined || isPunctToken(next, ';') || isPunctToken(next, ',') || isPunctToken(next, ')') || (next.kind === 'word' && SQL_AFTER_ALIAS_WORDS_TSQL.has(next.value));
}

/**
 * The T-SQL statement hidden in a text: a token that starts a statement the text does not account for as part of a read.
 * SQL Server runs a statement after another with no `;` between them, so `SELECT * FROM t KILL 53` is two statements. For each
 * statement (the tokens between `;`): a first word that is no read start (`SELECT`/`WITH` for SQL Server, the wider set for an unknown
 * dialect), no control flow and no write is not provably a read and is the hit (`DISABLE`, `RECEIVE`, `LISTEN`, a name, ...); after a read
 * every reserved statement word and control-flow word at the top level is a hit with no name rule ({@link tsqlReservedHit}); after control flow
 * (`IF`, `WHILE`, `BEGIN`, `DECLARE`, `SET`, ...) the reserved statement words are, with `BEGIN` that opens a block, `END` and `FETCH` that pages
 * a read as structure; and the unreserved statement words ({@link SQL_TSQL_CONTEXTUAL_WORDS}) are, unless used as a name
 * ({@link statementWordIsName}). A statement led by a write word is a write already. Returns the token, so the caller can say which.
 */
export function hiddenStatementStart(tokens: SqlToken[], dialect?: DataExplorerDialect): SqlToken | undefined {
    // Only SQL Server runs a statement after another with no `;`, and it reads its text as the SQL Server reading does
    if (!isTsqlTokens(tokens)) return undefined;
    const readStarts = readStartsFor(dialect);
    for (const part of splitAtSemicolons(tokens)) {
        const lead = leadingWordIndex(part);
        const t = part[lead];
        if (!t) continue;
        if (t.kind !== 'word') return t;
        let flow = false;
        if (isWord(t, 'END') && isWord(part[lead + 1], 'CONVERSATION')) return t;
        if (readStarts.has(t.value)) flow = false;
        else if (t.value === 'BEGIN' ? beginOpensBlock(part, lead) : SQL_TSQL_FLOW_WORDS.has(t.value)) flow = true;
        else if (SQL_WRITE_WORDS.has(t.value) || t.value in SQL_KIND_BY_WORD) continue;
        else return t;
        const reserved = tsqlReservedHit(part, NO_WORDS_SET, flow ? TSQL_FLOW_TOP_LEVEL : TSQL_READ_TOP_LEVEL, lead + 1, flow);
        if (reserved) return reserved;
        let depth = 0;
        for (let i = lead + 1; i < part.length; i++) {
            const u = part[i];
            if (isPunctToken(u, '(')) depth++;
            else if (isPunctToken(u, ')')) depth--;
            else if (u.kind === 'word' && depth <= 0 && SQL_TSQL_CONTEXTUAL_WORDS.has(u.value) && !statementWordIsName(part, i)) return u;
        }
    }
    return undefined;
}
