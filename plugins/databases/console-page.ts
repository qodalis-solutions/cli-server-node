import { QdConsoleModuleInfo, QdConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/server-abstractions';
import { DatabasesPermissions } from './controller';

/** Where the Console loads the databases page from (outside the API, so its `import()` needs no token). */
export const DATABASES_CONSOLE_PREFIX = '/qd/databases';

/** The Qodalis Console's Databases page and its Overview cards (`@qodalis/console-module-databases`). */
export const DATABASES_CONSOLE_MODULE: QdConsoleModuleInfo = {
    id: 'databases',
    title: 'Databases',
    titles: {
        es: 'Bases de datos',
        fr: 'Bases de données',
        de: 'Datenbanken',
        pt: 'Bancos de dados',
        it: 'Database',
        ja: 'データベース',
        ko: '데이터베이스',
        zh: '数据库',
        ru: 'Базы данных',
        ro: 'Baze de date',
    },
    icon: '🗄️',
    group: 'data',
    order: 20,
    permission: DatabasesPermissions.Read,
    widgets: ['overview'],
};

/**
 * The page from its build: `dir`, else the copy next to the plugin (`npm run copy-console`), else the installed
 * `@qodalis/console-module-databases`. `false` or no build leaves it out.
 */
export function databasesConsolePage(dir?: string | false): QdConsoleModulePage | undefined {
    return resolveConsoleModulePage(
        dir,
        () => findConsoleModule(__dirname, '@qodalis/console-module-databases', require),
        DATABASES_CONSOLE_MODULE,
        DATABASES_CONSOLE_PREFIX,
    );
}
