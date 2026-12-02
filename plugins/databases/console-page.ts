import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';
import { DatabasesPermissions } from './controller';

/** Where the Console loads the databases page from (outside the API, so its `import()` needs no token). */
export const DATABASES_CONSOLE_PREFIX = '/qcli/databases';

/** The Qodalis Console's Databases page and its Overview cards (`@qodalis/console-module-databases`). */
export const DATABASES_CONSOLE_MODULE: CliConsoleModuleInfo = {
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
 * `@qodalis/console-module-databases` (or its old name `@qodalis/cli-dashboard-module-databases`). `false` or no build leaves it out.
 */
export function databasesConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(
        dir,
        () => findConsoleModule(__dirname, '@qodalis/console-module-databases', require),
        DATABASES_CONSOLE_MODULE,
        DATABASES_CONSOLE_PREFIX,
    );
}

// Deprecated names (the admin UI was the "dashboard" before it became the Qodalis Console)

/** @deprecated Use {@link DATABASES_CONSOLE_MODULE}. */
export const DATABASES_DASHBOARD_MODULE = DATABASES_CONSOLE_MODULE;
/** @deprecated Use {@link databasesConsolePage}. */
export const databasesDashboardPage = databasesConsolePage;
/** @deprecated Use {@link DATABASES_CONSOLE_PREFIX}. */
export const DATABASES_DASHBOARD_PREFIX = DATABASES_CONSOLE_PREFIX;
