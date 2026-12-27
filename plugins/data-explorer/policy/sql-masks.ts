import {
    DataExplorerLanguage,
    DataExplorerProviderOptions,
} from '@qodalis/cli-server-abstractions';
import {
    UNICODE_IDENTIFIER_MESSAGE,
    maskedRefusal,
    wholeRowMessage,
} from './limits';
import {
    columnPatterns,
    foldName,
} from './patterns';
import {
    SqlToken,
    UNICODE_IDENTIFIER,
    asciiLower,
    isTsqlTokens,
    isNameToken,
    isQualifierDot,
    isWord,
    sqlTokenSets,
} from './sql-lexer';
import {
    SELECT_ITEM_BEFORE,
    SET_OPERATIONS,
    SQL_SELECT_MODIFIERS,
    SQL_STAR_AFTER_WORDS,
    SQL_KEYWORDS,
    SQL_KEYWORDS_TSQL,
    SQL_STATISTICS_CATALOGS,
    SQL_ROW_FUNCTIONS_POSTGRES,
} from './sql-lists';
import {
    walkSqlObjects,
} from './sql-objects';
import { restrictedMaskCheck } from './sql-restricted';

/**
 * The masked or dropped columns a SQL query names, each with whether every mention, under every
 * reading, is a plain item of the outer select list (`SELECT email`, `SELECT u.email,`): outside
 * parentheses, before the first `FROM`, followed by `,`, `FROM` or the end, in a query without
 * `UNION`/`EXCEPT`/`INTERSECT`/`MINUS`. `refused` refuses the query outright: a whole row used as
 * a value (Postgres `SELECT u FROM users u`, `row_to_json(u)`) or a Unicode-escaped name.
 */
export function maskedScan(
    options: DataExplorerProviderOptions,
    query: string,
    tokenSets?: SqlToken[][],
    knownColumns?: ReadonlySet<string>,
    parameterNames?: ReadonlySet<string>,
): { references: { name: string; plain: boolean }[]; refused?: string } {
    const patterns = columnPatterns(options).all;
    if (!patterns.size || options.language !== DataExplorerLanguage.Sql) return { references: [] };
    if (UNICODE_IDENTIFIER.test(query)) return { references: [], refused: UNICODE_IDENTIFIER_MESSAGE };
    // A text the grammar models is read by the grammar (sql-restricted.ts); the walk below reads the statements it does not model
    const modelled = restrictedMaskCheck(options, query, knownColumns, parameterNames);
    // A text the grammar could not follow names no columns it can list: the walk below reads the names it can (the result check needs them)
    if (modelled && !modelled.grammar) return { references: modelled.references, refused: modelled.error };
    // folded name → as first written, every mention plain
    const found = new Map<string, { name: string; plain: boolean }>();
    // PostgreSQL reads `row.name` as a function call of the row: a source of that dialect, or of none known
    const postgresRows = options.dialect === undefined || options.dialect === 'postgres';
    for (const tokens of tokenSets ?? sqlTokenSets(query)) {
        const { rowNames, defined, inTables } = walkSqlObjects(tokens);
        // `x IN users` (SQLite) reads a whole table as a value: the rows of a masked table in a membership test
        if (inTables.length) return { references: [], refused: wholeRowMessage(`IN ${tokens[inTables[0] + 1].raw}`) };
        const keywords = isTsqlTokens(tokens) ? SQL_KEYWORDS_TSQL : SQL_KEYWORDS;
        const setOperation = tokens.some((t) => t.kind === 'word' && SET_OPERATIONS.has(t.value));
        let depth = 0;
        let inSelectList = false;
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (t.kind === 'punct' && t.value === '(') {
                depth++;
                continue;
            }
            if (t.kind === 'punct' && t.value === ')') {
                depth--;
                continue;
            }
            if (t.kind === 'punct' && t.value === ';') {
                inSelectList = false;
                continue;
            }
            if (depth === 0 && t.kind === 'word' && (t.value === 'SELECT' || t.value === 'FROM')) {
                inSelectList = t.value === 'SELECT';
            }
            if (defined.has(i) || t.kind === 'punct' || (t.kind === 'word' && keywords.has(t.value))) continue;
            const next = tokens[i + 1];
            // A qualifier (`u.`) or a function (`upper(`)
            if ((next?.kind === 'punct' && next.value === '(') || isQualifierDot(tokens, i + 1)) continue;
            const prev = tokens[i - 1];
            const qualified = isQualifierDot(tokens, i - 1);
            if (!qualified && rowNames.has(asciiLower(t.raw))) {
                return { references: [], refused: wholeRowMessage(t.raw) };
            }
            // PostgreSQL functional notation: `u.quote_literal` is `quote_literal(u)`, the whole row as text, when `quote_literal` is no column of `u`
            if (qualified && postgresRows && i >= 2 && isNameToken(tokens[i - 2]) && rowNames.has(asciiLower(tokens[i - 2].raw)) && !patterns.matchesColumnName(t.raw)) {
                if (knownColumns ? !knownColumns.has(foldName(t.raw)) : SQL_ROW_FUNCTIONS_POSTGRES.has(asciiLower(t.raw))) {
                    return { references: [], refused: wholeRowMessage(`${tokens[i - 2].raw}.${t.raw}`) };
                }
            }
            if (!patterns.matchesColumnName(t.raw)) continue;
            const k = qualified && i >= 2 && tokens[i - 2].kind !== 'punct' ? i - 2 : i;
            const before = k >= 1 ? tokens[k - 1].value : undefined;
            const plain =
                depth === 0 &&
                inSelectList &&
                !setOperation &&
                before !== undefined &&
                SELECT_ITEM_BEFORE.has(before) &&
                // Nothing between the name and what ends the item: no string or number alias (`email 'x'`: SQL Server, MySQL and SQLite read it as `email AS x`), none before it (`'x' email` names a literal `email`; after `TOP 5` a number is no alias)
                !t.literalNext &&
                (!t.literalBefore || before === 'TOP') &&
                (next === undefined || [',', 'FROM', ';'].includes(next.value));
            const key = foldName(t.raw);
            const seen = found.get(key);
            found.set(key, { name: seen?.name ?? t.raw, plain: (seen?.plain ?? true) && plain });
        }
    }
    return { references: [...found.values()] };
}

