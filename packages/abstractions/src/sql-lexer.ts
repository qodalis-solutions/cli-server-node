import { DataExplorerDialect } from './data-explorer-types';

/** Words that, after `CREATE` or `ALTER` and their modifiers, make a statement a routine whose body runs to the end of the text. */
export const SQL_ROUTINE_WORDS: ReadonlySet<string> = new Set(['PROCEDURE', 'PROC', 'FUNCTION', 'TRIGGER', 'EVENT', 'PACKAGE', 'RULE']);
/** Words after `CREATE` or `ALTER` that name something with no body of statements (the scan for a routine word stops there). */
export const SQL_NOT_ROUTINE_WORDS: ReadonlySet<string> = new Set([
    'TABLE', 'VIEW', 'INDEX', 'DATABASE', 'SCHEMA', 'SEQUENCE', 'TYPE', 'ROLE', 'USER', 'LOGIN', 'EXTENSION', 'DOMAIN',
    'TABLESPACE', 'SERVER', 'STATISTICS', 'COLLATION', 'SYNONYM', 'ASSEMBLY', 'CERTIFICATE', 'KEY', 'LANGUAGE', 'OPERATOR',
]);
/** What can follow `BEGIN` without it opening a block: a transaction start. */
export const SQL_BEGIN_TRANSACTION_WORDS: ReadonlySet<string> = new Set([
    'TRANSACTION', 'TRAN', 'WORK', 'DEFERRED', 'IMMEDIATE', 'EXCLUSIVE', 'ISOLATION', 'READ', 'DISTRIBUTED', 'DEFERRABLE',
    // SQL Server Service Broker: `BEGIN DIALOG ...` and `BEGIN CONVERSATION TIMER (...)` are statements, no block
    'DIALOG', 'CONVERSATION',
]);

// ── SQL tokens ──────────────────────────────────────────────────────

/**
 * ASCII-only upper-casing, the ONE fold every keyword comparison of the policy uses: SQL Server, PostgreSQL, MySQL and
 * SQLite match keywords on ASCII letters only, so `ſ` (U+017F), `ı` (U+0131), `ﬁ` and the Kelvin sign are ordinary letters
 * of a name there, and must never fold to `S`, `I`, `FI` or `K` here (`toUpperCase()` does, and `Aſ` would read as `AS`).
 */
export function asciiUpper(text: string): string {
    return text.replace(/[a-z]+/g, (m) => m.toUpperCase());
}

