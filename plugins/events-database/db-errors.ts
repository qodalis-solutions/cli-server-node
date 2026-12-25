export { isUniqueViolation } from '@qodalis/cli-server-plugin-databases';

/** A deadlock or serialization failure: the database rolled the transaction back and it may be run again. */
export function isDeadlock(err: unknown): boolean {
    const e = err as { code?: unknown; errno?: unknown; number?: unknown; originalError?: { number?: unknown } } | null;
    if (!e || typeof e !== 'object') return false;
    return e.code === '40P01' || e.code === '40001' || e.code === 'ER_LOCK_DEADLOCK' || e.errno === 1213 || e.number === 1205 || e.originalError?.number === 1205;
}
