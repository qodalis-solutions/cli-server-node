import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';

/** The Qodalis Console's Audit page: `@qodalis/console-module-audit`, served at `/qcli/modules/audit`. */
export const AUDIT_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'audit',
    title: 'Audit',
    titles: {
        es: 'Auditoría',
        fr: 'Audit',
        de: 'Audit',
        pt: 'Auditoria',
        it: 'Audit',
        ja: '監査',
        ko: '감사',
        zh: '审计',
        ru: 'Аудит',
        ro: 'Audit',
    },
    icon: '🛡',
    group: 'operations',
    order: 30,
    permission: 'audit:read',
    search: '/?q=',
};

/**
 * The page from its build: `dir`, else the copy next to the package (`npm run copy-console`), else the installed
 * `@qodalis/console-module-audit` (or its old name `@qodalis/cli-dashboard-module-audit`). `false` or no build leaves it out.
 */
export function auditConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-audit', require), AUDIT_CONSOLE_MODULE);
}

// Deprecated names (the admin UI was the "dashboard" before it became the Qodalis Console)

/** @deprecated Use {@link AUDIT_CONSOLE_MODULE}. */
export const AUDIT_DASHBOARD_MODULE = AUDIT_CONSOLE_MODULE;
/** @deprecated Use {@link auditConsolePage}. */
export const auditDashboardPage = auditConsolePage;