/** ASCII-only lower-casing (function names, procedure names): see {@link asciiUpper}. */
export function asciiLower(text: string): string {
    return text.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

export interface SqlToken {
    /** `literal` tokens come only with `keepLiterals` of {@link tokenizeSql}: `value` `S` is a string, `N` a number, `raw` the text. */
    kind: 'word' | 'ident' | 'punct' | 'literal';
    /** Upper-case (ASCII letters only, see {@link asciiUpper}) for words, as written for quoted identifiers. */
    value: string;
    /** As written (words keep their case for object names). */
    raw: string;
    /** Where the token starts in the query. */
    start?: number;
    /** The index after the token in the query. */
    end?: number;
    /** A string literal follows this token, with only blanks and comments between them (set by the tokenizer, so no check scans ahead for it). */
    stringNext?: boolean;
    /** A number or a string literal comes before this token, with only blanks and comments between them: a complete operand stands before it, so a word here is no column name that follows an operator. */
    literalBefore?: boolean;
    /** A number or a string literal follows this token, with only blanks and comments between them: it is no alias or name that ends a list (`KILL 53`). */
    literalNext?: boolean;
    /** An identifier that was written with double quotes under a reading where they are a string (MySQL without `ANSI_QUOTES`): a name where a name stands, a string where a value stands. */
    dq?: boolean;
    /** The token was read the way SQL Server reads (`tsqlLiterals`): the one reading whose tokens a T-SQL rule may judge. */
    tsql?: boolean;
}

/** A character the policy cannot classify with certainty: where it is, and its code point (see {@link unclassifiedCharacter}). */
export interface UnclassifiedCharacter {
    /** Its index in the text (UTF-16 code units). */
    index: number;
    codePoint: number;
}

/** The tokens of a text; `unclassified` is the first character outside strings, quoted names and comments that no database reads the same way. */
export type SqlTokenList = SqlToken[] & { unclassified?: UnclassifiedCharacter; reading?: SqlReading };

/**
 * How a dialect reads quotes and comments. The data explorer does not know which database a
 * `sql` source is, so a query is checked under the reading of each dialect ({@link SQL_READINGS}):
 * a quote or comment one dialect skips cannot hide a statement another one runs.
 */
export interface SqlReading {
    /** `\'` escapes a quote in strings (MySQL; Postgres without `standard_conforming_strings`). */
    backslashEscapes?: boolean;
    /** `"..."` is a string, not an identifier (MySQL without `ANSI_QUOTES`). */
    doubleQuotedStrings?: boolean;
    /** `E'...'` strings take backslash escapes (Postgres). */
    eStrings?: boolean;
    /** `$tag$ ... $tag$` strings (Postgres). */
    dollarQuotes?: boolean;
    /** `/* /* *\/ *\/` comments nest (Postgres, SQL Server). */
    nestedComments?: boolean;
    /** `#` starts a comment, `--` only before a space, a control character or the end (never before a non-ASCII space), a name may start with digits (`9logs`), and the text of `/*! ... *\/` runs (MySQL). */
    mysqlComments?: boolean;
    /** `[name]` is a quoted identifier (SQL Server, SQLite). */
    brackets?: boolean;
    /** A character from U+0080 up starts a name only when it is a letter (SQL Server). */
    unicodeLettersOnly?: boolean;
    /**
     * T-SQL literals (SQL Server): the exponent digits of a float are optional (`1e`, `1e+` and `1.5e-` are complete numbers, so
     * `1eSELECT 2` is two statements), and every currency symbol is a money prefix (`£5`, `€.5`, `$5`).
     */
    tsqlLiterals?: boolean;
}

/**
 * MySQL (with and without `ANSI_QUOTES` and `NO_BACKSLASH_ESCAPES`), Postgres (with and without
 * `standard_conforming_strings`), SQL Server and SQLite.
 */
export const SQL_READINGS: readonly SqlReading[] = [
    { backslashEscapes: true, doubleQuotedStrings: true, mysqlComments: true },
    { backslashEscapes: true, doubleQuotedStrings: false, mysqlComments: true },
    { backslashEscapes: false, doubleQuotedStrings: true, mysqlComments: true },
    { backslashEscapes: false, doubleQuotedStrings: false, mysqlComments: true },
    { backslashEscapes: false, eStrings: true, dollarQuotes: true, nestedComments: true },
    { backslashEscapes: true, eStrings: true, dollarQuotes: true, nestedComments: true },
    { nestedComments: true, brackets: true, unicodeLettersOnly: true, tsqlLiterals: true },
    { brackets: true },
];

/** How a SQL text is read when the dialect is not known: doubled quotes only, `--` and `/* ... *\/` comments. */
export const STANDARD_READING: SqlReading = {};

/**
 * The one reading that splits a batch of a dialect: Postgres with `standard_conforming_strings`
 * (the default), SQL Server, MySQL with its default `sql_mode`, SQLite; the standard reading for no dialect.
 */
export function sqlReadingFor(dialect: DataExplorerDialect | undefined): SqlReading {
    switch (dialect) {
        case 'postgres':
            return SQL_READINGS[4];
        case 'mssql':
            return SQL_READINGS[6];
        case 'mysql':
            return SQL_READINGS[0];
        case 'sqlite':
            return SQL_READINGS[7];
        default:
            return STANDARD_READING;
    }
}

/**
 * The readings a source of this dialect is read under: the one of SQL Server for `mssql`, the two PostgreSQL ones, the four MySQL ones, SQLite's,
 * and every reading when the dialect is not known. What a database runs is what ITS readings see; a character that only another dialect's reading
 * reads as part of a name or a comment is no hit for it.
 */
export function sqlReadingsFor(dialect: DataExplorerDialect | undefined): readonly SqlReading[] {
    switch (dialect) {
        case 'mssql':
            return [SQL_READINGS[6]];
        case 'postgres':
            return [SQL_READINGS[4], SQL_READINGS[5]];
        case 'mysql':
            return SQL_READINGS.slice(0, 4);
        case 'sqlite':
            return [SQL_READINGS[7]];
        default:
            return SQL_READINGS;
    }
}

/** The index after the string whose opening quote is at `i` (a doubled quote is an escape); the end when not closed. */
export function skipString(sql: string, i: number, quote: string, backslashEscapes: boolean): number {
    i++;
    while (i < sql.length) {
        if (sql[i] === quote && sql[i + 1] === quote) i += 2;
        else if (backslashEscapes && sql[i] === '\\') i += 2;
        else if (sql[i] === quote) return i + 1;
        else i++;
    }
    return sql.length;
}

/** The index after the `/* ... *\/` comment starting at `i`. */
export function skipBlockComment(sql: string, i: number, nested: boolean): number {
    let depth = 0;
    while (i < sql.length) {
        if (sql.startsWith('/*', i) && (nested || depth === 0)) {
            depth++;
            i += 2;
        } else if (sql.startsWith('*/', i)) {
            depth--;
            i += 2;
            if (depth === 0) return i;
        } else {
            i++;
        }
    }
    return sql.length;
}

/** The name quoted at `i` (`"a""b"`, `[a]]b]`: a doubled closing character is an escape) and the index after it. */
export function quotedIdentifier(sql: string, i: number, close: string): [string, number] {
    let name = '';
    let j = i + 1;
    while (j < sql.length) {
        const end = sql.indexOf(close, j);
        if (end < 0) return [name + sql.slice(j), sql.length];
        name += sql.slice(j, end);
        if (sql[end + 1] === close) {
            name += close;
            j = end + 2;
            continue;
        }
        return [name, end + 1];
    }
    return [name, sql.length];
}

/**
 * Splits SQL into words, quoted identifiers and punctuation; comments and string literals
 * are dropped, so keywords inside them do not count. A `"..."` string (MySQL without
 * `ANSI_QUOTES`) stays a single name token, so it never hides a keyword and still names what it quotes.
 * `executableComments: false` reads MySQL's `/*! ... *\/` as the comment it is to every other
 * database (the splitter keeps one whole); the checks leave it on, since MySQL runs its text.
 * `keepLiterals: true` keeps the strings and numbers as `literal` tokens (`value` `S` or `N`, `raw` the text) for the recogniser of restricted
 * sources; every other caller reads the tokens without them.
 */
export function tokenizeSql(sql: string, reading: SqlReading = SQL_READINGS[0], executableComments = true, keepLiterals = false): SqlTokenList {
    const tokens: SqlTokenList = [];
    tokens.reading = reading;
    // The first character the policy cannot classify (see unclassifiedCharacter); the text goes on being read
    const flag = (index: number): void => {
        tokens.unclassified ??= { index, codePoint: sql.codePointAt(index) ?? 0 };
    };
    const length = sql.length;
    let i = 0;
    // A number or a string literal was skipped since the last token (the next token follows a complete operand)
    let literal = false;
    const tsqlReading = !!reading.tsqlLiterals;
    const push = (token: SqlToken): void => {
        if (tsqlReading) token.tsql = true;
        if (literal) token.literalBefore = true;
        literal = false;
        tokens.push(token);
    };
    const markStringNext = (): void => {
        if (tokens.length) {
            tokens[tokens.length - 1].stringNext = true;
            tokens[tokens.length - 1].literalNext = true;
        }
        literal = true;
    };
    // Inside MySQL's /*! ... */: its closing `*/` is no punctuation (MySQL drops it, so `/*!LOAD_FILE*/(x)` calls LOAD_FILE)
    let inExecutableComment = false;
    while (i < length) {
        const code = sql.charCodeAt(i);
        const nextCode = i + 1 < length ? sql.charCodeAt(i + 1) : -1;
        if (inExecutableComment && code === 42 && nextCode === 47) {
            inExecutableComment = false;
            i += 2;
            continue;
        }
        if (code === 45 && nextCode === 45 && (!reading.mysqlComments || mysqlDashComment(sql, i))) {
            // Line comment (MySQL needs a space, a control character or the end of the text after `--`: `1--1` is 1 - -1, and
            // `--` before a non-ASCII space (U+00A0, U+3000, ...) is NOT a comment: MySQL reads that character as a name)
            while (i < length && sql.charCodeAt(i) !== 10) i++;
            continue;
        }
        if (code === 35 && reading.mysqlComments) {
            // MySQL line comment (`#t` is a SQL Server temp table, `#` a Postgres operator)
            while (i < length && sql.charCodeAt(i) !== 10) i++;
            continue;
        }
        if (code === 47 && nextCode === 42) {
            // MySQL runs the text of /*! ... */
            MYSQL_EXECUTABLE_COMMENT_AT.lastIndex = i;
            const executable = reading.mysqlComments && executableComments ? MYSQL_EXECUTABLE_COMMENT_AT.exec(sql) : null;
            if (executable) inExecutableComment = true;
            i = executable ? i + executable[0].length : skipBlockComment(sql, i, !!reading.nestedComments);
            continue;
        }
        if (code === 34 && reading.doubleQuotedStrings) {
            // A string here, but every other dialect reads a name, and a string cannot stand where a table or a
            // column does: kept as that name, so FROM "Users" u WHERE ... still names the table, not WHERE or u
            const end = skipString(sql, i, '"', !!reading.backslashEscapes);
            const name = sql.slice(i + 1, Math.max(i + 1, end - 1)).replace(/""/g, '"');
            push({ kind: 'ident', value: name, raw: name, start: i, end, dq: true });
            i = end;
            continue;
        }
        if (code === 39) {
            markStringNext();
            const end = skipString(sql, i, "'", !!reading.backslashEscapes);
            if (keepLiterals) tokens.push({ kind: 'literal', value: 'S', raw: sql.slice(i, end), start: i, end });
            i = end;
            continue;
        }
        if (code === 36 && reading.dollarQuotes) {
            // Postgres dollar-quoted string: $tag$ ... $tag$
            DOLLAR_QUOTE_AT.lastIndex = i;
            const m = DOLLAR_QUOTE_AT.exec(sql);
            if (m) {
                markStringNext();
                const end = sql.indexOf(m[0], i + m[0].length);
                const stop = end < 0 ? length : end + m[0].length;
                if (keepLiterals) tokens.push({ kind: 'literal', value: 'S', raw: sql.slice(i, stop), start: i, end: stop });
                i = stop;
                continue;
            }
        }
        if (code === 34 || code === 96 || (code === 91 && reading.brackets)) {
            const [name, end] = quotedIdentifier(sql, i, code === 91 ? ']' : sql[i]);
            push({ kind: 'ident', value: name, raw: name, start: i, end });
            i = end;
            continue;
        }
        const wordStart = isAsciiWordStart(code) || (code === 36 && !!reading.mysqlComments) || (code >= 0x80 && (!reading.unicodeLettersOnly || isLetterAt(sql, i)));
        if (wordStart) {
            // Names may hold non-ASCII letters (`café`): one name, not punctuation before a quote. A character outside
            // the BMP (an emoji) is one code point, one step: never two lone surrogate halves.
            // A character from U+0080 up that is no letter (a no-break space, a zero-width character, a symbol) or is a fullwidth
            // form is no name character on every database alike (SQL Server reads some of them as white space, MySQL and
            // PostgreSQL as part of a name): unclassified
            if (code >= 0x80 && (!isLetterAt(sql, i) || isFullwidthCode(code))) flag(i);
            let j = i + codePointLength(sql, i);
            while (j < length) {
                const c = sql.charCodeAt(j);
                if (isAsciiWordPart(c)) j++;
                else if (c >= 0x80 && isLetterOrNumberAt(sql, j)) {
                    if (isFullwidthCode(c)) flag(j);
                    j += codePointLength(sql, j);
                } else break;
            }
            const raw = sql.slice(i, j);
            if (reading.eStrings && (raw === 'E' || raw === 'e') && sql.charCodeAt(j) === 39) {
                // Postgres escape string: E'it\'s'
                markStringNext();
                const stop = skipString(sql, j, "'", true);
                if (keepLiterals) tokens.push({ kind: 'literal', value: 'S', raw: sql.slice(i, stop), start: i, end: stop });
                i = stop;
                continue;
            }
            push({ kind: 'word', value: asciiUpper(raw), raw, start: i, end: j });
            i = j;
            continue;
        }
        // The white space of every database: space, tab, line feed, carriage return. Any other control character, and any
        // character from U+0080 up that no rule above took as part of a name, is read differently by the databases
        // (SQL Server skips most of them as white space, MySQL reads them as part of a name): unclassified
        if (code < 32 && code !== 9 && code !== 10 && code !== 13) flag(i);
        else if (code === 127 || code >= 0x80) {
            if (!(reading.tsqlLiterals && isCurrencyAt(sql, i) && moneyDigitsFollow(sql, i + 1))) flag(i);
        }
        if (code === 32 || code === 9 || code === 10 || code === 13) {
            i++;
            continue;
        }
        const numberEnd = numberAt(sql, i, code, nextCode, reading);
        if (numberEnd > i && reading.mysqlComments && code >= 48 && code <= 57 && digitsStartName(sql, i, numberEnd)) {
            // MySQL: a name may start with digits (`9logs`, `2fa_secret`, `1e`, `0x1Fz`) when they are not a whole number: one name
            let j = numberEnd;
            while (j < length) {
                const c = sql.charCodeAt(j);
                if (isAsciiWordPart(c)) j++;
                else if (c >= 0x80 && isLetterOrNumberAt(sql, j)) j += codePointLength(sql, j);
                else break;
            }
            const raw = sql.slice(i, j);
            push({ kind: 'word', value: asciiUpper(raw), raw, start: i, end: j });
            i = j;
            continue;
        }
        if (numberEnd > i) {
            // A numeric literal is ONE literal (`1.5`, `1.`, `.5`, `$1.5`, `1e5`, `0x1F`): no `.` token is left to look like a qualifier
            if (tokens.length) tokens[tokens.length - 1].literalNext = true;
            literal = true;
            if (keepLiterals) tokens.push({ kind: 'literal', value: 'N', raw: sql.slice(i, numberEnd), start: i, end: numberEnd });
            i = numberEnd;
            continue;
        }
        // Punctuation; a character outside the BMP is one token
        const width = codePointLength(sql, i);
        const raw = width === 1 ? sql[i] : sql.slice(i, i + width);
        push({ kind: 'punct', value: raw, raw, start: i, end: i + width });
        i += width;
    }
    return tokens;
}

const isDigit = (c: number): boolean => c >= 48 && c <= 57;

/**
 * The index after the numeric literal starting at `i`, or `i` when none starts there: digits with an optional `.` and
 * digits (`1.5`, `1.`), a leading dot (`.5`, only where no name or closing bracket stands right before it: `t.5` is not a number),
 * an exponent (`1e5`, `1.5E-3`), hex (`0x1F`) and SQL Server money (`$1.5`). The whole text is one literal, so the dot of a
 * decimal is never punctuation that could read as the qualifier of the word after it. Under `tsqlLiterals` (SQL Server) the exponent
 * digits are optional (`1e`, `1e+`, `1.5e-` are complete floats, verified on SQL Server: `SELECT 1eSELECT 2` returns two result
 * sets) and any currency symbol is a money prefix (`£5`, `€.5`).
 */
function numberAt(sql: string, i: number, code: number, nextCode: number, reading: SqlReading): number {
    let j = i;
    if (code === 36 || (reading.tsqlLiterals && code >= 0x80 && isCurrencyAt(sql, i))) {
        // money, not the `$` of a name or a dollar quote (that one is read before)
        const width = code === 36 ? 1 : codePointLength(sql, i);
        if (!moneyDigitsFollow(sql, i + width) || (code === 36 && i > 0 && isAsciiWordPart(sql.charCodeAt(i - 1)))) return i;
        j = i + width;
        if (sql.charCodeAt(j) === 46) {
            // `$.5`
            j++;
            while (j < sql.length && isDigit(sql.charCodeAt(j))) j++;
            return j;
        }
    } else if (code === 46) {
        if (!isDigit(nextCode)) return i;
        const before = i > 0 ? sql.charCodeAt(i - 1) : -1;
        if (isAsciiWordPart(before) || before === 41 || before === 93 || before === 34 || before === 96 || before >= 0x80) return i;
    } else if (!isDigit(code)) {
        return i;
    }
    if (code === 48 && (nextCode === 120 || nextCode === 88)) {
        j = i + 2;
        while (j < sql.length && /[0-9a-fA-F]/.test(sql[j])) j++;
        return j;
    }
    while (j < sql.length && isDigit(sql.charCodeAt(j))) j++;
    if (sql.charCodeAt(j) === 46 && code !== 46) {
        j++;
        while (j < sql.length && isDigit(sql.charCodeAt(j))) j++;
    } else if (code === 46) {
        j = i + 1;
        while (j < sql.length && isDigit(sql.charCodeAt(j))) j++;
    }
    const e = sql.charCodeAt(j);
    if (e === 101 || e === 69) {
        let k = j + 1;
        if (sql[k] === '+' || sql[k] === '-') k++;
        if (isDigit(sql.charCodeAt(k))) {
            while (k < sql.length && isDigit(sql.charCodeAt(k))) k++;
            j = k;
        } else if (reading.tsqlLiterals) {
            j = k;
        }
    }
    return j;
}

/** Whether digits follow at `i` (`5`, `.5`): what makes a currency symbol a money prefix. */
function moneyDigitsFollow(sql: string, i: number): boolean {
    const c = sql.charCodeAt(i);
    return isDigit(c) || (c === 46 && isDigit(sql.charCodeAt(i + 1)));
}

/**
 * Whether `sql[i..numberEnd)`, a number a MySQL reading found, is the start of a NAME instead: only digits (or `0x`/`0b` and hex
 * digits) followed by a name character (`9logs`, `2fa_secret`, `1e`, `0x1Fz`). A number with a fraction or an exponent
 * (`1e5abc`, `1.5abc`) is a number and an alias.
 */
function digitsStartName(sql: string, i: number, numberEnd: number): boolean {
    const next = sql.charCodeAt(numberEnd);
    if (!(isAsciiWordPart(next) || next >= 0x80)) return false;
    const text = sql.slice(i, numberEnd);
    return /^[0-9]+$/.test(text) || /^0[xX][0-9a-fA-F]*$/.test(text);
}

const CURRENCY_AT = /\p{Sc}/uy;
/** Whether the character at `i` is a currency symbol (Unicode category Sc). */
function isCurrencyAt(sql: string, i: number): boolean {
    CURRENCY_AT.lastIndex = i;
    return CURRENCY_AT.test(sql);
}

/** The fullwidth and halfwidth forms (U+FF00 to U+FFEF): SQL Server (width-insensitive collations) resolves them to the plain letter, other databases do not. */
const isFullwidthCode = (c: number): boolean => c >= 0xff00 && c <= 0xffef;

/**
 * Whether the `--` at `i` starts a MySQL comment: at the end of the text, or before a character MySQL tests with `my_isspace` or
 * `my_iscntrl` on the first BYTE: an ASCII space, tab, line feed, carriage return or other control character (up to U+0020, and U+007F).
 * A non-ASCII space (U+00A0, U+3000, U+FEFF, U+2028, ...) is no such character, so `-- x UNION SELECT 2` runs the UNION on MySQL.
 */
function mysqlDashComment(sql: string, i: number): boolean {
    if (i + 2 >= sql.length) return true;
    const c = sql.charCodeAt(i + 2);
    return c <= 32 || c === 127;
}

/**
 * Whether the token at `k` is a `.` that qualifies the name after it: it follows a name (a word that is no operator or
 * clause word, a quoted identifier) or a closing `)` or `]`, with no literal between (a `.` after a number or at the start of
 * nothing qualifies nothing, so the word after it is no name). The one rule every check that reads "the previous token is `.`" uses.
 */
export function isQualifierDot(tokens: SqlToken[], k: number): boolean {
    const dot = tokens[k];
    if (dot?.kind !== 'punct' || dot.value !== '.' || dot.literalBefore || k < 1) return false;
    const before = tokens[k - 1];
    if (before.kind === 'ident') return true;
    if (before.kind === 'punct') return before.value === ')' || before.value === ']';
    return !NOT_A_QUALIFIER_WORDS.has(before.value);
}

/** Words that cannot be what a dot qualifies: an operator or clause word expects an operand after it. */
const NOT_A_QUALIFIER_WORDS: ReadonlySet<string> = new Set([
    'SELECT', 'DISTINCT', 'ALL', 'BY', 'WHERE', 'AND', 'OR', 'NOT', 'ON', 'HAVING', 'WHEN', 'THEN', 'ELSE', 'CASE', 'BETWEEN',
    'LIKE', 'ILIKE', 'IS', 'IN', 'FROM', 'JOIN', 'AS', 'UNION', 'EXCEPT', 'INTERSECT', 'SET', 'VALUES', 'INTO', 'TOP',
]);

// MySQL reads exactly five digits after the opening of a version comment as a version (`/*!80000 ...` runs on 8.4; `/*!800001` is the version 80000 and the code `1`, `/*!8000 1` is all code): fewer than five are code (verified on MySQL 8.4).
const MYSQL_EXECUTABLE_COMMENT_AT = /\/\*M?!(?:\d{5})?/y;
const DOLLAR_QUOTE_AT = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;
const LETTER_AT = /\p{L}/uy;
const LETTER_OR_NUMBER_AT = /[\p{L}\p{N}]/uy;

/** ASCII white space for a character code: space, tab, line feed, vertical tab, form feed, carriage return. (Never a Unicode space: databases disagree on those, and the policy refuses a text that holds one outside a string.) */
export function isSpaceCode(c: number): boolean {
    return c === 32 || (c >= 9 && c <= 13);
}
const isAsciiWordStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isAsciiWordPart = (c: number): boolean => isAsciiWordStart(c) || (c >= 48 && c <= 57) || c === 36;

/** The length in code units of the character at `i`: 2 for a surrogate pair, else 1. */
function codePointLength(sql: string, i: number): number {
    const c = sql.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
        const d = sql.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) return 2;
    }
    return 1;
}