export function sqlStatisticsError(tokenSets: SqlToken[][]): string | undefined {
    for (const tokens of tokenSets) {
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (t.kind === 'punct') continue;
            const name = asciiLower(t.raw);
            if (SQL_STATISTICS_CATALOGS.has(name)) return `This source masks columns: ${name} is not available`;
            if (t.kind === 'word' && t.value === 'DBCC' && isWord(tokens[i + 1], 'SHOW_STATISTICS')) {
                return 'This source masks columns: DBCC SHOW_STATISTICS is not available';
            }
        }
    }
    return undefined;
}

// ── Structure that renames or copies masked columns ─────────────────

/**
 * Why a SQL text is refused on a source with masks or drops for a shape that moves a masked column's values under
 * another name or into another table without naming it (the mask works by result column name, so a text that changes
 * the names defeats it):
 * - a column alias list (`WITH x(a, b) AS (...)`, `t AS x(a, b)`, `(SELECT ...) AS x(a, b)`, `VALUES ... AS x(a, b)`);
 * - `*` (bare or `t.*`) in any branch of `UNION`/`INTERSECT`/`EXCEPT`/`MINUS`, in a subquery, a CTE body or a derived
 *   table, and as a whole row inside a cast, `ROW(...)` or a JSON or string function: `*` is allowed only in the select
 *   list of the outermost query that is no set operation (where the result mask by column name applies), inside
 *   `EXISTS (...)` and directly inside `COUNT(...)`; a bare table or alias used as a value is refused by {@link maskedScan};
 * - SQL Server `FOR XML` and `FOR JSON` (text the result mask does not read);
 * - `SELECT ... INTO` and `CREATE TABLE|VIEW ... AS SELECT` (they copy the values under new names).
 */
export function sqlMaskStructureError(tokenSets: SqlToken[][]): string | undefined {
    for (const tokens of tokenSets) {
        const error = maskStructureIn(tokens);
        if (error) return error;
    }
    return undefined;
}

const STAR_ITEM_PARENTHESES = new Set(['TOP']);

