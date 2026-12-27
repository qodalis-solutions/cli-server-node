import { DataExplorerDialect } from '@qodalis/cli-server-abstractions';
import {
    SqlToken,
    SqlTokenList,
    asciiLower,
    isTsqlTokens,
    sqlTokenSets,
} from './sql-lexer';
import {
    MAX_NAME_PARTS,
    MAX_TABLE_LIST_LEVELS,
    SQL_ALIAS_STOP_WORDS,
    SQL_ACTION_BEFORE_CASCADE,
    SQL_CASCADE_STATEMENTS,
    SQL_ACTION_BEFORE,
    SQL_CLAUSE_WORDS,
    SQL_CLAUSE_WORDS_TSQL,
    SQL_DDL_TYPES,
    SQL_EXPLAIN_WORDS,
    SQL_FROM_FUNCTIONS,
    SQL_GRANT_NOT_TABLE,
    SQL_KNOWN_STATEMENT_WORDS,
    SQL_LIST_END_WORDS,
    SQL_LIST_END_WORDS_TSQL,
    SQL_TABLE_ALIAS_FOLLOWERS,
    SQL_BARE_ALIAS_WORDS,
    SQL_BARE_ALIAS_WORDS_ANY,
    SQL_IN_NOT_A_TABLE,
    SQL_TABLE_REFERENCING_FUNCTIONS,
    SQL_MAINTENANCE_OPTIONS,
    SQL_NOT_A_TARGET,
    SQL_NOT_A_TARGET_TSQL,
    SQL_OBJECT_KEYWORDS,
    SQL_PRIVILEGE_WORDS,
    SQL_SELECT_MODIFIERS,
    SQL_SUBQUERY_STARTS,
    SQL_STATEMENT_VERBS,
    SQL_TARGET_MODIFIERS,
} from './sql-lists';

/**
 * The tables a SQL query names (after FROM, JOIN, INTO, UPDATE, TABLE and the tables the statements that write, lock,
 * grant on, drop, truncate or rename name), without the CTE names it defines.
 */
export function sqlObjects(query: string, tokenSets: SqlToken[][] = sqlTokenSets(query), dialect?: DataExplorerDialect): string[] {
    return sqlObjectsOrUndefined(query, tokenSets, dialect) ?? sqlObjectsUnchecked(tokenSets);
}

export function sqlObjectsUnchecked(tokenSets: SqlToken[][]): string[] {
    const all = new Set<string>();
    for (const tokens of tokenSets) for (const o of walkSqlObjects(tokens).objects) all.add(o);
    return [...all];
}

/** The tables of {@link sqlObjects}; undefined when a statement writes something whose table cannot be told (an unknown first word, `DROP INDEX name` without its table). */
export function sqlObjectsOrUndefined(query: string, tokenSets: SqlToken[][] = sqlTokenSets(query), dialect?: DataExplorerDialect): string[] | undefined {
    const all = new Set<string>();
    // A name that a CTE of the text names itself inside its own body (`WITH t AS (... FROM t ...)` without RECURSIVE) is the real table `t` for PostgreSQL
    // and MySQL, and the recursion for SQL Server and SQLite: a source of those two dialects ignores the name where only the other readings see a table
    const ownBody = dialect === 'mssql' || dialect === 'sqlite';
    for (const tokens of tokenSets) {
        const walked = walkSqlObjects(tokens);
        if (walked.undetermined) return undefined;
        for (const o of walked.objects) if (!(ownBody && walked.soft.has(o))) all.add(o);
    }
    return [...all];
}

/** The first construct, in any reading, the walk cannot follow (see {@link SqlObjectWalk.construct}), as the refusal text; undefined when there is none. */
export function sqlUnfollowable(tokenSets: SqlToken[][]): string | undefined {
    for (const tokens of tokenSets) {
        const walked = walkSqlObjects(tokens);
        if (walked.construct) return `This source restricts what may be read, and the checks cannot follow ${walked.construct}`;
    }
    return undefined;
}

/**
 * The tables the tokens name (without CTE names); the lower-case names a row of them goes by
 * (tables, CTEs, aliases); and the indices of the tokens that name or alias them.
 */
export interface SqlObjectWalk {
    objects: string[];
    rowNames: Set<string>;
    defined: Set<number>;
    undetermined: boolean;
    /** A column alias list was written (`WITH x(a, b) AS`, `t AS x(a, b)`): columns renamed without naming them. */
    aliasLists: boolean;
    /** Objects that only a CTE's reference to its own name inside its body (no `RECURSIVE`) makes a table: see {@link sqlObjectsOrUndefined}. */
    soft: Set<string>;
    /** The indices of the `IN` tokens that read a table (`x IN users`, SQLite): a whole table used as a value. */
    inTables: number[];
    /** The construct the walk cannot follow and therefore reads nothing of (`CONTAINSTABLE`, an ODBC escape, `IN 'name'`): the objects are undetermined. */
    construct?: string;
}

/**
 * The dialect whose reading produced these tokens: `mssql`, `postgres`, `mysql`, `sqlite`; undefined for the standard reading.
 * Every reading of a text is walked (a source whose dialect is known included), so a word is judged by the rules of ITS reading.
 */