/** Whether the character (a whole code point) at `i` is a letter; no string is made. */
function isLetterAt(sql: string, i: number): boolean {
    LETTER_AT.lastIndex = i;
    return LETTER_AT.test(sql);
}

/** Whether the character (a whole code point) at `i` is a letter or a number. */
function isLetterOrNumberAt(sql: string, i: number): boolean {
    LETTER_OR_NUMBER_AT.lastIndex = i;
    return LETTER_OR_NUMBER_AT.test(sql);
}

/** A carriage return not followed by a newline: Postgres ends a `--` comment there, the other databases do not. */
export const LONE_CARRIAGE_RETURN = /\r(?!\n)/;

/**
 * The first character of a text, under any reading, that no database reads the same way and the policy therefore cannot
 * classify: a Unicode space or a zero-width character, a control character other than tab, line feed, carriage return and
 * space, a fullwidth form, a symbol, a combining mark or any other non-letter from U+0080 up, outside strings, quoted names and comments.
 * With a `dialect`, only the readings of that database count ({@link sqlReadingsFor}).
 * Inside strings and quoted names they are fine. Undefined when there is none.
 */
export function unclassifiedCharacter(tokenSets: readonly SqlTokenList[], dialect?: DataExplorerDialect): UnclassifiedCharacter | undefined {
    let first: UnclassifiedCharacter | undefined;
    const readings = dialect ? sqlReadingsFor(dialect) : undefined;
    for (const tokens of tokenSets) {
        if (readings && tokens.reading && !readings.includes(tokens.reading)) continue;
        const here = tokens.unclassified;
        if (here && (!first || here.index < first.index)) first = here;
    }
    return first;
}

