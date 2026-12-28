import type { CliSecretStatus } from '@qodalis/cli-server-abstractions';

export const DAY_MS = 86_400_000;
export const DEFAULT_DUE_SOON_DAYS = 14;

export interface SecretDates {
    /** The check time (ms since the epoch). */
    now: number;
    rotatedAt: string;
    expiresAt?: string;
    rotateEveryDays?: number;
    dueSoonDays: number;
}

/** The state of a secret against its dates (spec 1b.3, fixture `secretStatus`). */
export function secretStatusOf(d: SecretDates): { status: CliSecretStatus; rotationDueAt?: string } {
    const due = d.rotateEveryDays ? Date.parse(d.rotatedAt) + d.rotateEveryDays * DAY_MS : undefined;
    const expires = d.expiresAt ? Date.parse(d.expiresAt) : undefined;
    const window = d.dueSoonDays * DAY_MS;
    let status: CliSecretStatus = 'ok';
    if (expires !== undefined && !Number.isNaN(expires) && d.now >= expires) status = 'expired';
    else if (due !== undefined && d.now >= due) status = 'overdue';
    else if ((expires !== undefined && !Number.isNaN(expires) && expires - d.now <= window) || (due !== undefined && due - d.now <= window)) status = 'due_soon';
    return { status, ...(due !== undefined ? { rotationDueAt: new Date(due).toISOString() } : {}) };
}