export function readingDialect(tokens: SqlToken[]): 'mssql' | 'postgres' | 'mysql' | 'sqlite' | undefined {
    const reading = (tokens as SqlTokenList).reading;
    if (!reading) return isTsqlTokens(tokens) ? 'mssql' : undefined;
    if (reading.tsqlLiterals) return 'mssql';
    if (reading.eStrings || reading.dollarQuotes) return 'postgres';
    if (reading.mysqlComments) return 'mysql';
    if (reading.brackets) return 'sqlite';
    return undefined;
}

const walks = new WeakMap<SqlToken[], SqlObjectWalk>();

/** {@link walkSqlObjects}, once per token array (the checks of one query share the walk). */
export function walkSqlObjects(tokens: SqlToken[]): SqlObjectWalk {
    let walk = walks.get(tokens);
    if (!walk) {
        walk = walkSqlObjectsUncached(tokens);
        walks.set(tokens, walk);
    }
    return walk;
}

/*
 * THE RULE of this walk, and of every check built on it: on a source that restricts what may be read (`allowedObjects`, `maskColumns`, `dropColumns`) every
 * top-level token of the text is accounted for. A construct the walk models is read (a table after FROM, JOIN, INTO, UPDATE, TABLE, USING, REFERENCES, `IN`; the
 * CTE scope; the aliases); a construct it does not model is REFUSED, never skipped: `undetermined` (the objects cannot be told) with, where it can be named, the
 * `construct` ("this source restricts what may be read, and the checks cannot follow <construct>"). A reading judges a word by the rules of its own dialect.
 */