const CHARACTER_NAMES: Record<number, string> = {
    0: 'NUL', 0xa0: 'NO-BREAK SPACE', 0xad: 'SOFT HYPHEN', 0x85: 'NEXT LINE', 0x1680: 'OGHAM SPACE MARK', 0x200b: 'ZERO WIDTH SPACE',
    0x200c: 'ZERO WIDTH NON-JOINER', 0x200d: 'ZERO WIDTH JOINER', 0x2028: 'LINE SEPARATOR', 0x2029: 'PARAGRAPH SEPARATOR',
    0x202f: 'NARROW NO-BREAK SPACE', 0x205f: 'MEDIUM MATHEMATICAL SPACE', 0x2060: 'WORD JOINER', 0x3000: 'IDEOGRAPHIC SPACE', 0xfeff: 'ZERO WIDTH NO-BREAK SPACE',
};

/** The sentence that names an unclassified character and where it is ("U+00A0 (NO-BREAK SPACE) at position 13"). */
export function describeUnclassified(found: UnclassifiedCharacter): string {
    const hex = found.codePoint.toString(16).toUpperCase().padStart(4, '0');
    const name = CHARACTER_NAMES[found.codePoint] ?? (found.codePoint < 32 || found.codePoint === 127 ? 'control character' : found.codePoint >= 0xff00 && found.codePoint <= 0xffef ? 'fullwidth form' : (found.codePoint >= 0x2000 && found.codePoint <= 0x200a ? 'SPACE' : undefined));
    return `U+${hex}${name ? ` (${name})` : ''} at position ${found.index + 1}`;
}

