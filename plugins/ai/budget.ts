/** Token budgets (spec section 4.1): what a call bills and the UTC day and month a budget counts over. */
import { billableTokens } from './model';
import { SENTENCES } from './sentences';
import type { AiStore } from './store';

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

/** The budget that is used up (the person's day first, then the server's month): its code and what the person is told; undefined when there is room. */
export async function budgetProblem(
    deps: { store: AiStore; settings: () => { dailyTokensPerUser: number; monthlyTokens: number }; now: () => Date },
    userId: string,
    usedToday?: number,
): Promise<{ code: string; message: string } | undefined> {
    const settings = deps.settings();
    if (settings.dailyTokensPerUser > 0) {
        const used = usedToday ?? (await usedTodayBy(deps.store, deps.now(), userId));
        if (used >= settings.dailyTokensPerUser) return { code: 'budget_user', message: SENTENCES.budgetUser };
    }
    if (settings.monthlyTokens > 0) {
        const month = utcMonthRange(deps.now());
        if ((await deps.store.usage.sumBillable(undefined, month.from.toISOString(), month.to.toISOString())) >= settings.monthlyTokens) return { code: 'budget_server', message: SENTENCES.budgetServer };
    }
    return undefined;
}

/** Billable tokens a person used in the UTC day of `now`. */
export async function usedTodayBy(store: AiStore, now: Date, userId: string): Promise<number> {
    const day = utcDayRange(now);
    return store.usage.sumBillable(userId, day.from.toISOString(), day.to.toISOString());
}
