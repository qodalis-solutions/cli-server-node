/**
 * The paging rule of the list endpoints, kept here (a copy of the helpers of `@qodalis/cli-server-abstractions`) so this
 * package also runs with an older abstractions package installed: `page` ≥ 1 and `size` 1..100 (default 20), else 400
 * `{ error, field }`; the answer is `{ items, total }`.
 */
export class PagingError extends Error {
    constructor(
        message: string,
        readonly field: string,
    ) {
        super(message);
    }
}

export interface PageRequest {
    page: number;
    size: number;
    skip: number;
}

const whole = (raw: unknown, name: string, max: number): number => {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > max) throw new PagingError(`${name} must be a whole number from 1 to ${max}`, name);
    return n;
};

/** The paging of a request: undefined without `page` (the answer as before); a lone bad `size` is still refused. */
export function readPaging(query: Record<string, unknown>): PageRequest | undefined {
    const has = (v: unknown) => v !== undefined && v !== '';
    if (!has(query.page)) {
        if (has(query.size)) whole(query.size, 'size', 100);
        return undefined;
    }
    const page = whole(query.page, 'page', 1_000_000);
    const size = has(query.size) ? whole(query.size, 'size', 100) : 20;
    return { page, size, skip: (page - 1) * size };
}

export function pageOf<T>(all: readonly T[], paging: PageRequest): { items: T[]; total: number } {
    return { items: all.slice(paging.skip, paging.skip + paging.size), total: all.length };
}

/** Case-insensitive: true when `q` is empty or any value contains it. */
export function matchesText(q: unknown, ...values: Array<string | null | undefined>): boolean {
    if (typeof q !== 'string' || q.trim() === '') return true;
    const needle = q.trim().toLowerCase();
    return values.some((v) => typeof v === 'string' && v.toLowerCase().includes(needle));
}

/** Answers a {@link PagingError} as `400 { error, field }`; false for any other error. */
export function sendPagingError(err: unknown, res: { status(code: number): { json(body: unknown): unknown } }): boolean {
    if (!(err instanceof PagingError)) return false;
    res.status(400).json({ error: err.message, field: err.field });
    return true;
}