/** The tokens of a query under each of {@link SQL_READINGS}, in that order (read once, shared by the checks of one query). */
export function sqlTokenSets(query: string): SqlTokenList[] {
    // The checks of one request read the same text one after another: the last text read is kept (the tokens are never changed)
    if (lastTokenSets && lastTokenSets.query === query) return lastTokenSets.sets;
    const sets = SQL_READINGS.map((reading) => tokenizeSql(query, reading));
    lastTokenSets = { query, sets };
    return sets;
}

let lastTokenSets: { query: string; sets: SqlTokenList[] } | undefined;

/** Postgres identifiers with Unicode escapes (`U&"\0065mail"`, `UESCAPE`). */
export const UNICODE_IDENTIFIER = /[Uu]&"/;

/** Whether `sql` holds only whitespace and comments under `reading` (nothing a database would run). */
export function isBlankSql(sql: string, reading: SqlReading): boolean {
    let i = 0;
    while (i < sql.length) {
        const c = sql[i];
        const next = sql[i + 1];
        if (isSpaceCode(c.charCodeAt(0))) {
            i++;
        } else if (c === '-' && next === '-' && (!reading.mysqlComments || mysqlDashComment(sql, i))) {
            while (i < sql.length && sql[i] !== '\n') i++;
        } else if (c === '#' && reading.mysqlComments) {
            while (i < sql.length && sql[i] !== '\n') i++;
        } else if (c === '/' && next === '*' && !(reading.mysqlComments && (MYSQL_EXECUTABLE_COMMENT_AT.lastIndex = i, MYSQL_EXECUTABLE_COMMENT_AT.test(sql)))) {
            i = skipBlockComment(sql, i, !!reading.nestedComments);
        } else {
            return false;
        }
    }
    return true;
}

