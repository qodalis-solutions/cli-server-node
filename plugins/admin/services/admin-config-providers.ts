import { QdStoredConfigProvider, type QdConfigSection, type IQdConfigProvider } from '@qodalis/server-abstractions';
import type { AdminConfig } from './admin-config';
import { LOG_BUFFER_MAX_CAPACITY, LOG_BUFFER_MIN_CAPACITY, LOG_LEVELS, type LogRingBuffer } from './log-ring-buffer';

/** How the Console signs users in. */
export type AdminSignInMode = 'password' | 'users' | 'external';

/**
 * `auth` (read-only): how the Qodalis Console signs users in (today's admin `auth` section):
 * the mode, the static admin's username, whether the default credentials or an explicit JWT
 * secret are in use, and the host's sign-in URL. Never a password or the secret itself.
 */
export function createAdminAuthConfigProvider(config: AdminConfig, mode: () => AdminSignInMode, jwtSecretConfigured: () => boolean): IQdConfigProvider {
    return {
        id: 'auth',
        title: 'Authentication',
        description: 'How the Qodalis Console signs users in (read-only)',
        order: 10,
        storage: { kind: 'options', description: "Read from the admin plugin's options", sources: [] },
        getSections(): QdConfigSection[] {
            const current = mode();
            return [
                {
                    id: 'admin',
                    title: 'Qodalis Console',
                    entries: [
                        {
                            key: 'mode',
                            label: 'Sign-in mode',
                            description: "password: the static admin credentials; users: the users plugin's accounts; external: the host application signs users in",
                            type: 'enum',
                            value: current,
                            validation: { options: ['password', 'users', 'external'] },
                        },
                        {
                            key: 'username',
                            label: 'Admin username',
                            description: 'The static admin (password mode)',
                            type: 'string',
                            value: config.username,
                            source: process.env.QD_ADMIN_USERNAME !== undefined ? 'environment' : 'default',
                        },
                        {
                            key: 'defaultCredentials',
                            label: 'Default credentials',
                            description: 'The well-known admin / admin credentials are in effect (password mode)',
                            type: 'boolean',
                            value: current === 'password' && config.usesDefaultCredentials(),
                        },
                        {
                            key: 'jwtSecretConfigured',
                            label: 'JWT secret set',
                            description: 'Whether JWT secret is explicitly set (otherwise random per start)',
                            type: 'boolean',
                            value: jwtSecretConfigured(),
                            source: process.env.QD_ADMIN_JWT_SECRET !== undefined ? 'environment' : 'default',
                        },
                        {
                            key: 'signInUrl',
                            label: 'Sign-in URL',
                            description: "Where the host application signs users in (external mode)",
                            type: 'string',
                            value: config.signInUrl ?? null,
                        },
                    ],
                },
            ];
        },
    };
}

/** `logs`: the admin log buffer (what the Console's Logs page and the logs socket show), changeable at runtime. */
export function createLogsConfigProvider(buffer: LogRingBuffer): QdStoredConfigProvider {
    const initial = { capacity: buffer.capacity, minLevel: buffer.minLevel };
    return new QdStoredConfigProvider({
        id: 'logs',
        title: 'Logs',
        description: 'The log buffer of the Qodalis Console',
        order: 80,
        sections: [
            {
                id: 'buffer',
                title: 'Log buffer',
                settings: [
                    {
                        key: 'capacity',
                        label: 'Entries kept',
                        description: 'How many log entries the server keeps in memory (the newest)',
                        type: 'number',
                        default: initial.capacity,
                        validation: { min: LOG_BUFFER_MIN_CAPACITY, max: LOG_BUFFER_MAX_CAPACITY },
                        validate: (value) => (Number.isInteger(value) ? undefined : 'must be a whole number'),
                        apply: (value) => buffer.resize(typeof value === 'number' ? value : initial.capacity),
                    },
                    {
                        key: 'minLevel',
                        label: 'Lowest level',
                        description: 'Entries below this level are neither kept nor streamed',
                        type: 'enum',
                        default: initial.minLevel,
                        validation: { options: [...LOG_LEVELS] },
                        apply: (value) => {
                            buffer.minLevel = (typeof value === 'string' ? value : initial.minLevel) as typeof initial.minLevel;
                        },
                    },
                ],
            },
        ],
    });
}

/** The settings of section `errorPages` that hold a page. */
export type ErrorPageSetting = 'notFound' | 'noAccess' | 'serverError' | 'maintenancePage';

/** The most pages the `console` provider's `hiddenPages` holds. */
export const CONSOLE_HIDDEN_PAGES_MAX = 100;

