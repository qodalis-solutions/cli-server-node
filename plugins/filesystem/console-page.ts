import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';

/** The Qodalis Console's Filesystem page: `@qodalis/console-module-filesystem`, served at `/qcli/modules/filesystem`. */
export const FILESYSTEM_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'filesystem',
    title: 'Filesystem',
    titles: {
        es: 'Archivos',
        fr: 'Fichiers',
        de: 'Dateien',
        pt: 'Arquivos',
        it: 'File',
        ja: 'ファイル',
        ko: '파일',
        zh: '文件',
        ru: 'Файлы',
        ro: 'Fișiere',
    },
    icon: '📁',
    group: 'data',
    order: 10,
    permission: 'files:read',
};

/**
 * The page from its build: `dir`, else the copy next to the package (`npm run copy-console`), else the installed
 * `@qodalis/console-module-filesystem` (or its old name `@qodalis/cli-dashboard-module-filesystem`). `false` or no build leaves it out.
 */
export function filesystemConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-filesystem', require), FILESYSTEM_CONSOLE_MODULE);
}

// Deprecated names (the admin UI was the "dashboard" before it became the Qodalis Console)

/** @deprecated Use {@link FILESYSTEM_CONSOLE_MODULE}. */
export const FILESYSTEM_DASHBOARD_MODULE = FILESYSTEM_CONSOLE_MODULE;
/** @deprecated Use {@link filesystemConsolePage}. */
export const filesystemDashboardPage = filesystemConsolePage;
