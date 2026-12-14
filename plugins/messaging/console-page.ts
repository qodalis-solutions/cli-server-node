import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';
import { MessagingPermissions } from './model';

/** Where the Console loads the messaging page from (outside the API, so its `import()` needs no token). */
export const MESSAGING_CONSOLE_PREFIX = '/qcli/messaging';

/** The Qodalis Console's Messaging page (`@qodalis/console-module-messaging`): log, templates, providers, suppressions, capture inbox, stats. */
export const MESSAGING_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'messaging',
    title: 'Messaging',
    titles: {
        es: 'Mensajería',
        fr: 'Messagerie',
        de: 'Nachrichten',
        pt: 'Mensagens',
        it: 'Messaggistica',
        ja: 'メッセージング',
        ko: '메시징',
        zh: '消息',
        ru: 'Сообщения',
        ro: 'Mesagerie',
    },
    icon: '✉️',
    group: 'system',
    order: 40,
    permission: MessagingPermissions.Read,
};

/**
 * The page from its build: `dir`, else the copy next to the plugin (`npm run copy-console`), else the installed
 * `@qodalis/console-module-messaging`. `false` or no build leaves it out.
 */
export function messagingConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-messaging', require), MESSAGING_CONSOLE_MODULE, MESSAGING_CONSOLE_PREFIX);
}