/**
 * `console`: settings of the Qodalis Console for every user. Section `navigation`, with `hiddenPages`: the Console
 * pages (plugin ids) left out of the left menu; they stay reachable from the Plugins page and by their address.
 * At most 100 ids, each 1 to 100 characters of `[A-Za-z0-9._-]`; duplicates are removed when the value is applied.
 * Section `address`, with `redirectRoot`: the server's root address (`/`) redirects to the Console (for a server that only serves it).
 */
export function createConsoleConfigProvider(
    errorPageDeps: { refusal?: () => ((html: unknown) => string | undefined) | undefined } = {},
): QdStoredConfigProvider & { hiddenPages(): Set<string>; redirectRoot(): boolean; errorPage(setting: ErrorPageSetting): string | undefined; maintenance(): boolean } {
    const pageSetting = (key: ErrorPageSetting, label: string, description: string) => ({
        key,
        label,
        description: `${description} One HTML document; the tokens {{path}}, {{status}}, {{serverName}} and {{homeUrl}} are filled in (escaped). At most 256 KB; no script, iframe, object, embed, base, http-equiv or on... attributes. Empty: the built-in page.`,
        type: 'string' as const,
        default: null,
        editor: 'html',
        validate: (value: unknown) => {
            if (value === null || value === undefined || value === '') return undefined;
            return errorPageDeps.refusal?.()?.(value) ?? (typeof value === 'string' ? undefined : 'must be text');
        },
    });
    const provider = new QdStoredConfigProvider({
        id: 'console',
        title: 'Qodalis Console',
        description: 'Settings of the Qodalis Console for every user',
        order: 85,
        sections: [
            {
                id: 'navigation',
                title: 'Navigation',
                settings: [
                    {
                        key: 'hiddenPages',
                        label: 'Pages hidden from the menu',
                        description:
                            'Console pages (plugin ids) left out of the left menu for every user; they stay reachable from the Plugins page and by their address',
                        type: 'string[]',
                        default: [],
                        choices: { provider: 'console-pages', allowCustom: true },
                        validation: { max: CONSOLE_HIDDEN_PAGES_MAX, pattern: '^[A-Za-z0-9._-]+$' },
                        validate: (value) => {
                            if (!Array.isArray(value)) return undefined;
                            // Explicit (the pattern already rejects it): a trailing newline must never pass, ports copy this.
                            if (value.some((id) => typeof id === 'string' && /[\r\n]/.test(id))) return 'ids must not contain line breaks';
                            return value.some((id) => typeof id === 'string' && (id.length < 1 || id.length > 100))
                                ? 'each id must be 1 to 100 characters'
                                : undefined;
                        },
                    },
                ],
            },
            {
                id: 'address',
                title: 'Address',
                settings: [
                    {
                        key: 'redirectRoot',
                        label: "Open the Console at the server's address",
                        description: 'For a server that only serves the Console: its root address (/) redirects to the Console.',
                        type: 'boolean',
                        default: false,
                    },
                ],
            },
            {
                id: 'errorPages',
                title: 'Error pages',
                description: "The pages the server answers itself in a browser: an address nobody serves, no access, an error and maintenance. Under /api and /ws, and for requests that do not accept HTML, the answers stay JSON.",
                settings: [
                    pageSetting('notFound', '404 Not found', 'Shown for an address nobody serves.'),
                    pageSetting('noAccess', '403 No access', 'Shown when the server refuses the visitor.'),
                    pageSetting('serverError', '500 Something went wrong', 'Shown when a request fails; it never shows the cause.'),
                    pageSetting('maintenancePage', '503 Maintenance', 'Shown to every site and unmatched address while Maintenance is on.'),
                    {
                        key: 'maintenance',
                        label: 'Maintenance',
                        description: 'While on, every site and unmatched address answers 503 with Retry-After; /qd, /api and /ws keep working.',
                        type: 'boolean',
                        default: false,
                    },
                ],
            },
        ],
    });
    return Object.assign(provider, {
        /** The customized page of a kind now (stored setting, else the builder's default), or undefined for the built-in one. */
        errorPage(setting: ErrorPageSetting): string | undefined {
            const value = provider.value('errorPages', setting);
            return typeof value === 'string' && value.trim() ? value : undefined;
        },
        /** Whether maintenance is on now. */
        maintenance(): boolean {
            return provider.value('errorPages', 'maintenance') === true;
        },
        /** Whether the server's root address (`/`) redirects to the Console now (a stored setting, else the builder's default, else off). */
        redirectRoot(): boolean {
            return provider.value('address', 'redirectRoot') === true;
        },
        /** The ids hidden now (duplicates removed). */
        hiddenPages(): Set<string> {
            const value = provider.value('navigation', 'hiddenPages');
            return new Set(Array.isArray(value) ? (value as unknown[]).filter((id): id is string => typeof id === 'string') : []);
        },
    });
}
