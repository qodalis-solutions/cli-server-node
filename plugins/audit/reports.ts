/** The report the audit plugin ships ("Actions per user and day"), added to the reports plugin when it is installed. */
import type { ICliAuditStore } from '@qodalis/cli-server-abstractions';

/** The part of the reports plugin's `ICliReports` used here. */
export interface ShippedReports {
    add(definition: Record<string, unknown>): void;
    addDataSource(id: string, handler: (params: Record<string, any>) => Promise<{ columns: string[]; rows: unknown[][] }>): void;
}

const MAX_ENTRIES = 100_000;

export function registerAuditReports(reports: ShippedReports, store: Pick<ICliAuditStore, 'getEntries'>): void {
    reports.addDataSource('audit.actions-per-user', async (params) => {
        const range = params.range as { from: string; to: string } | null | undefined;
        const entries = await store.getEntries({ ...(range ? { from: new Date(range.from), to: new Date(range.to) } : {}), limit: MAX_ENTRIES });
        const counts = new Map<string, number>();
        for (const e of entries) {
            const key = `${new Date(e.timestamp).toISOString().slice(0, 10)}\u0000${e.actor ?? e.username ?? ''}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        const rows = [...counts].map(([k, n]) => [...k.split('\u0000'), n]).sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1])));
        return { columns: ['day', 'user', 'actions'], rows };
    });
    reports.add({
        id: 'audit.actions-per-user',
        title: 'Actions per user and day',
        description: 'What each user did, per day, from the audit log',
        category: 'Audit',
        icon: '📋',
        requiredPermission: 'audit:read',
        parameters: [{ key: 'range', label: 'Range', type: 'dateRange', default: 'last-30-days' }],
        datasets: [{ id: 'actions', source: { provider: 'code', source: 'audit.actions-per-user' }, columns: [{ key: 'day', type: 'date', label: 'Day' }, { key: 'user', type: 'string', label: 'User' }, { key: 'actions', type: 'integer', label: 'Actions' }] }],
        blocks: [
            { id: 'total', type: 'stat', dataset: 'actions', value: 'actions', aggregate: 'sum', label: 'Actions', width: 4 },
            { id: 'by-day', type: 'chart', dataset: 'actions', title: 'Actions per day', chart: { kind: 'bar', x: 'day', bucket: 'day', stacked: true, splitBy: 'user', series: [{ column: 'actions', aggregate: 'sum', label: 'Actions' }] } },
            { id: 'table', type: 'table', dataset: 'actions', sort: { column: 'day', desc: true } },
        ],
    });
}
