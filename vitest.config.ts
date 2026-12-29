import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
    resolve: {
        // One copy of each driver, the root's, even when a plugin has its own (after building it): the tests mock them
        dedupe: ['@elastic/elasticsearch', 'ioredis', 'mssql', 'mysql2', 'pg', 'mongodb', 'better-sqlite3'],
        alias: {
            // The demo's sources (demo/src) import the server package: the sources, not dist
            '@qodalis/cli-server-node': path.resolve(__dirname, 'src/index.ts'),
            '@qodalis/cli-server-abstractions': path.resolve(
                __dirname,
                'packages/abstractions/src/index.ts',
            ),
            '@qodalis/cli-server-plugin-filesystem': path.resolve(
                __dirname,
                'plugins/filesystem/index.ts',
            ),
            '@qodalis/cli-server-plugin-filesystem-json': path.resolve(
                __dirname,
                'plugins/filesystem-json/index.ts',
            ),
            '@qodalis/cli-server-plugin-filesystem-sqlite': path.resolve(
                __dirname,
                'plugins/filesystem-sqlite/index.ts',
            ),
            '@qodalis/cli-server-plugin-users-postgres': path.resolve(
                __dirname,
                'plugins/users-postgres/index.ts',
            ),
            '@qodalis/cli-server-plugin-databases': path.resolve(
                __dirname,
                'plugins/databases/index.ts',
            ),
            '@qodalis/cli-server-plugin-content': path.resolve(
                __dirname,
                'plugins/content/index.ts',
            ),
            '@qodalis/cli-server-plugin-reports': path.resolve(
                __dirname,
                'plugins/reports/index.ts',
            ),
            '@qodalis/cli-server-plugin-reports-xlsx': path.resolve(
                __dirname,
                'plugins/reports-xlsx/index.ts',
            ),
            '@qodalis/cli-server-plugin-reports-pdf': path.resolve(
                __dirname,
                'plugins/reports-pdf/index.ts',
            ),
            '@qodalis/cli-server-plugin-identity': path.resolve(
                __dirname,
                'plugins/identity/index.ts',
            ),
            '@qodalis/cli-server-plugin-identity-github': path.resolve(
                __dirname,
                'plugins/identity-github/index.ts',
            ),
            '@qodalis/cli-server-plugin-events-database': path.resolve(
                __dirname,
                'plugins/events-database/index.ts',
            ),
            '@qodalis/cli-server-plugin-events-rabbitmq': path.resolve(
                __dirname,
                'plugins/events-rabbitmq/index.ts',
            ),
            '@qodalis/cli-server-plugin-secrets-aws': path.resolve(
                __dirname,
                'plugins/secrets-aws/index.ts',
            ),
            '@qodalis/cli-server-plugin-secrets-azure': path.resolve(
                __dirname,
                'plugins/secrets-azure/index.ts',
            ),
            '@qodalis/cli-server-plugin-secrets-hashicorp': path.resolve(
                __dirname,
                'plugins/secrets-hashicorp/index.ts',
            ),
            '@qodalis/cli-server-plugin-cache-redis': path.resolve(
                __dirname,
                'plugins/cache-redis/index.ts',
            ),
            '@qodalis/cli-server-plugin-flows': path.resolve(
                __dirname,
                'plugins/flows/index.ts',
            ),
            '@qodalis/cli-server-plugin-tasks': path.resolve(
                __dirname,
                'plugins/tasks/index.ts',
            ),
            '@qodalis/cli-server-plugin-messaging': path.resolve(
                __dirname,
                'plugins/messaging/index.ts',
            ),
            '@qodalis/cli-server-plugin-messaging-smtp': path.resolve(
                __dirname,
                'plugins/messaging-smtp/index.ts',
            ),
            '@qodalis/cli-server-plugin-messaging-resend': path.resolve(
                __dirname,
                'plugins/messaging-resend/index.ts',
            ),
            '@qodalis/cli-server-plugin-messaging-fcm': path.resolve(
                __dirname,
                'plugins/messaging-fcm/index.ts',
            ),
            '@qodalis/cli-server-plugin-messaging-telegram': path.resolve(
                __dirname,
                'plugins/messaging-telegram/index.ts',
            ),
            '@qodalis/cli-server-plugin-config-redis': path.resolve(
                __dirname,
                'plugins/config-redis/index.ts',
            ),
            '@qodalis/cli-server-plugin-filesystem-s3': path.resolve(
                __dirname,
                'plugins/filesystem-s3/index.ts',
            ),
            '@qodalis/cli-server-plugin-weather': path.resolve(
                __dirname,
                'plugins/weather/index.ts',
            ),
            '@qodalis/cli-server-plugin-docker': path.resolve(
                __dirname,
                'plugins/docker/index.ts',
            ),
            '@qodalis/cli-server-plugin-jobs': path.resolve(
                __dirname,
                'plugins/jobs/index.ts',
            ),
            '@qodalis/cli-server-plugin-audit': path.resolve(
                __dirname,
                'plugins/audit/index.ts',
            ),
            '@qodalis/cli-server-plugin-docs': path.resolve(
                __dirname,
                'plugins/docs/index.ts',
            ),
            '@qodalis/cli-server-plugin-portal': path.resolve(
                __dirname,
                'plugins/portal/index.ts',
            ),
            '@qodalis/cli-server-plugin-public-api': path.resolve(
                __dirname,
                'plugins/public-api/index.ts',
            ),
            '@qodalis/cli-server-plugin-users': path.resolve(
                __dirname,
                'plugins/users/index.ts',
            ),
            '@qodalis/cli-server-plugin-data-explorer': path.resolve(
                __dirname,
                'plugins/data-explorer/index.ts',
            ),
            '@qodalis/cli-server-plugin-data-explorer-sql': path.resolve(
                __dirname,
                'plugins/data-explorer-sql/index.ts',
            ),
            '@qodalis/cli-server-plugin-data-explorer-redis': path.resolve(
                __dirname,
                'plugins/data-explorer-redis/index.ts',
            ),
            '@qodalis/cli-server-plugin-data-explorer-elasticsearch': path.resolve(
                __dirname,
                'plugins/data-explorer-elasticsearch/index.ts',
            ),
            '@qodalis/cli-server-plugin-data-explorer-postgres': path.resolve(
                __dirname,
                'plugins/data-explorer-postgres/index.ts',
            ),
            '@qodalis/cli-server-plugin-data-explorer-mysql': path.resolve(
                __dirname,
                'plugins/data-explorer-mysql/index.ts',
            ),
            '@qodalis/cli-server-plugin-data-explorer-mssql': path.resolve(
                __dirname,
                'plugins/data-explorer-mssql/index.ts',
            ),
            '@qodalis/cli-server-plugin-aws': path.resolve(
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
        exclude: ['dist/**', '**/node_modules/**', 'packages/**', 'demo/**'],
    },
});
