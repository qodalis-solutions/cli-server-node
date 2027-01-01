import { defineConfig } from 'vitest/config';
import path from 'path';

// Heavy tests (scale or timing is their purpose: hostile inputs of 100,000+ characters, tens of thousands of rows) live in
// `*.heavy.test.ts`. The normal run leaves them out; `npm run test:heavy` (QD_TEST_HEAVY=1) runs only them.
const heavy = process.env.QD_TEST_HEAVY === '1';

export default defineConfig({
    resolve: {
        // One copy of each driver, the root's, even when a plugin has its own (after building it): the tests mock them
        dedupe: ['@elastic/elasticsearch', 'ioredis', 'mssql', 'mysql2', 'pg', 'mongodb', 'better-sqlite3'],
        alias: {
            // The demo's sources (demo/src) import the server package: the sources, not dist
            '@qodalis/server-node': path.resolve(__dirname, 'src/index.ts'),
            '@qodalis/server-abstractions': path.resolve(
                __dirname,
                'packages/abstractions/src/index.ts',
            ),
            '@qodalis/server-plugin-filesystem': path.resolve(
                __dirname,
                'plugins/filesystem/index.ts',
            ),
            '@qodalis/server-plugin-filesystem-json': path.resolve(
                __dirname,
                'plugins/filesystem-json/index.ts',
            ),
            '@qodalis/server-plugin-filesystem-sqlite': path.resolve(
                __dirname,
                'plugins/filesystem-sqlite/index.ts',
            ),
            '@qodalis/server-plugin-users-postgres': path.resolve(
                __dirname,
                'plugins/users-postgres/index.ts',
            ),
            '@qodalis/server-plugin-databases': path.resolve(
                __dirname,
                'plugins/databases/index.ts',
            ),
            '@qodalis/server-plugin-ai': path.resolve(
                __dirname,
                'plugins/ai/index.ts',
            ),
            '@qodalis/server-plugin-ai-anthropic': path.resolve(
                __dirname,
                'plugins/ai-anthropic/index.ts',
            ),
            '@qodalis/server-plugin-ai-openai': path.resolve(
                __dirname,
                'plugins/ai-openai/index.ts',
            ),
            '@qodalis/server-plugin-ai-ollama': path.resolve(
                __dirname,
                'plugins/ai-ollama/index.ts',
            ),
            '@qodalis/server-plugin-content': path.resolve(
                __dirname,
                'plugins/content/index.ts',
            ),
            '@qodalis/server-plugin-site': path.resolve(
                __dirname,
                'plugins/site/index.ts',
            ),
            '@qodalis/server-plugin-reports': path.resolve(
                __dirname,
                'plugins/reports/index.ts',
            ),
            '@qodalis/server-plugin-reports-xlsx': path.resolve(
                __dirname,
                'plugins/reports-xlsx/index.ts',
            ),
            '@qodalis/server-plugin-reports-pdf': path.resolve(
                __dirname,
                'plugins/reports-pdf/index.ts',
            ),
            '@qodalis/server-plugin-identity': path.resolve(
                __dirname,
                'plugins/identity/index.ts',
            ),
            '@qodalis/server-plugin-identity-github': path.resolve(
                __dirname,
                'plugins/identity-github/index.ts',
            ),
            '@qodalis/server-plugin-events-database': path.resolve(
                __dirname,
                'plugins/events-database/index.ts',
            ),
            '@qodalis/server-plugin-events-rabbitmq': path.resolve(
                __dirname,
                'plugins/events-rabbitmq/index.ts',
            ),
            '@qodalis/server-plugin-secrets-aws': path.resolve(
                __dirname,
                'plugins/secrets-aws/index.ts',
            ),
            '@qodalis/server-plugin-secrets-azure': path.resolve(
                __dirname,
                'plugins/secrets-azure/index.ts',
            ),
            '@qodalis/server-plugin-secrets-hashicorp': path.resolve(
                __dirname,
                'plugins/secrets-hashicorp/index.ts',
            ),
            '@qodalis/server-plugin-cache-redis': path.resolve(
                __dirname,
                'plugins/cache-redis/index.ts',
            ),
            '@qodalis/server-plugin-logs-seq': path.resolve(
                __dirname,
                'plugins/logs-seq/index.ts',
            ),
            '@qodalis/server-plugin-flows': path.resolve(
                __dirname,
                'plugins/flows/index.ts',
            ),
            '@qodalis/server-plugin-tasks': path.resolve(
                __dirname,
                'plugins/tasks/index.ts',
            ),
            '@qodalis/server-plugin-messaging': path.resolve(
                __dirname,
                'plugins/messaging/index.ts',
            ),
            '@qodalis/server-plugin-messaging-smtp': path.resolve(
                __dirname,
                'plugins/messaging-smtp/index.ts',
            ),
            '@qodalis/server-plugin-messaging-resend': path.resolve(
                __dirname,
                'plugins/messaging-resend/index.ts',
            ),
            '@qodalis/server-plugin-messaging-fcm': path.resolve(
                __dirname,
                'plugins/messaging-fcm/index.ts',
            ),
            '@qodalis/server-plugin-messaging-telegram': path.resolve(
                __dirname,
                'plugins/messaging-telegram/index.ts',
            ),
            '@qodalis/server-plugin-config-redis': path.resolve(
                __dirname,
                'plugins/config-redis/index.ts',
            ),
            '@qodalis/server-plugin-filesystem-s3': path.resolve(
                __dirname,
                'plugins/filesystem-s3/index.ts',
            ),
            '@qodalis/server-plugin-weather': path.resolve(
                __dirname,
                'plugins/weather/index.ts',
            ),
            '@qodalis/server-plugin-docker': path.resolve(
                __dirname,
                'plugins/docker/index.ts',
            ),
            '@qodalis/server-plugin-jobs': path.resolve(
                __dirname,
                'plugins/jobs/index.ts',
            ),
            '@qodalis/server-plugin-audit': path.resolve(
                __dirname,
                'plugins/audit/index.ts',
            ),
            '@qodalis/server-plugin-docs': path.resolve(
                __dirname,
                'plugins/docs/index.ts',
            ),
            '@qodalis/server-plugin-portal': path.resolve(
                __dirname,
                'plugins/portal/index.ts',
            ),
            '@qodalis/server-plugin-public-api': path.resolve(
                __dirname,
                'plugins/public-api/index.ts',
            ),
            '@qodalis/server-plugin-users': path.resolve(
                __dirname,
                'plugins/users/index.ts',
            ),
            '@qodalis/server-plugin-data-explorer': path.resolve(
                __dirname,
                'plugins/data-explorer/index.ts',
            ),
            '@qodalis/server-plugin-data-explorer-sql': path.resolve(
                __dirname,
                'plugins/data-explorer-sql/index.ts',
            ),
            '@qodalis/server-plugin-data-explorer-redis': path.resolve(
                __dirname,
                'plugins/data-explorer-redis/index.ts',
            ),
            '@qodalis/server-plugin-data-explorer-elasticsearch': path.resolve(
                __dirname,
                'plugins/data-explorer-elasticsearch/index.ts',
            ),
            '@qodalis/server-plugin-data-explorer-postgres': path.resolve(
                __dirname,
                'plugins/data-explorer-postgres/index.ts',
            ),
            '@qodalis/server-plugin-data-explorer-mysql': path.resolve(
                __dirname,
                'plugins/data-explorer-mysql/index.ts',
            ),
            '@qodalis/server-plugin-data-explorer-mssql': path.resolve(
                __dirname,
                'plugins/data-explorer-mssql/index.ts',
            ),
            '@qodalis/server-plugin-aws': path.resolve(
                __dirname,
                'plugins/aws/src/index.ts',
            ),
        },
    },
    test: {
        globals: true,
        // A full run has every CPU busy with hundreds of files (a file of 8 s alone takes 35 s), so a test or a hook that needs
        // 100 ms alone can pass 5 s; a hang still fails, only later. Suites that run on a real PostgreSQL or MySQL are slower still.
        testTimeout: Object.keys(process.env).some((k) => /^(MESSAGING|CONTENT)_TEST_(PG|MYSQL)$/.test(k) && process.env[k]) ? 60_000 : 30_000,
        hookTimeout: 30_000,
        environment: 'node',
        // The data explorer suites that run on real databases (DX_IT_*) share them and list what they hold: one file at a time
        fileParallelism: !Object.keys(process.env).some((k) => /^DX_IT_/.test(k) && process.env[k]),
        setupFiles: ['src/__tests__/setup/supertest-loopback.ts'],
        include: heavy ? ['**/*.heavy.test.ts'] : ['**/*.{test,spec}.?(c|m)[jt]s?(x)'],
        exclude: ['dist/**', '**/node_modules/**', 'packages/**', 'demo/**', ...(heavy ? [] : ['**/*.heavy.test.ts'])],
    },
});
