/**
 * The official plugins (contract 32): the only ones whose subscriptions may be `system` (plumbing, not a reaction a person set up). A fixed list kept in
 * one place and shared with the Python and .NET servers through the vectors, not a name prefix or a scope: a package that merely starts with
 * `@qodalis/` is not official.
 */
export const OFFICIAL_PLUGIN_IDS: readonly string[] = [
    'admin',
    'ai',
    'ai-anthropic',
    'ai-ollama',
    'ai-openai',
    'audit',
    'aws',
    'cache-redis',
    'config-redis',
    'content',
    'data-explorer',
    'data-explorer-elasticsearch',
    'data-explorer-mongo',
    'data-explorer-mssql',
    'data-explorer-mysql',
    'data-explorer-postgres',
    'data-explorer-redis',
    'data-explorer-sql',
    'databases',
    'docker',
    'docs',
    'events-database',
    'events-rabbitmq',
    'filesystem',
    'filesystem-json',
    'filesystem-s3',
    'filesystem-sqlite',
    'flows',
    'identity',
    'identity-github',
    'jobs',
    'logs-seq',
    'messaging',
    'messaging-fcm',
    'messaging-resend',
    'messaging-smtp',
    'messaging-telegram',
    'portal',
    'public-api',
    'reports',
    'reports-pdf',
    'reports-xlsx',
    'secrets-aws',
    'secrets-azure',
    'secrets-hashicorp',
    'site',
    'tasks',
    'users',
    'users-postgres',
    'weather',
];

const PACKAGE_PREFIX = '@qodalis/server-plugin-';
const OFFICIAL_SOURCES: ReadonlySet<string> = new Set(OFFICIAL_PLUGIN_IDS.map((id) => PACKAGE_PREFIX + id));

/** Whether a source (`core` or a plugin's package name) may claim `system`. */
export function isOfficialSource(source: string): boolean {
    return source === 'core' || OFFICIAL_SOURCES.has(source);
}