function maskStructureIn(tokens: SqlToken[]): string | undefined {
    if (walkSqlObjects(tokens).aliasLists) {
        return maskedRefusal('a column alias list (`AS t(a, b)`, `WITH x(a, b) AS`; rename columns in the select list with AS instead)');
    }
    // For each open parenthesis: the word before it and the word before that
    const stack: { opener?: string; before?: string }[] = [];
    let lastClose: { opener?: string; before?: string } | undefined;
    let first: string | undefined;
    let setOperation = false;
    let starAtTop = false;
    let insertSeen = false;
    let definition = false;
    const wordBefore = (i: number): string | undefined => (tokens[i]?.kind === 'word' ? tokens[i].value : undefined);
    const endStatement = (): string | undefined => {
        const error =
            setOperation && starAtTop
                ? maskedRefusal('`*` in a set operation (UNION, INTERSECT, EXCEPT, MINUS; name the columns in every branch instead)')
                : undefined;
        first = undefined;
        setOperation = false;
        starAtTop = false;
        insertSeen = false;
        definition = false;
        stack.length = 0;
        return error;
    };
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.kind === 'punct') {
            if (t.value === '(') {
                stack.push({ opener: wordBefore(i - 1), before: wordBefore(i - 2) });
            } else if (t.value === ')') {
                lastClose = stack.pop();
            } else if (t.value === ';') {
                const error = endStatement();
                if (error) return error;
            } else if (t.value === '*' && isStarItem(tokens, i, lastClose)) {
                const error = starAt(stack);
                if (error) return error;
                if (!stack.length) starAtTop = true;
            }
            continue;
        }
        if (t.kind !== 'word') continue;
        if (first === undefined) first = t.value;
        const depth = stack.length;
        if (depth === 0) {
            if (SET_OPERATIONS.has(t.value)) setOperation = true;
            else if (t.value === 'INSERT' || t.value === 'MERGE' || t.value === 'REPLACE' || t.value === 'UPSERT') insertSeen = true;
        }
        if (t.value === 'FOR' && (isWord(tokens[i + 1], 'XML') || isWord(tokens[i + 1], 'JSON'))) {
            return maskedRefusal(`FOR ${tokens[i + 1].value} (select the columns and read the rows as they are)`);
        }
        if (t.value === 'INTO' && depth === 0 && !insertSeen && (first === 'SELECT' || first === 'WITH' || first === 'TABLE')) {
            return maskedRefusal('SELECT ... INTO (it copies the values under new names; read them with a plain SELECT)');
        }
        if ((first === 'CREATE' || first === 'ALTER') && (t.value === 'TABLE' || t.value === 'VIEW')) definition = true;
        if (definition && (t.value === 'SELECT' || t.value === 'VALUES')) {
            return maskedRefusal('CREATE TABLE or VIEW ... AS SELECT (it copies the values under new names)');
        }
        // `TABLE t` is `SELECT * FROM t`
        if (t.value === 'TABLE' && isNameStart(tokens[i + 1]) && (i === 0 || isPunctAt(tokens[i - 1], '(') || isPunctAt(tokens[i - 1], ';') || SQL_STAR_AFTER_WORDS.has(wordBefore(i - 1) ?? ''))) {
            const error = starAt(stack);
            if (error) return error;
            if (!stack.length) starAtTop = true;
        }
    }
    return endStatement();
}

const isPunctAt = (t: SqlToken | undefined, value: string): boolean => t?.kind === 'punct' && t.value === value;
const isNameStart = (t: SqlToken | undefined): boolean => t?.kind === 'ident' || (t?.kind === 'word' && !(t.tsql ? SQL_KEYWORDS_TSQL : SQL_KEYWORDS).has(t.value));

/** The refusal for a `*` at this nesting, or undefined when it is allowed there (the outermost select list, `EXISTS (...)`, `COUNT(...)`). */
function starAt(stack: { opener?: string; before?: string }[]): string | undefined {
    if (!stack.length) return undefined;
    const opener = stack[stack.length - 1].opener;
    if (opener === 'EXISTS' || opener === 'COUNT') return undefined;
    return maskedRefusal('`*` in a subquery, a derived table, a CTE or as a whole row (name the columns; `*` is only read in the select list of the outermost query)');
}

/** Whether the `*` at `i` is a select list item (`SELECT *`, `t.*`, `a, *`, `TOP 5 *`), not a multiplication or `COUNT(*)`. */
function isStarItem(tokens: SqlToken[], i: number, lastClose: { opener?: string; before?: string } | undefined): boolean {
    const prev = tokens[i - 1];
    if (!prev) return true;
    if (prev.kind === 'punct') {
        if (isQualifierDot(tokens, i - 1) || prev.value === ',') return true;
        // `SELECT TOP (5) *`, `SELECT DISTINCT ON (a) *`
        if (prev.value === ')') return !!lastClose && (STAR_ITEM_PARENTHESES.has(lastClose.opener ?? '') || (lastClose.opener === 'ON' && lastClose.before === 'DISTINCT'));
        return false;
    }
    if (prev.kind !== 'word') return false;
    return SQL_SELECT_MODIFIERS.has(prev.value) || prev.value === 'TOP' || prev.value === 'PERCENT' || prev.value === 'TIES';
}
