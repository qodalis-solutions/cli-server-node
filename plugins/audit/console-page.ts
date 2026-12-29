import { QdConsoleModuleInfo, QdConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/server-abstractions';

/** The Qodalis Console's Audit page: `@qodalis/console-module-audit`, served at `/qd/modules/audit`. */
export const AUDIT_CONSOLE_MODULE: QdConsoleModuleInfo = {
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
 * `@qodalis/console-module-audit`. `false` or no build leaves it out.
 */
export function auditConsolePage(dir?: string | false): QdConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-audit', require), AUDIT_CONSOLE_MODULE);
}