function walkSqlObjectsUncached(tokens: SqlToken[]): SqlObjectWalk {
    // The tokens of the SQL Server reading are judged with the reserved words of SQL Server only: the other clause words are names there (`FROM t limit, u`)
    const tsql = isTsqlTokens(tokens);
    const dialect = readingDialect(tokens);
    // The words of the clause lists this dialect takes as a bare table alias (`FROM allowed option, secret`); the standard reading takes any of them
    const aliasOk = dialect === 'postgres' || dialect === 'mysql' || dialect === 'sqlite' ? SQL_BARE_ALIAS_WORDS[dialect] : tsql ? undefined : SQL_BARE_ALIAS_WORDS_ANY;
    let construct: string | undefined;
    const unfollowable = (what: string): void => {
        undetermined = true;
        construct ??= what;
    };
    const CLAUSE_WORDS = tsql ? SQL_CLAUSE_WORDS_TSQL : SQL_CLAUSE_WORDS;
    const LIST_END_WORDS = tsql ? SQL_LIST_END_WORDS_TSQL : SQL_LIST_END_WORDS;
    const NOT_A_TARGET = tsql ? SQL_NOT_A_TARGET_TSQL : SQL_NOT_A_TARGET;
    const isName = (t: SqlToken | undefined) => !!t && (t.kind === 'ident' || t.kind === 'word');
    const isPunct = (t: SqlToken | undefined, value: string) => t?.kind === 'punct' && t.value === value;
    const isWordAt = (k: number, value: string) => tokens[k]?.kind === 'word' && tokens[k].value === value;
    // A word that ends a FROM or USING list: the shared list-end words (cut down to the reserved ones for SQL Server), and for SQL Server `USING (columns)` of a join, which a table alias with a column list never is there
    // A clause word of this dialect that is an alias here: what follows it is a `,`, a `)`, a `;`, the end or a clause (`FROM a option, b`, `FROM a option JOIN b`), never
    // a literal (`LIMIT 5, 10`). `INSERT INTO t VALUES (`, `UPDATE t SET a` and `FOR UPDATE` are no alias.
    const aliasHere = (k: number): boolean => {
        const t = tokens[k];
        if (t?.kind !== 'word') return false;
        const after = tokens[k + 1];
        const follows = after === undefined || (after.kind === 'punct' ? !t.literalNext && (after.value === ',' || after.value === ')' || after.value === ';') : after.kind === 'word' && SQL_TABLE_ALIAS_FOLLOWERS.has(after.value));
        return follows && (!!aliasOk?.has(t.value) || SQL_ALIAS_STOP_WORDS.has(t.value));
    };
    // The clause words of this dialect (see `aliasHere`: a word that is an alias is none)
    const isClause = (k: number): boolean => {
        const t = tokens[k];
        return t?.kind === 'word' && CLAUSE_WORDS.has(t.value) && !aliasHere(k);
    };
    const endsList = (k: number): boolean => {
        const t = tokens[k];
        return t?.kind === 'word' && ((LIST_END_WORDS.has(t.value) && !aliasHere(k)) || (tsql && t.value === 'USING' && isPunct(tokens[k + 1], '(')));
    };
    // Parenthesis depth of each token (a parenthesis has the depth outside it)
    const depthAt: number[] = [];
    let depth = 0;
    for (const t of tokens) {
        if (isPunct(t, ')')) depth--;
        depthAt.push(depth);
        if (isPunct(t, '(')) depth++;
    }
    // The index of the parenthesis closing each `(` (-1: never closed) and of the first `;` from each token on.
    // Looked up instead of scanned for, so a text of many parentheses is read in linear time.
    const matchOf: number[] = new Array(tokens.length).fill(-1);
    const unclosed: number[] = [];
    tokens.forEach((t, i) => {
        if (isPunct(t, '(')) unclosed.push(i);
        else if (isPunct(t, ')') && unclosed.length) matchOf[unclosed.pop()!] = i;
    });
    const nextSemicolon: number[] = new Array(tokens.length + 1).fill(Infinity);
    for (let k = tokens.length - 1; k >= 0; k--) nextSemicolon[k] = isPunct(tokens[k], ';') ? k : nextSemicolon[k + 1];
    // CTE names: WITH [RECURSIVE] name [ (columns) ] AS [[NOT] MATERIALIZED] ( ... ) [, name ...]. Only the names a WITH
    // list defines: `WINDOW w AS (...)`, `CREATE TABLE t AS (...)` and `t AS x(...)` define no table. A CTE stands for a table
    // only until the end of the parentheses (or the statement) it is defined in
    // `start` is where the name begins to stand for the CTE; `from` where its definition begins (a reference between them is the CTE naming itself)
    const ctes: { name: string; start: number; end: number; from: number }[] = [];
    const defined = new Set<number>();
    // A column alias list was written: `WITH x(a, b) AS (...)`, `t AS x(a, b)`, `(SELECT ...) AS x(a, b)`
    let aliasLists = false;
    for (let i = 0; i < tokens.length; i++) {
        if (!isWordAt(i, 'WITH')) continue;
        let j = i + 1;
        let recursive = false;
        if (isWordAt(j, 'RECURSIVE')) {
            recursive = true;
            j++;
        }
        for (;;) {
            if (!isName(tokens[j])) break;
            const nameAt = j++;
            let columns = false;
            if (isPunct(tokens[j], '(')) {
                if (matchOf[j] < 0) break;
                j = matchOf[j] + 1;
                columns = true;
            }
            if (!isWordAt(j, 'AS')) break;
            j++;
            if (isWordAt(j, 'NOT')) j++;
            if (isWordAt(j, 'MATERIALIZED')) j++;
            if (!isPunct(tokens[j], '(')) break;
            // A CTE stands for itself inside its own body under WITH RECURSIVE, in SQL Server (which has no keyword) and in SQLite (which reads every self-reference as a
            // recursion). In PostgreSQL and MySQL without RECURSIVE its name is in scope only AFTER its body, and inside it still names the real table
            // (`WITH secret AS (SELECT * FROM secret) SELECT * FROM secret` reads the table twice, verified on PostgreSQL 17 and MySQL 8.4).
            // Names match exactly, case included (MySQL's CTE names are case-sensitive: `WITH Secret AS (...) SELECT * FROM secret` reads the table).
            const own = recursive || tsql || dialect === 'sqlite';
            ctes.push({ name: tokens[nameAt].raw, start: own || matchOf[j] < 0 ? nameAt : matchOf[j] + 1, end: tokens.length, from: nameAt });
            defined.add(nameAt);
            if (columns) aliasLists = true;
            if (matchOf[j] < 0) break;
            j = matchOf[j] + 1;
            if (!isPunct(tokens[j], ',')) break;
            j++;
        }
    }
    // A CTE ends at the first `;` or the `)` that closes the parentheses it is in
    const open: { start: number; end: number; from: number }[] = [];
    const cteAt = new Map(ctes.map((c) => [c.start, c]));
    tokens.forEach((t, k) => {
        if (isPunct(t, ';')) {
            for (const c of open.splice(0)) c.end = k;
        } else if (isPunct(t, ')')) {
            while (open.length && depthAt[open[open.length - 1].from] > depthAt[k]) open.pop()!.end = k;
        }
        const cte = cteAt.get(k);
        if (cte) {
            // A definition that ends right where its scope would begin (`(WITH a AS (...))`) has no scope
            if (isPunct(t, ')') || isPunct(t, ';')) cte.end = k;
            else open.push(cte);
        }
    });
    // Per name, the stretches (start, end) it stands for a CTE in, merged and sorted, for a binary search
    const cteRanges = new Map<string, [number, number][]>();
    for (const c of ctes.slice().sort((x, y) => x.start - y.start)) {
        if (c.end <= c.start) continue;
        const ranges = cteRanges.get(c.name) ?? [];
        cteRanges.set(c.name, ranges);
        const last = ranges[ranges.length - 1];
        if (last && c.start < last[1]) last[1] = Math.max(last[1], c.end);
        else ranges.push([c.start, c.end]);
    }
    const isCte = (name: string, at: number) => {
        const ranges = cteRanges.get(name);
        if (!ranges) return false;
        let lo = 0;
        let hi = ranges.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (ranges[mid][0] <= at) lo = mid;
            else hi = mid - 1;
        }
        return ranges[lo][0] <= at && at < ranges[lo][1];
    };
    // A reference to a CTE's own name between its name and the end of its body, where it is no CTE (the real table of PostgreSQL and MySQL): the object is soft
    const ctesByName = new Map<string, typeof ctes>();
    for (const c of ctes) ctesByName.set(c.name, [...(ctesByName.get(c.name) ?? []), c]);
    const inOwnBody = (name: string, at: number) => !!ctesByName.get(name)?.some((c) => c.from < at && at < c.start);
    // A table the text reads: counted as an object unless a CTE of this name is in scope there
    const addObject = (name: string, at: number): void => {
        if (isCte(name, at)) return;
        objects.push(name);
        (inOwnBody(name, at) ? softNames : hardNames).add(name);
    };

    const objects: string[] = [];
    const rowNames = new Set<string>(ctes.map((c) => asciiLower(c.name)));
    const softNames = new Set<string>();
    const hardNames = new Set<string>();
    const inTables: number[] = [];
    const openers: (string | undefined)[] = [];
    // Where the last FROM or USING list scan stopped, and the depth it ran at: a list that starts inside it,
    // at the same depth, would walk the same tokens again to the same end, so it only reads its first item.
    // This (not any one keyword in SQL_LIST_END_WORDS) is what keeps the walk linear: no token is scanned twice.
    let listEnd = 0;
    let listDepth = -1;
    // A dotted name; `..` is an empty part (`db..table`, SQL Server's default schema). A SQL Server temporary table is a name
    // too: `#local` (this session only) and `##global` (every session can read it: refused on a source that restricts objects,
    // since no pattern can say whose it is), written as the two or one `#` and the name right behind them.
    const readName = (start: number): [string, number] | undefined => {
        let first = start;
        let hashes = '';
        if (isPunct(tokens[start], '#')) {
            const second = isPunct(tokens[start + 1], '#') && tokens[start + 1].start === tokens[start].end;
            first = start + (second ? 2 : 1);
            hashes = second ? '##' : '#';
            if (!isName(tokens[first]) || tokens[first].start !== tokens[first - 1].end) return undefined;
            if (second) undetermined = true;
        }
        if (!isName(tokens[first])) return undefined;
        const parts = [hashes + tokens[first].raw];
        // `[##secret]` is the same global temporary table as `##secret`
        if (parts[0].startsWith('##')) undetermined = true;
        let k = first + 1;
        // A name has at most a few parts; a longer chain is not read on, so keywords in it cannot make this quadratic
        while (isPunct(tokens[k], '.') && parts.length < MAX_NAME_PARTS) {
            if (isName(tokens[k + 1])) {
                parts.push(tokens[k + 1].raw);
                k += 2;
            } else if (isPunct(tokens[k + 1], '.')) {
                parts.push('');
                k++;
            } else {
                break;
            }
        }
        return [parts.join('.'), k];
    };
    // Where a table is named but what stands there is no name the walk can read (`FROM ..t`, `INTO .t`, `FROM @tv`: SQL Server reads a
    // name that starts with dots, and a table variable): the objects cannot be told
    const unreadableTarget = (k: number): void => {
        const u = tokens[k];
        if (u?.kind === 'punct' && (u.value === '.' || u.value === '@')) undetermined = true;
    };
    // An alias `[AS] alias` at `k` (a table's, or a derived table's, whose row it names), and a column alias list after it
    // (`AS x(a, b)`: it renames columns, so a mask by column name cannot see which column is which). Returns the index after.
    const readAlias = (k: number): number => {
        let named = false;
        if (tokens[k]?.kind === 'word' && tokens[k].value === 'AS') {
            if (isName(tokens[k + 1])) {
                rowNames.add(asciiLower(tokens[k + 1].raw));
                defined.add(k + 1);
                named = true;
            }
            k += 2;
        } else if (tokens[k]?.kind === 'word' && (aliasHere(k) || (!CLAUSE_WORDS.has(tokens[k].value) && !endsList(k) && !SQL_ALIAS_STOP_WORDS.has(tokens[k].value)))) {
            rowNames.add(asciiLower(tokens[k].raw));
            defined.add(k);
            k++;
            named = true;
        }
        if (named && isPunct(tokens[k], '(')) aliasLists = true;
        return k;
    };
    // A table (with its alias) at `k`; in a FROM or USING list `f(...)` is a function, not a table.
    // Returns the index after it.
    const readTable = (k: number, inList: boolean): number => {
        if (tokens[k]?.kind === 'word' && (tokens[k].value === 'ONLY' || tokens[k].value === 'LATERAL')) k++;
        // A reserved clause word is no table name (`FROM WHERE`, `SELECT apply FROM t`): a table with such a name is written quoted, and where one stands the
        // text is read by no database that way: refused. A clause word this dialect does not reserve IS a name here (`FROM option`).
        if (tokens[k]?.kind === 'word' && (CLAUSE_WORDS.has(tokens[k].value) || LIST_END_WORDS.has(tokens[k].value))) {
            if (aliasOk?.has(tokens[k].value) && !isPunct(tokens[k + 1], '(')) {
                // read below as the table it names
            } else if (!(aliasOk?.has(tokens[k].value) || tsql)) {
                unfollowable(`the clause word ${tokens[k].raw.toUpperCase()} where a table name stands (write a table of that name quoted)`);
                return k;
            } else {
                return k;
            }
        }
        const name = readName(k);
        if (!name) unreadableTarget(k);
        if (name && inList && isPunct(tokens[name[1]], '(') && SQL_TABLE_REFERENCING_FUNCTIONS.has(asciiLower(name[0].split('.').pop()!))) unfollowable(name[0].split('.').pop()!.toUpperCase());
        if (!name || (inList && isPunct(tokens[name[1]], '('))) return k;
        addObject(name[0], k);
        rowNames.add(asciiLower(name[0].split('.').pop()!));
        for (let d = k; d < name[1]; d++) defined.add(d);
        return readAlias(name[1]);
    };
    // An item of a FROM, USING or JOIN list at `k`: a table, a function, a subquery (read by the walk; its alias names a row)
    // or a parenthesised table list (`(a, b)`, `(a)`, `((a JOIN b ON ...))`), whose tables are read like the ones outside.
    // Returns the index after it. A list nested deeper than MAX_TABLE_LIST_LEVELS or one that holds nothing readable cannot be
    // told, so the walk says so (`undetermined`) and the object check refuses the query.
    const readItem = (k: number, inList: boolean, level: number): number => {
        if (tokens[k]?.kind === 'word' && (tokens[k].value === 'ONLY' || tokens[k].value === 'LATERAL')) k++;
        // `{ OJ a LEFT OUTER JOIN b ON ... }` (ODBC escape): a shape this walk does not read
        if (isPunct(tokens[k], '{')) {
            unfollowable('an ODBC escape (`{ OJ ... }`)');
            return k;
        }
        if (!isPunct(tokens[k], '(')) return readTable(k, inList);
        const close = matchOf[k];
        // Never closed, or a `;` inside: the list ends there (the scan that calls this stops at it), and what the parenthesis held was not read
        if (close < 0 || nextSemicolon[k] < close) {
            unfollowable('an unclosed parenthesis in a table list');
            return k;
        }
        if (level >= MAX_TABLE_LIST_LEVELS) {
            undetermined = true;
            return close + 1;
        }
        let inner = k + 1;
        while (isPunct(tokens[inner], '(')) inner++;
        const first = tokens[inner];
        if (first?.kind === 'word' && SQL_SUBQUERY_STARTS.has(first.value)) return readAlias(close + 1);
        if (!first || (first.kind === 'punct' && (first.value === ')' || first.value === ',' || first.value === ';'))) {
            undetermined = true;
            return close + 1;
        }
        // A table list: every item between the parentheses, separated by commas at this level
        let m = k + 1;
        for (;;) {
            m = readItem(m, true, level + 1);
            let comma = -1;
            for (; m < close; m++) {
                if (isPunct(tokens[m], '(')) {
                    if (matchOf[m] < 0) break;
                    m = matchOf[m];
                } else if (isPunct(tokens[m], ',')) {
                    comma = m;
                    break;
                }
            }
            if (comma < 0) break;
            m = comma + 1;
        }
        return readAlias(close + 1);
    };
    // Per parenthesis depth, a JOIN was read and its `ON` or `USING (columns)` has not come yet
    const joinPending: boolean[] = [];
    // The target of a write cannot be told for some statement (an unknown first word, `DROP INDEX name` without its table)
    let undetermined = false;
    // The first word of the statement the walk is in
    let statementFirst: string | undefined;
    const wordAt = (k: number): string | undefined => (tokens[k]?.kind === 'word' ? tokens[k].value : undefined);
    const skipWords = (k: number, words: ReadonlySet<string>): number => {
        for (let n = 0; n < 8; n++) {
            const w = wordAt(k);
            if (w === undefined || !words.has(w)) break;
            k++;
        }
        return k;
    };
    // The index after the parentheses opening at `k` (`TOP (10)`, `VACUUM (FULL)`); `k` when none open there
    const skipParens = (k: number): number => (isPunct(tokens[k], '(') && matchOf[k] >= 0 ? matchOf[k] + 1 : k);
    // A table that a statement writes, locks, grants on or drops: counted as an object like one it reads. -1 when none stands at `k`.
    const addTarget = (k: number): number => {
        const word = wordAt(k);
        if (word !== undefined && (NOT_A_TARGET.has(word) || SQL_STATEMENT_VERBS.has(word) || CLAUSE_WORDS.has(word) || LIST_END_WORDS.has(word))) return -1;
        const name = readName(k);
        if (!name) {
            unreadableTarget(k);
            return -1;
        }
        addObject(name[0], k);
        rowNames.add(asciiLower(name[0].split('.').pop()!));
        for (let d = k; d < name[1]; d++) defined.add(d);
        return name[1];
    };
    // `a, b, c` (TRUNCATE, DROP TABLE, LOCK): every name; the words after one (`RESTART IDENTITY`, `READ`) are skipped up to the comma
    const addTargets = (k: number): boolean => {
        let any = false;
        for (let n = 0; n < 64; n++) {
            const next = addTarget(skipWords(k, SQL_TARGET_MODIFIERS));
            if (next < 0) break;
            any = true;
            k = next;
            for (let m = 0; m < 3 && tokens[k]?.kind === 'word' && !CLAUSE_WORDS.has(tokens[k].value) && !endsList(k); m++) k++;
            if (!isPunct(tokens[k], ',')) break;
            k++;
        }
        return any;
    };
    // Whether `DELETE` is followed by a list of names and then `FROM` (`DELETE t1, t2 FROM t1 JOIN t2 ON ...`)
    const deleteNamesFrom = (k: number): boolean => {
        for (let n = 0; n < 16; n++) {
            const name = isWordAt(k, 'FROM') ? undefined : readName(k);
            if (!name) return false;
            k = name[1];
            if (isWordAt(k, 'FROM')) return true;
            if (!isPunct(tokens[k], ',')) return false;
            k++;
        }
        return false;
    };
    // The tables a statement writes, from the word that starts it (or, for the data statements, anywhere: SQL Server runs a
    // second statement without a `;`)
    const writeTargets = (i: number, start: boolean): void => {
        const value = tokens[i].value;
        const prev = tokens[i - 1];
        // A write whose target cannot be read is refused where it starts a statement, and in a text SQL Server runs (it runs a statement after another with no `;`) anywhere
        const found = (ok: boolean): void => {
            if (!ok && (start || tsql)) undetermined = true;
        };
        switch (value) {
            case 'DELETE':
            case 'INSERT':
            case 'REPLACE':
            case 'MERGE':
            case 'TRUNCATE': {
                // `REPLACE(a, b, c)`; `ON DELETE CASCADE`; `BEFORE INSERT ON t`; `CREATE OR REPLACE VIEW` (an `INSERT OR REPLACE` names its table at the INSERT)
                if (isPunct(tokens[i + 1], '(') || (prev?.kind === 'word' && SQL_ACTION_BEFORE.has(prev.value))) return;
                // `GRANT SELECT, INSERT ON t TO x`: the privileges, no statement
                if (statementFirst === 'GRANT' || statementFirst === 'REVOKE' || statementFirst === 'DENY') return;
                if (value === 'REPLACE' && wordAt(i - 1) === 'OR') return;
                // MySQL and SQL Server `DELETE t1[, t2] FROM t1 JOIN t2 ...`: the names before FROM are tables or aliases of the FROM list, read there
                if (value === 'DELETE' && deleteNamesFrom(i + 1)) return;
                let k = skipWords(i + 1, SQL_TARGET_MODIFIERS);
                if (wordAt(k) === 'TOP') k = skipWords(skipParens(k + 1), SQL_TARGET_MODIFIERS);
                found(value === 'TRUNCATE' ? addTargets(k) : addTarget(k) >= 0);
                return;
            }
            case 'UPDATE': {
                if (prev?.kind === 'word' && SQL_ACTION_BEFORE.has(prev.value)) return;
                if (isPunct(tokens[i + 1], '(')) return;
                // MySQL's `UPDATE a, b SET ...` writes both; SQL Server's `UPDATE TOP (n) t SET ...`
                let k = skipWords(i + 1, SQL_TARGET_MODIFIERS);
                if (wordAt(k) === 'TOP') k = skipWords(skipParens(k + 1), SQL_TARGET_MODIFIERS);
                found(addTargets(k));
                return;
            }
            case 'PARTITION':
                // ALTER TABLE a ATTACH PARTITION secret FOR VALUES ...
                if (wordAt(i - 1) === 'ATTACH' || wordAt(i - 1) === 'DETACH') addTarget(i + 1);
                return;
            case 'COPY':
                if (start && !isPunct(tokens[i + 1], '(')) found(addTarget(i + 1) >= 0);
                return;
            case 'LOCK':
                if (start) found(addTargets(skipWords(i + 1, SQL_TARGET_MODIFIERS)));
                return;
            case 'HANDLER':
                if (start) found(addTarget(i + 1) >= 0);
                return;
            case 'VACUUM':
            case 'ANALYZE':
            case 'CLUSTER':
            case 'REINDEX': {
                if (!start) return;
                let k = i + 1;
                for (let n = 0; n < 6; n++) {
                    const next = skipWords(skipParens(k), SQL_MAINTENANCE_OPTIONS);
                    if (next === k) break;
                    k = next;
                }
                if (value === 'REINDEX' && ['INDEX', 'SCHEMA', 'DATABASE', 'SYSTEM'].includes(wordAt(k) ?? '')) {
                    undetermined = true;
                    return;
                }
                found(addTarget(k) >= 0);
                return;
            }
            case 'GRANT':
            case 'REVOKE':
            case 'DENY': {
                if (!start && !SQL_PRIVILEGE_WORDS.has(wordAt(i + 1) ?? '')) return;
                let on = -1;
                for (let k = i + 1, n = 0; k < tokens.length && n < 64 && !isPunct(tokens[k], ';'); k++, n++) {
                    if (wordAt(k) === 'ON') {
                        on = k;
                        break;
                    }
                }
                const k = on < 0 ? -1 : skipWords(on + 1, new Set(['TABLE']));
                if (k < 0 || SQL_GRANT_NOT_TABLE.has(wordAt(k) ?? '') || isPunct(tokens[k], ':')) {
                    undetermined = true;
                    return;
                }
                if (!addTargets(k)) undetermined = true;
                return;
            }
            case 'RENAME': {
                // ALTER TABLE a RENAME TO b; RENAME TABLE a TO b, c TO d
                if (wordAt(i + 1) === 'TO' || wordAt(i + 1) === 'AS') {
                    addTarget(i + 2);
                    return;
                }
                if (!start) return;
                let k = skipWords(i + 1, new Set(['TABLE']));
                let any = false;
                for (let n = 0; n < 64; n++) {
                    const a = addTarget(k);
                    if (a < 0 || wordAt(a) !== 'TO') break;
                    any = true;
                    const b = addTarget(a + 1);
                    if (b < 0) break;
                    k = b;
                    if (!isPunct(tokens[k], ',')) break;
                    k++;
                }
                found(any);
                return;
            }
            case 'COMMENT': {
                if (!start) return;
                const type = wordAt(i + 2);
                if (wordAt(i + 1) !== 'ON') return found(false);
                if (type === 'COLUMN') {
                    const name = readName(i + 3);
                    const parts = name ? name[0].split('.') : [];
                    if (parts.length < 2) return found(false);
                    objects.push(parts.slice(0, -1).join('.'));
                    return;
                }
                found(['TABLE', 'VIEW', 'MATERIALIZED', 'FOREIGN'].includes(type ?? '') && addTarget(skipWords(i + 2, new Set(['TABLE', 'VIEW', 'MATERIALIZED', 'FOREIGN']))) >= 0);
                return;
            }
            case 'DROP':
            case 'ALTER':
            case 'CREATE': {
                // `SHOW CREATE TABLE t` reads the table t; the other objects it shows (`PROCEDURE`, `EVENT`, ...) are not told
                if (value === 'CREATE' && wordAt(i - 1) === 'SHOW') {
                    if (wordAt(i + 1) === 'TABLE' || wordAt(i + 1) === 'VIEW') addTarget(i + 2);
                    else undetermined = true;
                    return;
                }
                // The first kind of object named within a few words: `CREATE OR REPLACE VIEW`, `CREATE UNIQUE INDEX`, `DROP TABLE IF EXISTS`
                let type: string | undefined;
                let at = -1;
                for (let k = i + 1, n = 0; k < tokens.length && n < 12; k++, n++) {
                    if (isPunct(tokens[k], ';') || isPunct(tokens[k], '(')) break;
                    const w = wordAt(k);
                    if (w !== undefined && SQL_DDL_TYPES.has(w)) {
                        type = w;
                        at = k;
                        break;
                    }
                }
                if (type === 'TABLE' || type === 'VIEW') {
                    found(value === 'DROP' ? addTargets(at + 1) : addTarget(skipWords(at + 1, SQL_TARGET_MODIFIERS)) >= 0);
                } else if (type === 'INDEX') {
                    let on = -1;
                    for (let k = at + 1, n = 0; k < tokens.length && n < 24 && !isPunct(tokens[k], ';'); k++, n++) {
                        if (wordAt(k) === 'ON') {
                            on = k;
                            break;
                        }
                    }
                    found(on >= 0 && addTarget(skipWords(on + 1, SQL_TARGET_MODIFIERS)) >= 0);
                } else {
                    found(false);
                }
                return;
            }
            default:
        }
    };
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (isPunct(t, '(')) {
            openers.push(tokens[i - 1]?.kind === 'word' ? tokens[i - 1].value : undefined);
            joinPending[depthAt[i] + 1] = false;
            continue;
        }
        if (isPunct(t, ';')) {
            joinPending.length = 0;
            continue;
        }
        if (isPunct(t, ')')) {
            openers.pop();
            continue;
        }
        // A function that takes a TABLE as its argument (SQL Server `CONTAINSTABLE(secret, ...)`): the walk does not read its argument as a table
        if (isName(t) && isPunct(tokens[i + 1], '(') && !isPunct(tokens[i - 1], '.') && SQL_TABLE_REFERENCING_FUNCTIONS.has(asciiLower(t.raw))) unfollowable(t.raw.toUpperCase());
        if (t.kind !== 'word') continue;
        const statementStart = i === 0 || isPunct(tokens[i - 1], ';');
        if (statementStart) statementFirst = t.value;
        if (statementStart && !SQL_KNOWN_STATEMENT_WORDS.has(t.value)) undetermined = true;
        writeTargets(i, statementStart);
        // `TRUNCATE a CASCADE`, `DROP TABLE a CASCADE` reach the tables that depend on a: no pattern can tell which
        if (t.value === 'CASCADE' && SQL_CASCADE_STATEMENTS.has(statementFirst ?? '') && !(tokens[i - 1]?.kind === 'word' && SQL_ACTION_BEFORE_CASCADE.has(tokens[i - 1].value))) undetermined = true;
        if (statementStart && (t.value === 'DESCRIBE' || t.value === 'DESC' || t.value === 'EXPLAIN')) {
            const next = tokens[i + 1];
            if (isName(next) && !(next.kind === 'word' && SQL_EXPLAIN_WORDS.has(next.value))) readTable(i + 1, false);
            continue;
        }
        if (t.value === 'FROM' || t.value === 'USING') {
            if (t.value === 'FROM' && SQL_FROM_FUNCTIONS.has(openers[openers.length - 1] ?? '')) continue;
            // REVOKE ... FROM <grantee>: a role, no table
            if (t.value === 'FROM' && (statementFirst === 'REVOKE' || statementFirst === 'DENY')) continue;
            // SQLite reads `FROM 'secret'` as the table secret, and a string is no token of this walk: no table can be told
            if (t.stringNext && t.value === 'FROM') undetermined = true;
            // `JOIN b USING (id)`: the columns of a join, no table list (a USING without a JOIN before it, `DELETE ... USING a, b` or
            // `MERGE ... USING s`, names tables)
            if (t.value === 'USING' && joinPending[depthAt[i]]) {
                joinPending[depthAt[i]] = false;
                continue;
            }
            // Every item of the list: a table, a subquery or a function, up to the next `,` at this depth
            let k = i + 1;
            if (i < listEnd && depthAt[i] === listDepth) {
                readItem(k, true, 0);
                continue;
            }
            for (;;) {
                k = readItem(k, true, 0);
                let next = -1;
                for (; k < tokens.length; k++) {
                    const u = tokens[k];
                    if (isPunct(u, '(')) {
                        // Skip the parentheses; a `;` inside them (or no closing one) ends the list
                        if (matchOf[k] < 0 || nextSemicolon[k] < matchOf[k]) break;
                        k = matchOf[k];
                    } else if (isPunct(u, ')') || isPunct(u, ';')) break;
                    else if (isPunct(u, ',')) {
                        if (u.stringNext) undetermined = true;
                        next = k + 1;
                        break;
                    } else if (endsList(k)) {
                        // SQL Server: `FROM t FOR SYSTEM_TIME ALL, secret` goes on after the temporal clause
                        if (u.value === 'FOR' && isWordAt(k + 1, 'SYSTEM_TIME')) continue;
                        // A clause word straight before a `,` (no literal: `LIMIT 5, 10`) is an alias this reading reserves but another version or dialect may not
                        // (`FROM a option, secret`): the list goes on, so no table after it is missed
                        if (isPunct(tokens[k + 1], ',') && !u.literalNext) continue;
                        break;
                    }
                }
                if (next < 0) break;
                k = next;
            }
            listEnd = k;
            listDepth = depthAt[i];
            continue;
        }
        // `x IN users`, `x NOT IN main."users"` (SQLite): `IN` followed by a name that is no list reads that TABLE. A string (`IN 'users'`) is read as a table name
        // too and cannot be told here. Other databases have no such form; the words that follow `IN` there (`IN BOOLEAN MODE`, `IN SHARE MODE`) are no table.
        if (t.value === 'IN' && statementFirst !== 'SHOW' && !isPunct(tokens[i - 1], '.')) {
            const next = tokens[i + 1];
            if (t.stringNext) {
                unfollowable('`IN` followed by a string (SQLite reads it as a table name)');
            } else if (isName(next) && !(next.kind === 'word' && SQL_IN_NOT_A_TABLE.has(next.value)) && !isPunct(tokens[i + 2], '(')) {
                if (addTarget(i + 1) >= 0) inTables.push(i);
            }
            continue;
        }
        // `SHOW COLUMNS IN users` names a table as `FROM` does
        if (t.value === 'IN' && statementFirst === 'SHOW' && ['COLUMNS', 'FIELDS', 'INDEX', 'INDEXES', 'KEYS'].includes(wordAt(i - 1) ?? '')) {
            readTable(i + 1, false);
            continue;
        }
        // UPDATE is read by writeTargets (its modifiers, `FOR UPDATE`); `DROP TABLE IF EXISTS x` names x
        if (t.value === 'UPDATE') continue;
        // A foreign key reads the table it references to check its rows
        if (t.value === 'REFERENCES') {
            readTable(i + 1, false);
            continue;
        }
        if (t.value === 'ON' && joinPending[depthAt[i]]) {
            joinPending[depthAt[i]] = false;
            continue;
        }
        // `SELECT STRAIGHT_JOIN a`, `SELECT apply FROM t`: a select modifier and a column, no join
        if (t.value === 'STRAIGHT_JOIN' && SQL_SELECT_MODIFIERS.has(wordAt(i - 1) ?? '')) continue;
        if (t.value === 'APPLY' && !(wordAt(i - 1) === 'CROSS' || wordAt(i - 1) === 'OUTER')) continue;
        if (t.value === 'JOIN' || t.value === 'STRAIGHT_JOIN') joinPending[depthAt[i]] = true;
        if (t.value === 'JOIN' || t.value === 'STRAIGHT_JOIN' || t.value === 'APPLY') {
            if (t.stringNext) undetermined = true;
            readItem(i + 1, true, 0);
            continue;
        }
        // SHOW TABLE STATUS: `TABLE` there is no table keyword
        if (t.value === 'TABLE' && statementFirst === 'SHOW') continue;
        if (SQL_OBJECT_KEYWORDS.has(t.value)) readTable(t.value === 'TABLE' ? skipWords(i + 1, SQL_TARGET_MODIFIERS) : i + 1, false);
    }
    const soft = new Set([...softNames].filter((n) => !hardNames.has(n)));
    return { objects: [...new Set(objects)], rowNames, defined, undetermined, aliasLists, soft, inTables, construct };
}
