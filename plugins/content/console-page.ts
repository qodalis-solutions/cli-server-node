import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';
import { ContentPermissions } from './model';

/** Where the Console loads the content page from (outside the API, so its `import()` needs no token). */
export const CONTENT_CONSOLE_PREFIX = '/qcli/content';

/** The Qodalis Console's Content page (`@qodalis/console-module-content`): articles, sources, comments, settings. */
export const CONTENT_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'content',
    title: 'Content',
    titles: {
        es: 'Contenido',
        fr: 'Contenu',
        de: 'Inhalte',
        pt: 'Conteúdo',
        it: 'Contenuti',
        ja: 'コンテンツ',
        ko: '콘텐츠',
        zh: '内容',
        ru: 'Контент',
        ro: 'Conținut',
    },
    icon: '📰',
    group: 'content',
    order: 10,
    permission: ContentPermissions.Read,
};

/**
 * The page from its build: `dir`, else the copy next to the plugin (`npm run copy-console`), else the installed
 * `@qodalis/console-module-content`. `false` or no build leaves it out.
 */
export function contentConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-content', require), CONTENT_CONSOLE_MODULE, CONTENT_CONSOLE_PREFIX);
}
