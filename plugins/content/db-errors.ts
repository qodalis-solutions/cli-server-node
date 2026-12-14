/** True for the error a database raises when a unique or primary key is violated (PostgreSQL, MySQL, SQL Server, SQLite). */
/** A deadlock or serialization failure: the database rolled the transaction back and it may be run again. */
export function isDeadlock(err: unknown): boolean {
    const e = err as { code?: unknown; errno?: unknown; number?: unknown; originalError?: { number?: unknown } } | null;
    if (!e || typeof e !== 'object') return false;
    return e.code === '40P01' || e.code === '40001' || e.code === 'ER_LOCK_DEADLOCK' || e.errno === 1213 || e.number === 1205 || e.originalError?.number === 1205;
}

export function isUniqueViolation(err: unknown): boolean {
    const e = err as { code?: unknown; errno?: unknown; number?: unknown; message?: unknown; originalError?: { number?: unknown } } | null;
    if (!e || typeof e !== 'object') return false;
    const code = String(e.code ?? '');
    if (code === '23505') return true; // PostgreSQL unique_violation
    if (code === 'ER_DUP_ENTRY' || e.errno === 1062) return true; // MySQL
    if (code.startsWith('SQLITE_CONSTRAINT') && /UNIQUE|PRIMARYKEY|PRIMARY KEY/i.test(`${code} ${String(e.message ?? '')}`)) return true; // SQLite
    const n = Number(e.number ?? e.originalError?.number);
    return n === 2627 || n === 2601; // SQL Server
}
