import { QdConsoleModuleInfo, QdConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/server-abstractions';

/** The Qodalis Console's Filesystem page: `@qodalis/console-module-filesystem`, served at `/qd/modules/filesystem`. */
export const FILESYSTEM_CONSOLE_MODULE: QdConsoleModuleInfo = {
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
 * `@qodalis/console-module-filesystem`. `false` or no build leaves it out.
 */
export function filesystemConsolePage(dir?: string | false): QdConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-filesystem', require), FILESYSTEM_CONSOLE_MODULE);
}
