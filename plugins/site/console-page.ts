import { QdConsoleModuleInfo, QdConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/server-abstractions';
import { SitePermissions } from './model';

/** Where the Console loads the site page from (outside the API, so its `import()` needs no token). */
export const SITE_CONSOLE_PREFIX = '/qd/modules/site';

/** The Qodalis Console's Site page (`@qodalis/console-module-site`): sites, pages and the block editor, menus, media, forms, theme, versions, redirects. */
export const SITE_CONSOLE_MODULE: QdConsoleModuleInfo = {
    id: 'site',
    title: 'Site',
    titles: {
        es: 'Sitio',
        fr: 'Site',
        de: 'Website',
        pt: 'Site',
        it: 'Sito',
        ja: 'サイト',
        ko: '사이트',
        zh: '网站',
        ru: 'Сайт',
        ro: 'Site',
    },
    icon: '🌐',
    group: 'content',
    order: 20,
    permission: SitePermissions.Read,
};

/** The page from its build: `dir`, else the copy next to the plugin (`npm run copy-console`), else the installed `@qodalis/console-module-site`. `false` or no build leaves it out. */
export function siteConsolePage(dir?: string | false): QdConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-site', require), SITE_CONSOLE_MODULE, SITE_CONSOLE_PREFIX);
}
