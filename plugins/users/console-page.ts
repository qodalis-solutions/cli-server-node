import { CliConsoleModuleInfo, CliConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/cli-server-abstractions';

/** The Qodalis Console's API tokens page (every user sees their own tokens): `@qodalis/console-module-tokens`, served at `/qcli/modules/tokens`. */
export const TOKENS_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'tokens',
    title: 'API tokens',
    titles: {
        es: 'Tokens de API',
        fr: 'Jetons d’API',
        de: 'API-Tokens',
        pt: 'Tokens de API',
        it: 'Token API',
        ja: 'API トークン',
        ko: 'API 토큰',
        zh: 'API 令牌',
        ru: 'API-токены',
        ro: 'Tokenuri API',
    },
    icon: '🔑',
    group: 'access',
    order: 10,
};

/** The Qodalis Console's Users page (users, groups, sessions): `@qodalis/console-module-users`, served at `/qcli/modules/users`. */
export const USERS_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'users',
    title: 'Users',
    titles: {
        de: 'Benutzer',
        es: 'Usuarios',
        fr: 'Utilisateurs',
        it: 'Utenti',
        ja: 'ユーザー',
        ko: '사용자',
        pt: 'Usuários',
        ro: 'Utilizatori',
        ru: 'Пользователи',
        zh: '用户',
    },
    icon: '👥',
    group: 'access',
    order: 5,
    permission: 'users:read',
    search: '/?q=',
};

/**
 * The signed-in user's Account page (profile, password change; every user): the same build as the Users page, which
 * renders it for this id, served at `/qcli/modules/account` and listed in the Console's account menu.
 */
export const ACCOUNT_CONSOLE_MODULE: CliConsoleModuleInfo = {
    id: 'account',
    title: 'Account',
    titles: {
        de: 'Konto',
        es: 'Cuenta',
        fr: 'Compte',
        it: 'Account',
        ja: 'アカウント',
        ko: '계정',
        pt: 'Conta',
        ro: 'Cont',
        ru: 'Учётная запись',
        zh: '账户',
    },
    icon: '👤',
    group: 'account',
    order: 0,
};

/**
 * The page from its build: `dir`, else the copy next to the package (`npm run copy-console`), else the installed
 * `@qodalis/console-module-tokens` (or its old name `@qodalis/cli-dashboard-module-tokens`). `false` or no build leaves it out.
 */
export function tokensConsolePage(dir?: string | false): CliConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-tokens', require), TOKENS_CONSOLE_MODULE);
}

/** The Users module's build: the copy next to the package (`console-users/`, also one folder up from `dist/`), else the installed package (either name). */
function findUsersModule(): string | undefined {
    return findConsoleModule(__dirname, '@qodalis/console-module-users', require, 'console-users');
}

/**
 * The Users and Account pages from `@qodalis/console-module-users` (formerly `@qodalis/cli-dashboard-module-users`): `dir`, else the copy next to the package
 * (`npm run copy-console`), else the installed package. `false` or no build leaves both out.
 */
export function usersConsolePages(dir?: string | false): CliConsoleModulePage[] {
    const build = dir === false ? false : (dir ?? findUsersModule() ?? false);
    return [USERS_CONSOLE_MODULE, ACCOUNT_CONSOLE_MODULE]
        .map((info) => resolveConsoleModulePage(build, () => undefined, info))
        .filter((page): page is CliConsoleModulePage => page !== undefined);
}

// Deprecated names (the admin UI was the "dashboard" before it became the Qodalis Console)

/** @deprecated Use {@link USERS_CONSOLE_MODULE}. */
export const USERS_DASHBOARD_MODULE = USERS_CONSOLE_MODULE;
/** @deprecated Use {@link TOKENS_CONSOLE_MODULE}. */
export const TOKENS_DASHBOARD_MODULE = TOKENS_CONSOLE_MODULE;
/** @deprecated Use {@link ACCOUNT_CONSOLE_MODULE}. */
export const ACCOUNT_DASHBOARD_MODULE = ACCOUNT_CONSOLE_MODULE;
/** @deprecated Use {@link tokensConsolePage}. */
export const tokensDashboardPage = tokensConsolePage;
/** @deprecated Use {@link usersConsolePages}. */
export const usersDashboardPages = usersConsolePages;
