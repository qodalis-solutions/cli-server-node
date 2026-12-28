import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import { ReportsPermissions, type ReportsCaller } from './records';
import type { ReportsService } from './service';

/** `reports` (the reports the caller may see, by id, the title as label) and `reports.formats` (the formats the server makes: csv, xlsx, pdf...), for `reports:read`. */
export function createReportsChoices(service: () => ReportsService): CliChoiceRegistration[] {
    return [
        {
            id: 'reports',
            permission: ReportsPermissions.Read,
            provider: async ({ q, caller }) => {
                const as: ReportsCaller = { name: caller?.caller?.userName, userId: caller?.caller?.userId, signedIn: !!caller?.caller, can: (p) => caller?.hasPermission(p) ?? true, explorer: {} };
                const page = await service().listReports({ size: 50, page: 1, ...(q?.trim() ? { q: q.trim() } : {}) }, as);
                return page.items.map((r) => ({ value: r.id, label: r.title || r.id, description: r.id, ...(r.category ? { group: r.category } : {}) }));
            },
        },
        {
            id: 'reports.formats',
            permission: ReportsPermissions.Read,
            provider: () => {
                const caps = service().capabilities().reports as { formats: Array<{ format: string; title: string }>; queuedFormats: string[] };
                return [
                    ...caps.formats.map((f) => ({ value: f.format, label: f.title || f.format })),
                    ...caps.queuedFormats.map((f) => ({ value: f, label: f, badge: 'worker' })),
                ];
            },
        },
    ];
}