/** Whether the `BEGIN` at `i` opens a block rather than a transaction (`BEGIN TRAN`, `BEGIN WORK`, `BEGIN NOT DEFERRABLE`, a bare `BEGIN`). */
export function beginOpensBlock(tokens: SqlToken[], i: number): boolean {
    const next = tokens[i + 1];
    if (next === undefined || isPunctToken(next, ';')) return false;
    if (isWord(next, 'NOT') && isWord(tokens[i + 2], 'DEFERRABLE')) return false;
    return !(next.kind === 'word' && SQL_BEGIN_TRANSACTION_WORDS.has(next.value));
}

/**
 * Whether the first tokens of a statement start a routine or a block: `CREATE`/`ALTER` (with `OR REPLACE`,
 * `OR ALTER`, `DEFINER=...`, `TEMP`, ...) of a procedure, function, trigger, event, package or rule; `BEGIN` that
 * is not `BEGIN TRANSACTION`, `BEGIN TRAN`, `BEGIN WORK` or a bare `BEGIN`. The body of these holds `;` that do
 * not end the statement, so splitting at them would run the rest of the body now, as statements of their own.
 * PostgreSQL's `DO` is not in the list: its body is a string (a dollar quote) the tokenizer already keeps whole,
 * and the shared vector `semicolon in a dollar-quoted string` pins that a statement after a `DO` is split off.
 */
