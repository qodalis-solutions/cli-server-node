/** The `@name` parameters a SQL text uses (outside quotes, quoted identifiers and comments; `@@` variables are not parameters). */
export function sqlParameterNames(sql: string): string[] {
    const names = new Set<string>();
    const n = sql.length;
    let i = 0;
    while (i < n) {
        const c = sql[i];
        const next = sql[i + 1];
        if (c === '-' && next === '-') {
            while (i < n && sql[i] !== '\n') i++;
        } else if (c === '/' && next === '*') {
            const end = sql.indexOf('*/', i + 2);
            i = end < 0 ? n : end + 2;
        } else if (c === "'" || c === '"' || c === '`') {
            i++;
            while (i < n) {
                if (sql[i] === c) {
                    if (sql[i + 1] === c) i += 2;
                    else break;
                } else if (sql[i] === '\\' && c !== '"' && c !== '`') i += 2;
                else i++;
            }
            i++;
        } else if (c === '[') {
            const end = sql.indexOf(']', i + 1);
            i = end < 0 ? n : end + 1;
        } else if (c === '$' && /^\$[A-Za-z_]*\$/.test(sql.slice(i, i + 40))) {
            const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 40))![0];
            const end = sql.indexOf(tag, i + tag.length);
            i = end < 0 ? n : end + tag.length;
        } else if (c === '@') {
            if (next === '@') {
                i += 2;
                while (i < n && /[A-Za-z0-9_]/.test(sql[i])) i++;
            } else {
                let j = i + 1;
                while (j < n && /[A-Za-z0-9_]/.test(sql[j])) j++;
                if (j > i + 1 && /[A-Za-z_]/.test(sql[i + 1])) names.add(sql.slice(i + 1, j));
                i = j;
            }
        } else i++;
    }
    return [...names];
}
