/** Token budgets (spec section 4.1): what a call bills and the UTC day and month a budget counts over. */
import { billableTokens } from './model';

export { billableTokens };

/** The UTC calendar day that contains `now`: `from` is its first instant, `to` the first instant of the next day (exclusive). */
export function utcDayRange(now: Date): { from: Date; to: Date } {
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth();
    const d = now.getUTCDate();
    return { from: new Date(Date.UTC(y, m, d)), to: new Date(Date.UTC(y, m, d + 1)) };
}

/** The UTC calendar month that contains `now`. */
export function utcMonthRange(now: Date): { from: Date; to: Date } {
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth();
    return { from: new Date(Date.UTC(y, m, 1)), to: new Date(Date.UTC(y, m + 1, 1)) };
}
