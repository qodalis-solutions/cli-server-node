/** The report the users plugin ships ("Sign-ups per week"), added to the reports plugin when it is installed. */
import type { ICliUserStore } from './stores/interfaces';

/** The part of the reports plugin's `ICliReports` used here. */
export interface ShippedReports {
    add(definition: Record<string, unknown>): void;
    addDataSource(id: string, handler: (params: Record<string, any>) => Promise<{ columns: string[]; rows: unknown[][] }>): void;
}

export function registerUsersReports(reports: ShippedReports, users: Pick<ICliUserStore, 'getUsers'>): void {
    reports.addDataSource('users.signups', async (params) => {
        const range = params.range as { from: string; to: string } | null | undefined;
        const from = range ? Date.parse(range.from) : -Infinity;
        const to = range ? Date.parse(range.to) : Infinity;
        const counts = new Map<string, number>();
        for (const u of await users.getUsers()) {
            if (u.createdAt < from || u.createdAt >= to) continue;
            const day = new Date(u.createdAt).toISOString().slice(0, 10);
            counts.set(day, (counts.get(day) ?? 0) + 1);
        }
        return { columns: ['day', 'signups'], rows: [...counts].sort((a, b) => a[0].localeCompare(b[0])) };
    });
    reports.add({
        id: 'users.signups-per-week',
        title: 'Sign-ups per week',
        description: 'New users per week (weeks start on Monday)',
        category: 'Users',
        icon: '👥',
        requiredPermission: 'users:read',
        parameters: [{ key: 'range', label: 'Range', type: 'dateRange', default: 'last-90-days' }],
        datasets: [{ id: 'signups', source: { provider: 'code', source: 'users.signups' }, columns: [{ key: 'day', type: 'date', label: 'Day' }, { key: 'signups', type: 'integer', label: 'Sign-ups' }] }],
        blocks: [
            { id: 'total', type: 'stat', dataset: 'signups', value: 'signups', aggregate: 'sum', label: 'Sign-ups', width: 4, compare: 'previous-period' },
            { id: 'by-week', type: 'chart', dataset: 'signups', title: 'Sign-ups per week', chart: { kind: 'bar', x: 'day', bucket: 'week', series: [{ column: 'signups', aggregate: 'sum', label: 'Sign-ups' }] } },
        ],
    });
}