export function startsRoutine(head: SqlToken[]): boolean {
    const first = head[0];
    if (first?.kind !== 'word') return false;
    if (first.value === 'BEGIN') return beginOpensBlock(head, 0);
    if (first.value !== 'CREATE' && first.value !== 'ALTER') return false;
    for (let i = 1; i < head.length; i++) {
        const t = head[i];
        if (isPunctToken(t, '(')) return false;
        if (t.kind !== 'word') continue;
        if (SQL_ROUTINE_WORDS.has(t.value)) return true;
        if (SQL_NOT_ROUTINE_WORDS.has(t.value)) return false;
    }
    return false;
}

export const isWord = (t: SqlToken | undefined, value: string): boolean => t?.kind === 'word' && t.value === value;
export const isPunctToken = (t: SqlToken | undefined, value: string): boolean => t?.kind === 'punct' && t.value === value;
/** Whether these tokens (a statement, a whole text) were read the way SQL Server reads: the tokens of any other reading are no judge of what SQL Server runs. */
export const isTsqlTokens = (tokens: readonly SqlToken[]): boolean => tokens.length > 0 && tokens[0].tsql === true;
export const isNameToken = (t: SqlToken | undefined): boolean => t?.kind === 'ident' || t?.kind === 'word';

/** The index after the parentheses opening at `i`; -1 when they are not closed. */
export function skipParentheses(tokens: SqlToken[], i: number): number {
    let level = 0;
    for (; i < tokens.length; i++) {
        if (isPunctToken(tokens[i], '(')) level++;
        else if (isPunctToken(tokens[i], ')') && --level === 0) return i + 1;
    }
    return -1;
}
