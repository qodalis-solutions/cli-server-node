/**
 * The paging of every list endpoint: `page` (a whole number, 1 or more) and `size` (1 to 100, default 20); anything else is
 * a {@link PagingError} (a 400 with the field). Endpoints that existed before paging keep their answer when called without
 * `page` (see {@link readPaging}); a paged answer is `{ items, total }`.
 */
export class PagingError extends Error {
    readonly status = 400;
    constructor(
        message: string,
        readonly field: string,
    ) {
        super(message);
        this.name = 'PagingError';
    }
}

export interface PageRequest {
    page: number;
    size: number;
    skip: number;
}

const whole = (raw: unknown, name: string, min: number, max: number): number => {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < min || n > max) throw new PagingError(`${name} must be a whole number from ${min} to ${max}`, name);
    return n;
};

/** The paging of a request that must page (a new endpoint): `page` defaults to 1, `size` to 20. */
export function pagingOf(query: Record<string, unknown>): PageRequest {
    const page = query.page === undefined || query.page === '' ? 1 : whole(query.page, 'page', 1, 1_000_000);
    const size = query.size === undefined || query.size === '' ? 20 : whole(query.size, 'size', 1, 100);
    return { page, size, skip: (page - 1) * size };
}

/** The paging of a request to an endpoint that existed before paging: `undefined` without `page` (answer as before). */
export function readPaging(query: Record<string, unknown>): PageRequest | undefined {
    if (query.page === undefined || query.page === '') {
        // A size alone is still checked, so a typo does not pass silently
        if (query.size !== undefined && query.size !== '') whole(query.size, 'size', 1, 100);
        return undefined;
    }
    return pagingOf(query);
}

/** A page of a list already in memory (after its filters and order). */
export function pageOf<T>(all: readonly T[], paging: PageRequest): { items: T[]; total: number } {
    return { items: all.slice(paging.skip, paging.skip + paging.size), total: all.length };
}

/** Case-insensitive text filter helper: true when `q` is empty or any of the values contains it. */
export function matchesText(q: unknown, ...values: Array<string | null | undefined>): boolean {
    if (typeof q !== 'string' || q.trim() === '') return true;
    const needle = q.trim().toLowerCase();
    return values.some((v) => typeof v === 'string' && v.toLowerCase().includes(needle));
}

/** Answers a {@link PagingError} as `400 { error, field }`; false (nothing sent) for any other error. */
export function sendPagingError(err: unknown, res: { status(code: number): { json(body: unknown): unknown } }): boolean {
    if (!(err instanceof PagingError)) return false;
    res.status(400).json({ error: err.message, field: err.field });
    return true;
}
