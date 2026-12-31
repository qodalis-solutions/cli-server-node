import {
    createQdServer,
    QdEventCatalog,
    CliHttpCommandProcessor,
    QdStoredConfigProvider,
    JsonFileConfigStore,
} from '@qodalis/server-node';
import { DemoModule } from './demo-module';
import { demoAiScripted } from './demo-ai-scripted';
import * as aiPluginEntry from '../../plugins/ai/plugin';
import * as ollamaPluginEntry from '../../plugins/ai-ollama/plugin';
import * as anthropicPluginEntry from '../../plugins/ai-anthropic/plugin';
import * as openAiPluginEntry from '../../plugins/ai-openai/plugin';
import { registerDemoEvents } from './demo-events';
import { weatherPluginEntry } from '@qodalis/server-plugin-weather';
import { dockerPluginEntry } from '@qodalis/server-plugin-docker';
import { SqlDataExplorerProvider, dataExplorerSqlPluginEntry } from '@qodalis/server-plugin-data-explorer-sql';
import { dataExplorerMongoPluginEntry } from '@qodalis/server-plugin-data-explorer-mongo';
import { addDemoDataExplorerPlugin } from './demo-data-explorer';
import { dataExplorerPostgresPluginEntry } from '@qodalis/server-plugin-data-explorer-postgres';
import { dataExplorerMysqlPluginEntry } from '@qodalis/server-plugin-data-explorer-mysql';
import { dataExplorerMssqlPluginEntry } from '@qodalis/server-plugin-data-explorer-mssql';
import { dataExplorerRedisPluginEntry } from '@qodalis/server-plugin-data-explorer-redis';
import { dataExplorerElasticsearchPluginEntry } from '@qodalis/server-plugin-data-explorer-elasticsearch';
import { PostgresDataExplorerProvider } from '@qodalis/server-plugin-data-explorer-postgres';
import { MysqlDataExplorerProvider } from '@qodalis/server-plugin-data-explorer-mysql';
import { MssqlDataExplorerProvider } from '@qodalis/server-plugin-data-explorer-mssql';
import { RedisDataExplorerProvider } from '@qodalis/server-plugin-data-explorer-redis';
import { ElasticsearchDataExplorerProvider } from '@qodalis/server-plugin-data-explorer-elasticsearch';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/server-abstractions';
import { QdJobsBuilder } from '@qodalis/server-plugin-jobs';
import { QdAdminBuilder } from '@qodalis/server-plugin-admin';
import { QdContentBuilder, SYSTEM_CALLER as SYSTEM_CONTENT_CALLER } from '@qodalis/server-plugin-content';
import { aboutDocument, homeDocument, landingDocument } from './demo-site';
import { seedSiteInteractions } from './demo-site-interactions';
import { startDemoThemeStore } from './demo-theme-store';
import { QdSiteBuilder, SYSTEM_CALLER as SITE_SYSTEM_CALLER } from '@qodalis/server-plugin-site';
import { QdMessagingBuilder } from '@qodalis/server-plugin-messaging';
import { QdReportsBuilder } from '@qodalis/server-plugin-reports';
import { QdFlowsBuilder, SYSTEM_CALLER as FLOWS_SYSTEM_CALLER } from '@qodalis/server-plugin-flows';
import { QdTasksBuilder, SYSTEM_CALLER } from '@qodalis/server-plugin-tasks';
import { xlsxExporter } from '@qodalis/server-plugin-reports-xlsx';
import { BrowserPool, createPdfExporter, createPngExporter } from '@qodalis/server-plugin-reports-pdf';
import { COMMANDS_EXECUTOR_SERVICE, DATA_EXPLORER_SERVICE, type CliPluginCommandExecutor, type IQdDataExplorerService } from '@qodalis/server-abstractions';
import { demoReports, seedDemoSalesData } from './demo-reports';
import { createAccountAction, greetAction, helloFromCodeFlow, rollDiceStep } from './demo-flows';
import { RestJsonProvider } from './demo-rest-provider';
import { smtpProviderType } from '@qodalis/server-plugin-messaging-smtp';
import { resendProviderType } from '@qodalis/server-plugin-messaging-resend';
import { fcmProviderType } from '@qodalis/server-plugin-messaging-fcm';
import { telegramProviderType } from '@qodalis/server-plugin-messaging-telegram';
import { AwsModule } from '@qodalis/server-plugin-aws';
import { QdUsersBuilder, InMemoryUserStore } from '@qodalis/server-plugin-users';
import { createHash } from 'crypto';
import { QdIdentityBuilder } from '@qodalis/server-plugin-identity';
import { gitHubIdentityProvider } from '@qodalis/server-plugin-identity-github';
import { hashicorpSecretsPluginEntry } from '@qodalis/server-plugin-secrets-hashicorp';
import { azureSecretsPluginEntry } from '@qodalis/server-plugin-secrets-azure';
import { awsSecretsPluginEntry } from '@qodalis/server-plugin-secrets-aws';
import { QdDatabaseConfigStore, QdDatabasesBuilder, postgresConnection, sqliteConnection } from '@qodalis/server-plugin-databases';
import Database from 'better-sqlite3';
import { Router } from 'express';
import { DatabaseEventTransport } from '@qodalis/server-plugin-events-database';
import { RabbitEventTransport } from '@qodalis/server-plugin-events-rabbitmq';
import { HybridCacheStore, RedisCacheStore } from '@qodalis/server-plugin-cache-redis';
import { MemoryCacheStore } from '@qodalis/server-abstractions';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SampleHealthCheckJob } from './sample-health-check-job';
import { addPublicApi } from './public-api';

// File storage providers — uncomment the one you want to use:
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
// import { OsFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { JsonFileStorageProvider } from '@qodalis/server-plugin-filesystem-json';
// import { SqliteFileStorageProvider } from '@qodalis/server-plugin-filesystem-sqlite';
// import { S3FileStorageProvider } from '@qodalis/server-plugin-filesystem-s3';

const port = process.env.PORT ?? 8047;

// Sample data for the reports plugin (customers and orders in demo.db, the `demo-sqlite` data explorer source)
seedDemoSalesData('./demo.db');

// Browser origins allowed for CORS and WebSocket upgrades (local dev apps + the
// Qodalis Console served by this server). Override with QD_ALLOWED_ORIGINS.
const allowedOrigins = process.env.QD_ALLOWED_ORIGINS
    ? process.env.QD_ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
    : [
          'http://localhost:4200',
          'http://localhost:4300',
          'http://localhost:4301',
          'http://localhost:4302',
          'http://localhost:4303',
          `http://localhost:${port}`,
          'http://127.0.0.1:*',
      ];

// The demo's SQLite database (the databases plugin below shows its migrations; it also keeps the jobs settings)
const demoDb = sqliteConnection(new Database(process.env.QD_DEMO_DB ?? path.join(os.tmpdir(), 'qd-demo.sqlite')));

// -----------------------------------------------------------
// Config stores: settings changed from the Console's Config page, `config set` or MCP `config_set` are kept
// and applied again at the next start. Each provider may keep its settings in a store of its own:
//
//   - the default store, for every provider without one: a JSON file (QD_DEMO_CONFIG). To keep them in a
//     section of the app's own settings file instead: new JsonFileConfigStore('config/app.json', { section: 'qd' })
//   - `jobs` (history retention): the demo's SQLite database, table QdConfig (migration source qd-config,
//     shown on the Databases page), set by id with `config.stores` (the host's choice wins over the plugin's)
//   - `demo` (the app's own settings below): Redis when QD_DEMO_REDIS_URL is set (redis://localhost:6379/0),
//     through the provider's own `store` option; else the default store
//
// `config list` and GET /api/v1/qd/config show the store of every provider.
// -----------------------------------------------------------
const configStore = new JsonFileConfigStore(process.env.QD_DEMO_CONFIG ?? path.join(os.tmpdir(), 'qd-demo-config.json'));
const jobsConfigStore = new QdDatabaseConfigStore({ connection: demoDb });
const redisConfigStore = process.env.QD_DEMO_REDIS_URL
    ? // eslint-disable-next-line @typescript-eslint/no-require-imports
      new (require('@qodalis/server-plugin-config-redis') as typeof import('@qodalis/server-plugin-config-redis')).QdRedisConfigStore({
          url: process.env.QD_DEMO_REDIS_URL,
      })
    : undefined;

// A host app's own settings: what the demo's greeting says, and a secret it never shows
const greeting = { text: 'Hello from the Qodalis CLI demo', apiKey: null as string | null };
const demoConfig = new QdStoredConfigProvider({
    id: 'demo',
    title: 'Demo app',
    description: "The demo host application's own settings",
    // Its own store: Redis with QD_DEMO_REDIS_URL, else (undefined) the default store
    store: redisConfigStore,
    sections: [
        {
            id: 'greeting',
            title: 'Greeting',
            settings: [
                {
                    key: 'text',
                    label: 'Greeting',
                    type: 'string',
                    default: greeting.text,
                    validation: { required: true, max: 120 },
                    apply: (v) => (greeting.text = String(v)),
                },
                {
                    key: 'apiKey',
                    label: 'Partner API key',
                    description: 'Never shown, only whether it is set',
                    type: 'secret',
                    apply: (v) => (greeting.apiKey = (v as string | null) ?? null),
                },
            ],
        },
    ],
});

const { app, registry, builder, executor, eventSocketManager, logSocketManager, eventBus, mountPlugin, config, restart } = createQdServer({
    allowedOrigins,
    // Restart from the Console or `admin restart --yes`: the demo runs bare (npx tsx, nohup), with no supervisor,
    // so it starts itself again ('self': same command, environment and log file). Under Docker, systemd or PM2
    // leave the mode out ('auto' exits with 75 for the supervisor to start it again).
    restart: { mode: 'self' },
    config: { store: configStore, stores: { jobs: jobsConfigStore } },
    // The demo exposes the interactive shell. The users plugin is mounted below, so
    // the shell runs in "users" mode: a WS ticket from a session holding
    // shell:execute (root has '*'). Without the users plugin, set shell.token
    // (or shell.authorize) instead; with no mode at all the shell stays locked.
    enableShell: true,
    shell: {
        maxSessionsPerUser: 3,
        idleTimeoutMs: 15 * 60 * 1000,
        // The shell gets a minimal environment; allow-list extra variables here.
        env: { allow: ['NODE_ENV'] },
    },
    // MCP endpoint (POST /api/qd/mcp): AI clients call the commands as tools.
    // Protected by the users plugin: sign in, create an API token
    // (POST /api/v1/qd/tokens) and send it as `Authorization: Bearer qd_pat_…`.
    mcp: {
        instructions: 'Qodalis CLI demo server: each tool runs one CLI command.',
    },
    configure: (builder) => {
        builder.addConfigProvider(demoConfig);
        // The weather plugin through its entry point, as the plugin store installs it: the commands, its API
        // (/api/v1/qd/weather), the Console's Weather page and the `weather` settings (default location)
        builder.addPlugin(weatherPluginEntry);
        // The assistant with a scripted model (no network): only when QD_AI_SCRIPTED=1, to try its API by hand
        if (process.env.QD_AI_SCRIPTED === '1') demoAiScripted.configure(builder);
        // The assistant with a real model: QD_AI_CONNECTION names a stored connection of kind ai (Ollama, Anthropic, OpenAI) and QD_AI_MODEL a model of it
        else if (process.env.QD_AI_CONNECTION && process.env.QD_AI_MODEL) {
            builder.addPlugin(aiPluginEntry, { connection: process.env.QD_AI_CONNECTION, model: process.env.QD_AI_MODEL, ...(process.env.QD_DEMO_AI_CONSOLE_DIST ? { consoleDir: process.env.QD_DEMO_AI_CONSOLE_DIST } : {}) });
            for (const entry of [ollamaPluginEntry, anthropicPluginEntry, openAiPluginEntry]) builder.addPlugin(entry);
        }
        // A backend a mount can attach (`secrets mount-add`); it mounts nothing by itself
        builder.addPlugin(hashicorpSecretsPluginEntry);
        builder.addPlugin(azureSecretsPluginEntry);
        builder.addPlugin(awsSecretsPluginEntry);
        // The data explorer provider plugins through their entry points: each brings its source type and tests the connections of its types, so the Console can
        // add a source (and test a connection) of any of them. The sources and databases the demo registers in code below stay.
        for (const entry of [dataExplorerSqlPluginEntry, dataExplorerPostgresPluginEntry, dataExplorerMysqlPluginEntry, dataExplorerMssqlPluginEntry, dataExplorerMongoPluginEntry, dataExplorerRedisPluginEntry, dataExplorerElasticsearchPluginEntry]) builder.addPlugin(entry);
        // Docker: opt-in, only when an endpoint is given (QD_DOCKER_ENDPOINT=unix:///var/run/docker.sock)
        if (process.env.QD_DOCKER_ENDPOINT) {
            builder.addPlugin(dockerPluginEntry, {
                endpoint: process.env.QD_DOCKER_ENDPOINT,
                allowUnprotected: process.env.QD_DOCKER_ALLOW_UNPROTECTED === 'true',
                composeRoots: process.env.QD_DOCKER_COMPOSE_ROOTS?.split(',').filter(Boolean),
            });
        }
        builder
            .addModule(new DemoModule())
            .addProcessor(new CliHttpCommandProcessor())
            .addModule(new AwsModule())
            .addFileSystem({ allowedPaths: ['/tmp', '/app', '/home'] });

        // -----------------------------------------------------------
        // Data Explorer — the plugin entry: the rules of every source and the saved queries (a JSON file in the data
        // directory), which the Console's Data explorer page needs to save a query
        // -----------------------------------------------------------
        addDemoDataExplorerPlugin(builder);

        // -----------------------------------------------------------
        // Data Explorer — a connection for stored sources: a provider plugin (e.g. data-explorer-sql, `addPlugin`) registers the
        // source type, then `data sources add demo --connection demo-file` (or the Console) makes a source on it that holds no address
        // -----------------------------------------------------------
        builder.addConnection('demo-file', { type: 'sqlite', settings: { file: path.resolve('./demo.db') }, description: 'The demo SQLite file' });

        // -----------------------------------------------------------
        // Data Explorer — SQL Provider
        // -----------------------------------------------------------
        builder.addDataExplorerProvider(
            new SqlDataExplorerProvider({ type: 'sqlite', filename: './demo.db' }),
            {
                name: 'demo-sqlite',
                dialect: 'sqlite', // the visual query builder of the reports plugin needs the dialect
                description: 'Demo SQLite database',
                language: DataExplorerLanguage.Sql,
                defaultOutputFormat: DataExplorerOutputFormat.Table,
                timeout: 30000,
                maxRows: 1000,
                templates: [
                    {
                        name: 'list_tables',
                        query: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;",
                        description: 'List all tables in the database',
                    },
                ],
            },
        );

        // -----------------------------------------------------------
        // Data Explorer — MongoDB Provider
        // -----------------------------------------------------------
        // QD_DEMO_DATA_WRITABLE=true lets the external demo sources below (MongoDB, PostgreSQL, MySQL, SQL Server,
        // Redis, Elasticsearch) change data, to try writes and their confirmation step. The SQLite source stays read-only.
        const demoDataWritable = process.env.QD_DEMO_DATA_WRITABLE === 'true';
        const mongoConnectionString = process.env.MONGO_CONNECTION_STRING;
        if (mongoConnectionString) {
            const { MongoDataExplorerProvider } = require('@qodalis/server-plugin-data-explorer-mongo');
            builder.addDataExplorerProvider(
                new MongoDataExplorerProvider({
                    connectionString: mongoConnectionString,
                    database: 'demo',
                }),
                {
                    name: 'demo-mongo',
                    readOnly: !demoDataWritable,
                    description: 'Demo MongoDB database',
                    language: DataExplorerLanguage.Json,
                    defaultOutputFormat: DataExplorerOutputFormat.Json,
                    timeout: 30000,
                    maxRows: 1000,
                    templates: [
                        {
                            name: 'show_collections',
                            query: 'show collections',
                            description: 'List all collections',
                        },
                        {
                            name: 'find_all',
                            query: 'db.users.find({})',
                            description: 'Find all documents in users collection',
                        },
                    ],
                },
            );
        }

        // -----------------------------------------------------------
        // Data Explorer — PostgreSQL Provider
        // -----------------------------------------------------------
        const pgConnectionString = process.env.POSTGRES_CONNECTION_STRING;
        if (pgConnectionString) {
            builder.addDataExplorerProvider(
                new PostgresDataExplorerProvider({ connectionString: pgConnectionString }),
                {
                    name: 'demo-postgres',
                    readOnly: !demoDataWritable,
                dialect: 'postgres',
                    description: 'Demo PostgreSQL database',
                    language: DataExplorerLanguage.Sql,
                    defaultOutputFormat: DataExplorerOutputFormat.Table,
                    timeout: 30000,
                    maxRows: 1000,
                    templates: [],
                },
            );

            // The same database with masked columns, to show a restricted
            // source. QD_DEMO_MASKING picks the mode (strict, results, off).
            const demoMasking = process.env.QD_DEMO_MASKING;
            if (demoMasking === 'strict' || demoMasking === 'results' || demoMasking === 'off') {
                builder.addDataExplorerProvider(
                    new PostgresDataExplorerProvider({ connectionString: pgConnectionString }),
                    {
                        name: 'demo-postgres-masked',
                        readOnly: true,
                        dialect: 'postgres',
                        description: 'Demo PostgreSQL database with masked columns',
                        language: DataExplorerLanguage.Sql,
                        defaultOutputFormat: DataExplorerOutputFormat.Table,
                        timeout: 30000,
                        maxRows: 1000,
                        maskColumns: ['email', '*phone*'],
                        masking: demoMasking,
                        templates: [],
                    },
                );
            }
        }

        // -----------------------------------------------------------
        // Data Explorer — MySQL Provider
        // -----------------------------------------------------------
        const mysqlConnectionString = process.env.MYSQL_CONNECTION_STRING;
        if (mysqlConnectionString) {
            builder.addDataExplorerProvider(
                new MysqlDataExplorerProvider({ connectionString: mysqlConnectionString }),
                {
                    name: 'demo-mysql',
                    readOnly: !demoDataWritable,
                dialect: 'mysql',
                    description: 'Demo MySQL database',
                    language: DataExplorerLanguage.Sql,
                    defaultOutputFormat: DataExplorerOutputFormat.Table,
                    timeout: 30000,
                    maxRows: 1000,
                    templates: [],
                },
            );
        }

        // -----------------------------------------------------------
        // Data Explorer — MS SQL Provider
        // -----------------------------------------------------------
        const mssqlConnectionString = process.env.MSSQL_CONNECTION_STRING;
        if (mssqlConnectionString) {
            builder.addDataExplorerProvider(
                new MssqlDataExplorerProvider({ connectionString: mssqlConnectionString }),
                {
                    name: 'demo-mssql',
                    readOnly: !demoDataWritable,
                dialect: 'mssql',
                    description: 'Demo MS SQL Server database',
                    language: DataExplorerLanguage.Sql,
                    defaultOutputFormat: DataExplorerOutputFormat.Table,
                    timeout: 30000,
                    maxRows: 1000,
                    templates: [],
                },
            );
        }

        // -----------------------------------------------------------
        // Data Explorer — Redis Provider
        // -----------------------------------------------------------
        const redisConnectionString = process.env.REDIS_CONNECTION_STRING;
        if (redisConnectionString) {
            builder.addDataExplorerProvider(
                new RedisDataExplorerProvider({ connectionString: redisConnectionString }),
                {
                    name: 'demo-redis',
                    readOnly: !demoDataWritable,
                    description: 'Demo Redis instance',
                    language: DataExplorerLanguage.Redis,
                    defaultOutputFormat: DataExplorerOutputFormat.Table,
                    timeout: 30000,
                    maxRows: 1000,
                    templates: [],
                },
            );
        }

        // -----------------------------------------------------------
        // Data Explorer — Elasticsearch Provider
        // -----------------------------------------------------------
        const esNode = process.env.ELASTICSEARCH_NODE;
        if (esNode) {
            builder.addDataExplorerProvider(
                new ElasticsearchDataExplorerProvider({ node: esNode }),
                {
                    name: 'demo-elasticsearch',
                    readOnly: !demoDataWritable,
                    description: 'Demo Elasticsearch cluster',
                    language: DataExplorerLanguage.Elasticsearch,
                    defaultOutputFormat: DataExplorerOutputFormat.Json,
                    timeout: 30000,
                    maxRows: 1000,
                    templates: [],
                },
            );
        }

        // -----------------------------------------------------------
        // File Storage Provider Configuration
        // -----------------------------------------------------------
        // By default, InMemoryFileStorageProvider is used. You can
        // switch to a different provider using setFileStorageProvider().
        //
        // Option 1: In-memory (default — files are lost on restart); with QD_DEMO_FILES=<path> the JSON file storage keeps them at that path
        builder.setFileStorageProvider(process.env.QD_DEMO_FILES ? new JsonFileStorageProvider({ filePath: process.env.QD_DEMO_FILES }) : new InMemoryFileStorageProvider());

        // Option 2: OS filesystem (reads/writes real files on disk)
        // builder.setFileStorageProvider(
        //     new OsFileStorageProvider({ allowedPaths: ['/tmp', '/app', '/home'] })
        // );

        // Option 3: JSON file (persists virtual filesystem to a single JSON file)
        // builder.setFileStorageProvider(
        //     new JsonFileStorageProvider({ filePath: './data.json' })
        // );

        // Option 4: SQLite (persists virtual filesystem to a SQLite database)
        // builder.setFileStorageProvider(
        //     new SqliteFileStorageProvider({ dbPath: './files.db' })
        // );

        // Option 5: Amazon S3 (store files in an S3 bucket)
        // builder.setFileStorageProvider(
        //     new S3FileStorageProvider({
        //         bucket: 'my-cli-files',
        //         region: 'us-east-1',
        //         // accessKeyId and secretAccessKey can also come from
        //         // environment variables or IAM roles
        //     })
        // );
    },
});
// The demo's own events, each with its audience and schema, and the group that always fails
registerDemoEvents(builder.pluginServices.get<QdEventCatalog>('events.catalog')!, eventBus);

// The demo folder: reports, flows and jobs files. Next to `src` when run with tsx; the compiled file is `demo/dist/demo/src/index.js`
// (tsc keeps the repository layout because the demo imports the plugins' sources), so it is three levels up there (the image copies the folders to /app/demo)
const demoDir = [path.resolve(__dirname, '..'), path.resolve(__dirname, '..', '..'), path.resolve(__dirname, '..', '..', '..')].find((d) => fs.existsSync(path.join(d, 'reports'))) ?? path.resolve(__dirname, '..');
// Hosts the HTTP step of flows and HTTP jobs may call: the weather-check flow and the ping-site job
const demoHttpHosts = ['api.open-meteo.com', 'cli.qodalis.com'];

// -----------------------------------------------------------
// Background Jobs (via plugin)
// -----------------------------------------------------------
const jobsPlugin = new QdJobsBuilder()
    .addJob(new SampleHealthCheckJob(), {
        name: 'health-check',
        description: 'Periodic health check',
        group: 'monitoring',
        tags: ['health', 'demo'],
        interval: '30s',
    })
    // Jobs defined at runtime (Console, API, terminal, MCP): kept in the demo SQLite database (tables QdJobDefinitions*).
    // demo/jobs/*.job.yaml are read-only file jobs that follow their files (prune-flow-runs, ping-site, daily-hello).
    .useConnection(demoDb)
    .addJobDirectory(path.resolve(demoDir, 'jobs'), { baseDir: demoDir, id: 'demo-jobs', title: 'demo/jobs' })
    .setHttpAllowedHosts(() => demoHttpHosts)
    .setCommandExecutor(() => builder.pluginServices.get<CliPluginCommandExecutor>(COMMANDS_EXECUTOR_SERVICE))
    .setNotifications(() => builder.notifications)
    .build(eventBus);

mountPlugin(jobsPlugin);

// -----------------------------------------------------------
// Users Plugin (users, groups/permissions, sessions, API tokens); it adds
// the audit plugin and serves its API at /api/v1/qd/audit.
// Mounting it protects every server route and socket (protectServer).
// -----------------------------------------------------------
// The users are kept in memory, the tasks in the demo database: an account gets the same id on every start (a UUID made from its name), so the members,
// reporters and assignees the tasks keep still point at someone after a restart.
const demoUserId = (name: string): string => {
    const h = createHash('sha256').update(`qd-demo-user:${name.toLowerCase()}`).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
const usersPlugin = new QdUsersBuilder()
    .setUserStore(new InMemoryUserStore({ newId: (data) => demoUserId(data.name) }))
    // Demo-only well-known password (a startup warning is logged).
    .setDefaultAdminPassword('root')
    .setAllowedOrigins(allowedOrigins)
    .build(eventBus);

// The example flows' tasks go to the groups finance and it: seed them with two demo users on every start (the users plugin keeps
// its data in memory, so nothing survives a restart; this brings it back). Demo-only passwords: ann and bob both use "demo".
// ann is in finance, bob is in it, and root is in both next to admin.
void usersPlugin.ready.then(async () => {
    // admin:access is the demo's server access permission: without it ann and bob could not sign in to try their tasks
    const tasks = ['admin:access', 'commands:execute', 'flows:read', 'flows:tasks', 'tasks:use'];
    for (const name of ['finance', 'it']) {
        if (!(await usersPlugin.groupStore.getGroup(name))) await usersPlugin.groupStore.createGroup({ name, description: `Demo group for the example flows' tasks (${name})`, permissions: tasks });
    }
    for (const [name, group] of [['ann', 'finance'], ['bob', 'it']] as const) {
        if (await usersPlugin.userStore.getUser(name)) continue;
        const user = await usersPlugin.userStore.createUser({ name, email: `${name}@demo.local`, groups: [group] });
        await usersPlugin.authService.setPassword(user.id, 'demo');
    }
    const root = await usersPlugin.userStore.getUser('root');
    if (root) {
        const groups = [...new Set([...(root.groups ?? []), 'finance', 'it'])];
        if (groups.length !== (root.groups ?? []).length) await usersPlugin.userStore.updateUser(root.id, { groups });
    }
});

// -----------------------------------------------------------
// Qodalis Console (the admin plugin) — authenticates through the users plugin
// and requires the admin:access permission (root has it via '*'; the demo signs in as root / root).
// -----------------------------------------------------------
// QD_DEMO_CONSOLE_DIST: a local build of the Console (its dist folder, with index.html) for the admin plugin; unset: the embedded or sibling build.
const adminBuilder = new QdAdminBuilder().setAuthProvider(usersPlugin.serverAuth).setRegisteredJobs(1); // number of registered jobs above
if (process.env.QD_DEMO_CONSOLE_DIST?.trim()) adminBuilder.setConsoleDir(process.env.QD_DEMO_CONSOLE_DIST.trim());
// QD_DEMO_THEME_STORE=1: a stand-in Plugin store with a few site themes (QD_DEMO_THEME_STORE_PORT, default 18147, 127.0.0.1 only), so the Themes page's Store tab has something to show.
// It is plain http, so nothing from it is trusted by the rule: a theme with scripts installs sandboxed (the administrator's trust switch can be tried).
if (process.env.QD_DEMO_THEME_STORE === '1') {
    const storePort = Number(process.env.QD_DEMO_THEME_STORE_PORT ?? 18147);
    startDemoThemeStore(storePort, path.join(__dirname, '..', '..', 'plugins', 'site', 'bundled-themes')).then(
        (store) => console.log(`Demo theme store on ${store.url}`),
        (err) => console.error(`Demo theme store did not start: ${String(err)}`),
    );
    adminBuilder.setMarketplace({ url: `http://localhost:${storePort}` });
}
const adminPlugin = adminBuilder.build({
        registry,
        eventSocketManager,
        builder,
        executor,
        broadcastFn: (msg) => {
            eventSocketManager.broadcastMessage(msg);
            // Also stream to dedicated log WebSocket clients
            if (msg.type === 'log:entry') {
                logSocketManager.broadcastLog(
                    String(msg.level ?? 'information'),
                    String(msg.message ?? ''),
                    msg.source ? String(msg.source) : undefined,
                );
            }
        },
    });

mountPlugin(adminPlugin);
mountPlugin(usersPlugin);

// -----------------------------------------------------------
// Identity: "Continue with GitHub" when QD_GITHUB_CLIENT_ID and QD_GITHUB_CLIENT_SECRET are set (a GitHub OAuth app
// whose callback is <server>/api/v1/qd/identity/github/callback). QD_PUBLIC_URL is the address GitHub redirects to
// (default: the request's own); QD_IDENTITY_SIGN_UP=true creates an account for a person who has none.
// -----------------------------------------------------------
if (process.env.QD_GITHUB_CLIENT_ID && process.env.QD_GITHUB_CLIENT_SECRET) {
    const identityBuilder = new QdIdentityBuilder().addProvider(
        gitHubIdentityProvider({ clientId: process.env.QD_GITHUB_CLIENT_ID, clientSecret: process.env.QD_GITHUB_CLIENT_SECRET }),
    );
    if (process.env.QD_PUBLIC_URL) identityBuilder.setPublicUrl(process.env.QD_PUBLIC_URL);
    if (process.env.QD_IDENTITY_SIGN_UP === 'true') identityBuilder.allowSignUp();
    mountPlugin(identityBuilder.build(usersPlugin));
}

// -----------------------------------------------------------
// Databases: a demo SQLite database with three migrations, left pending so
// the Console's Databases page and `databases up demo` have work to do.
// QD_DEMO_POSTGRES (a connection string) adds a PostgreSQL database, to see
// a server's connections and load.
// -----------------------------------------------------------
const databasesBuilder = new QdDatabasesBuilder()
    .addDatabase('demo', { connection: demoDb })
    // The jobs settings' table (QdConfig), applied by the store itself at startup
    .addSource('demo', jobsConfigStore.migrationSource)
    .addMigrations('demo', 'app', [
        {
            id: '0001',
            name: 'create notes',
            up: 'CREATE TABLE Notes (Id INTEGER PRIMARY KEY, Title TEXT NOT NULL, CreatedAt TEXT NOT NULL)',
            down: 'DROP TABLE Notes',
        },
        {
            id: '0002',
            name: 'create tags',
            up: 'CREATE TABLE Tags (Id INTEGER PRIMARY KEY, Name TEXT NOT NULL UNIQUE)',
            down: 'DROP TABLE Tags',
        },
        {
            id: '0003',
            name: 'index notes by date',
            up: 'CREATE INDEX IX_Notes_CreatedAt ON Notes (CreatedAt)',
            down: 'DROP INDEX IX_Notes_CreatedAt',
        },
    ]);
if (process.env.QD_DEMO_POSTGRES) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Pool } = require('pg') as typeof import('pg');
    databasesBuilder.addDatabase('postgres', { connection: postgresConnection(new Pool({ connectionString: process.env.QD_DEMO_POSTGRES, max: 4 })) });
}
const databasesPlugin = databasesBuilder.build();
mountPlugin(databasesPlugin);

// Events over the demo database (QD_DEMO_EVENTS=database): broadcast between copies and delivery groups with retries, dead
// letters and replay that survive a restart. Run two copies on one QD_DEMO_DB with different ports and QD_INSTANCE_ID to see them.
// `demo fail-event` fills a dead letter (group demo.always-fails); `events dead-letters --group demo.always-fails`, `events replay`.
// QD_DEMO_EVENTS_DB=postgres keeps them in the PostgreSQL database of QD_DEMO_POSTGRES instead (two copies can then run on different machines).
if (process.env.QD_DEMO_EVENTS === 'database') {
    const onPostgres = process.env.QD_DEMO_EVENTS_DB === 'postgres' && !!process.env.QD_DEMO_POSTGRES;
    const eventsRunner = databasesPlugin.databases.database(onPostgres ? 'postgres' : 'demo');
    const eventsTransport = new DatabaseEventTransport({ connection: onPostgres && eventsRunner ? eventsRunner.connection : demoDb, pollMs: 500 });
    try {
        eventsRunner?.addSource(eventsTransport.migrationSource);
    } catch {
        // already added
    }
    mountPlugin({ prefix: '/events-database', router: Router(), eventTransport: eventsTransport } as never);
}

// Events over RabbitMQ (QD_DEMO_EVENTS=rabbitmq, QD_RABBITMQ_URL e.g. amqp://guest:guest@localhost:5672 and QD_EVENTS_SECRET of 32+ characters):
// the same as the database transport, with the retry and dead queues in the broker. `docker run --rm -d -p 5672:5672 -p 15672:15672 rabbitmq:4-management`.
if (process.env.QD_DEMO_EVENTS === 'rabbitmq') {
    const eventsTransport = new RabbitEventTransport({ url: process.env.QD_RABBITMQ_URL ?? 'amqp://guest:guest@localhost:5672', secret: process.env.QD_EVENTS_SECRET ?? 'demo-events-secret-of-at-least-32-characters' });
    mountPlugin({ prefix: '/events-rabbitmq', router: Router(), eventTransport: eventsTransport } as never);
}

// The cache in Redis (QD_CACHE_REDIS_URL, e.g. redis://localhost:6379; QD_CACHE_BACKEND=redis for Redis alone, hybrid is the default): every copy of
// the demo shares one cache. `docker run --rm -d -p 6379:6379 redis:7`.
if (process.env.QD_CACHE_REDIS_URL) {
    const redis = new RedisCacheStore({ url: process.env.QD_CACHE_REDIS_URL });
    const cacheStore = process.env.QD_CACHE_BACKEND === 'redis' ? redis : new HybridCacheStore(redis, new MemoryCacheStore({ maxEntries: 2000 }));
    mountPlugin({ prefix: '/cache-redis', router: Router(), cacheStore } as never);
}

// -----------------------------------------------------------
// Content: articles, news links, feed importers and comments in the demo SQLite database (tables QdContent*, migration
// source qd-content); the Console's Content page, `content` commands, MCP tools and the public read API at
// /api/qd/content/public (JSON, feed.xml, atom.xml, sitemap.xml). The jobs plugin publishes the scheduled articles and
// runs the importers; the example source is off (no network in the demo): enable it in the Console.
// -----------------------------------------------------------
const contentPlugin = new QdContentBuilder()
    .useDatabase(databasesPlugin, 'demo')
    .publicBaseUrl(`http://localhost:${port}/blog`)
    .feed('Qodalis demo blog', 'Articles and news links of the demo server')
    .addSource({
        id: 'ecb-press',
        name: 'ECB press releases',
        feedUrl: 'https://www.ecb.europa.eu/rss/press.html',
        enabled: false,
        requireApproval: true,
        language: 'en',
        terms: { currencies: ['EUR'] },
    })
    .useJobs(jobsPlugin.scheduler)
    .setAudit((entry) => usersPlugin.auditStore.log({ timestamp: Date.now(), ...entry }))
    .setNotifications(() => builder.notifications)
    .build();
mountPlugin(contentPlugin);
// Three published articles on a new database, so the site's Blog list (and its row button) show something at once
void contentPlugin.ready
    .then(async () => {
        const service = contentPlugin.service;
        const existing = await service.listArticles(service.parseArticleQuery({ size: 1 }, { pub: false }));
        if (existing.total > 0) return;
        const articles = [
            { title: 'Shared inboxes without the chaos', excerpt: 'Five habits that keep a team from answering the same email twice.', body: 'When two people answer the same customer, the customer notices. Put every conversation in one place, show who is typing, and let replies wait for a name.' },
            { title: 'What a calm inbox looks like', excerpt: 'Fewer tabs, one queue, and a clear owner for every message.', body: 'A calm inbox is not an empty one. It is one where every message has an owner, a status and a next step, and where nothing needs to be forwarded to be seen.' },
            { title: 'Harbor 4: shared drafts', excerpt: 'Write a reply together before it goes out.', body: 'Shared drafts let a colleague suggest a sentence or approve a tricky answer, without copying text between chats and mail.' },
        ];
        for (const article of articles) await service.createArticle({ ...article, status: 'published', language: 'en', authors: ['Harbor team'] }, SYSTEM_CONTENT_CALLER);
    })
    .catch((err) => console.error('[demo] seeding the demo articles failed:', err));

// -----------------------------------------------------------
// Site: a site builder in the demo SQLite database (tables QdSite*, migration source qd-site); the Console's Site page,
// `site` commands and MCP tools; published sites are served by the server itself. One site is seeded and published at
// /site (the engine renders it in this process); the media of a site are files of Files (the demo's file storage, found through the
// `filesystem.files` service), uploaded into /site-media/<site> by default. QD_DEMO_SITE_MEDIA (the uploads folder of earlier builds) is ignored: set QD_DEMO_FILES=<path> to keep the files (and so the media) across restarts.
// -----------------------------------------------------------
// The ten themes the plugin ships are packed into plugins/site/bundled-themes (`npm run pack-themes`). The site plugin looks for them next to its own compiled files, which are not where the
// demo's own build puts them (demo/dist/plugins/site): the demo says where they are, from its source folder or from its build (the Docker image)
const bundledThemes = [['..', '..', 'plugins', 'site', 'bundled-themes'], ['..', '..', '..', '..', 'plugins', 'site', 'bundled-themes']].map((p) => path.join(__dirname, ...p)).find((d) => fs.existsSync(d));
const sitePlugin = new QdSiteBuilder()
    // (undefined: the plugin's own default)
    .setBundledThemesDir(bundledThemes as string)
    .useDatabase(databasesPlugin, 'demo')
    .useServices(builder.pluginServices)
    .useJobs(jobsPlugin.scheduler)
    .setAudit((entry) => usersPlugin.auditStore.log({ timestamp: Date.now(), ...entry }))
    .setNotifications(() => builder.notifications)
    .build();
mountPlugin(sitePlugin);
// A custom header (logo, the main menu and a button) and a footer made as parts; made once (a site that has parts is left as it is)
async function seedDemoParts(siteId: string, options: { chrome?: boolean } = {}): Promise<boolean> {
    const service = sitePlugin.service;
    const store = sitePlugin.store;
    if ((await store.listParts(siteId)).length > 0) return false;
    const pages = (await store.listPages(siteId)).filter((p) => p.slug === 'landing' || p.slug === 'about' || p.slug === 'blog' || p.slug === '');
    const byslug = new Map(pages.map((p) => [p.slug, p]));
    const link = (slug: string) => ({ type: 'page', pageId: byslug.get(slug)!.id });
    const menu = await service.createMenu(
        siteId,
        { name: 'Main', items: ['landing', 'about', 'blog'].filter((s) => byslug.has(s)).map((s) => ({ label: s[0].toUpperCase() + s.slice(1), link: link(s) })) },
        SITE_SYSTEM_CALLER,
    );
    // A site that gets a theme takes the header and footer of the theme: it needs only the menu
    if (options.chrome === false) return true;
    const header = await service.createPart(
        siteId,
        {
            kind: 'header',
            name: 'Main header',
            document: {
                version: 1,
                blocks: [
                    {
                        id: 'hd',
                        type: 'container',
                        settings: { direction: 'row', justify: 'between', align: 'center' },
                        children: [
                            { id: 'hd-logo', type: 'logo', settings: { text: 'Harbor', size: 'large' } },
                            { id: 'hd-menu', type: 'menu', settings: { menu: menu.id, layout: 'bar', align: 'right' } },
                            ...(byslug.has('landing') ? [{ id: 'hd-cta', type: 'buttons', settings: { items: [{ label: 'Get started', link: link('landing'), style: 'primary' }], align: 'right' } }] : []),
                        ],
                    },
                ],
            },
        },
        SITE_SYSTEM_CALLER,
    );
    const footer = await service.createPart(
        siteId,
        {
            kind: 'footer',
            name: 'Main footer',
            document: {
                version: 1,
                blocks: [
                    {
                        id: 'ft',
                        type: 'container',
                        settings: { direction: 'column', align: 'center' },
                        children: [
                            { id: 'ft-menu', type: 'menu', settings: { menu: menu.id, layout: 'inline', align: 'center' } },
                            { id: 'ft-text', type: 'richText', settings: { body: 'Made with the Qodalis site builder. Parts are shared by every page.', align: 'center' } },
                        ],
                    },
                ],
            },
        },
        SITE_SYSTEM_CALLER,
    );
    await service.updateSite(siteId, { header: header.id, footer: footer.id }, SITE_SYSTEM_CALLER);
    return true;
}

/** The demo site: named after the product its pages are about (see demo-site.ts), at the server's root (`/`); a database made when it was at `/site` is moved to `/` once. */
/** The public address of the demo site (its sitemap and canonical links): the demo's own host and port, or QD_DEMO_BASE_URL (a wildcard host is localhost). */
const DEMO_BASE_URL = (process.env.QD_DEMO_BASE_URL?.trim() || `http://localhost:${port}`).replace(/\/+$/, '');

const DEMO_SITE = {
    name: 'Harbor',
    title: 'Harbor · Shared inbox for small teams',
    description: 'Harbor puts your team’s email, chat and contact forms in one calm shared inbox, so everyone sees who is answering what and nobody replies twice.',
} as const;

const siteSeeded = sitePlugin.ready
    .then(async () => {
        if ((await sitePlugin.store.countSites()) > 0) {
            // A demo database made before parts existed gets the header and footer once, and is published again
            let existing = (await sitePlugin.store.listSites()).find((x) => (x.pathPrefix === '/site' || x.pathPrefix === '') && (x.name === 'Demo site' || x.name === DEMO_SITE.name));
            // A demo database made when the site was at /site: the site moves to the root (the live version is built again for the new address)
            if (existing && existing.pathPrefix === '/site') {
                await sitePlugin.service.updateSite(existing.id, { pathPrefix: '', revision: existing.revision }, SITE_SYSTEM_CALLER);
                existing = await sitePlugin.store.getSite(existing.id);
            }
            // A demo database made before the site had a public address gets it once (the live version is built again with it)
            if (existing && !existing.baseUrl) {
                await sitePlugin.service.updateSite(existing.id, { baseUrl: DEMO_BASE_URL, revision: existing.revision }, SITE_SYSTEM_CALLER);
                existing = await sitePlugin.store.getSite(existing.id);
            }
            // A demo database made when the site was still called "Demo site" gets the name, title and description of the product its pages are about
            if (existing && existing.name === 'Demo site') {
                await sitePlugin.service.updateSite(existing.id, { name: DEMO_SITE.name, title: DEMO_SITE.title, description: DEMO_SITE.description, revision: existing.revision }, SITE_SYSTEM_CALLER);
            }
            if (existing && existing.activeVersionId && (await seedDemoParts(existing.id))) {
                await sitePlugin.service.publish(existing.id, { note: 'Header and footer parts of the demo' }, SITE_SYSTEM_CALLER);
            }
            return;
        }
        const service = sitePlugin.service;
        const site = await service.createSite({ name: DEMO_SITE.name, title: DEMO_SITE.title, description: DEMO_SITE.description, pathPrefix: '', baseUrl: DEMO_BASE_URL }, SITE_SYSTEM_CALLER);
        // The demo's pages are about a made-up product (see demo-site.ts); the home page is written once the Blog page exists, because it links to it
        const landing = await service.createPage(site.id, { title: 'Landing', slug: 'landing', document: landingDocument({ home: site.homePageId, landing: '', about: '', blog: '' }) }, SITE_SYSTEM_CALLER);
        const about = await service.createPage(site.id, { title: 'About', slug: 'about', document: aboutDocument({ home: site.homePageId, landing: landing.id, about: '', blog: '' }) }, SITE_SYSTEM_CALLER);
        // Dynamic data: the articles of the content plugin. The Blog page is the paged list at /site/blog; its child item page serves the articles at /site/blog/<slug> (an item page is addressed under its parent)
        await service.updateSite(site.id, { dataCollections: ['content/articles'], revision: site.revision }, SITE_SYSTEM_CALLER);
        const listSettings = { collection: 'content/articles', heading: 'Latest articles', layout: 'cards', titleField: 'title', textField: 'excerpt', imageField: 'coverUrl', dateField: 'publishedAt', sortField: 'publishedAt', sortDir: 'desc', size: 6, paged: true, linkTo: 'item', emptyText: 'No articles yet.' };
        // The list names its item page, which is made under the Blog page: the Blog page starts without the list
        const blog = await service.createPage(site.id, { title: 'Blog', slug: 'blog' }, SITE_SYSTEM_CALLER);
        const article = await service.createPage(
            site.id,
            {
                title: 'Article',
                slug: 'article',
                parentId: blog.id,
                kind: 'item',
                itemCollection: 'content/articles',
                document: { version: 1, blocks: [{ id: 'article-cover', type: 'data-image', settings: { field: 'coverUrl' } }, { id: 'article-body', type: 'data-text', settings: { field: 'body' } }] },
            },
            SITE_SYSTEM_CALLER,
        );
        await service.updatePage(blog.id, { revision: blog.revision, document: { version: 1, blocks: [{ id: 'blog-list', type: 'data-list', settings: { ...listSettings, itemPage: { type: 'page', pageId: article.id } } }] } }, SITE_SYSTEM_CALLER);
        const home = await service.getPage(site.homePageId);
        await service.updatePage(home.id, { revision: home.revision, document: homeDocument({ home: home.id, landing: landing.id, about: about.id, blog: blog.id }) }, SITE_SYSTEM_CALLER);
        // A data set (a query on the demo's SQLite data) and a form with public fields and one approved submission: both show on the Data tab and on their pages
        const pages = [site.homePageId, landing.id, about.id, blog.id, article.id];
        try {
            await service.createDataset(
                { id: 'customers', name: 'Customers', source: 'demo-sqlite', query: 'SELECT id, name, country, plan FROM customers ORDER BY name', keyField: 'id', fields: [{ name: 'id', type: 'number' }, { name: 'name', type: 'text' }, { name: 'country', type: 'text' }, { name: 'plan', type: 'text' }] },
                SITE_SYSTEM_CALLER,
            );
            const guestbook = await service.createForm(site.id, { name: 'Guestbook', fields: [{ name: 'who', label: 'Name', type: 'text', required: true }, { name: 'message', label: 'Message', type: 'textarea' }], publicFields: ['who', 'message'] }, SITE_SYSTEM_CALLER);
            const sent = await service.submitForm(guestbook.id, { who: 'Ada', message: 'Hello from the demo guestbook' }, undefined);
            const submission = (await sitePlugin.store.listSubmissions(sent.form.id, 'new', 0, 1)).items[0];
            if (submission) await service.updateSubmission(submission.id, { status: 'approved' }, SITE_SYSTEM_CALLER);
            await service.updateSite(site.id, { dataCollections: ['content/articles', 'datasets/customers'], revision: (await service.getSite(site.id)).revision }, SITE_SYSTEM_CALLER);
            const customers = await service.createPage(site.id, { title: 'Customers', slug: 'customers', document: { version: 1, blocks: [{ id: 'customers-list', type: 'data-list', settings: { collection: 'datasets/customers', heading: 'Customers', layout: 'list', titleField: 'name', textField: 'country', sortField: 'name', sortDir: 'asc', size: 10, paged: true, emptyText: 'No customers.' } }] } }, SITE_SYSTEM_CALLER);
            const guests = await service.createPage(site.id, { title: 'Guestbook', slug: 'guestbook', document: { version: 1, blocks: [{ id: 'guests-list', type: 'data-list', settings: { collection: `forms/${guestbook.id.toLowerCase()}`, heading: 'Guestbook', layout: 'list', titleField: 'who', textField: 'message', sortField: 'createdAt', sortDir: 'desc', size: 10, emptyText: 'No messages yet.' } }] } }, SITE_SYSTEM_CALLER);
            pages.push(customers.id, guests.id);
        } catch (err) {
            console.warn(`demo: seeding the site's data set and form failed: ${String(err)} ${JSON.stringify((err as { extra?: unknown })?.extra ?? '')}`);
        }
        try {
            // The menu first, then the theme `harbor` (header, footer and look; its menu blocks show the menu "Main"), so that the demo shows a real theme from the first second
            await seedDemoParts(site.id, { chrome: false });
            await service.applyTheme(site.id, { themeId: 'harbor' }, SITE_SYSTEM_CALLER);
        } catch (err) {
            console.warn(`demo: putting the theme on the site failed: ${String(err)} ${JSON.stringify((err as { extra?: unknown })?.extra ?? '')}`);
            try {
                await seedDemoParts(site.id);
            } catch (err2) {
                console.warn(`demo: seeding the site's header and footer parts failed: ${String(err2)} ${JSON.stringify((err2 as { extra?: unknown })?.extra ?? '')}`);
            }
        }
        await service.publish(site.id, { publish: pages, note: 'Seeded by the demo' }, SITE_SYSTEM_CALLER);
    })
    .catch((err) => console.warn(`demo: seeding the site failed: ${String(err)} ${JSON.stringify((err as { extra?: unknown })?.extra ?? "")}`));

// -----------------------------------------------------------
// Messaging: send email, SMS, push and chat through providers with queued, retried delivery, templates, a delivery log,
// suppressions and provider webhooks, in the demo SQLite database (tables QdMessage*, migration source qd-messaging);
// the Console's Messaging page, `messaging` commands and MCP tools. The demo's only provider is the capture inbox (a fake
// inbox in the Console, nothing leaves the machine): add SMTP, Resend, FCM or Telegram providers in the Console.
// -----------------------------------------------------------
const messagingPlugin = new QdMessagingBuilder()
    .useDatabase(databasesPlugin, 'demo')
    .registerProviderType(smtpProviderType)
    .registerProviderType(resendProviderType)
    .registerProviderType(fcmProviderType)
    .registerProviderType(telegramProviderType)
    .addTemplate({ key: 'demo.welcome', channel: 'email', subject: 'Welcome, {{ name }}!', text: 'Hello {{ name }}, your demo account is ready.', html: '<p>Hello <b>{{ name }}</b>, your demo account is ready.</p>' })
    .useJobs(jobsPlugin.scheduler)
    .setAudit((entry) => usersPlugin.auditStore.log({ timestamp: Date.now(), ...entry }))
    .build();
messagingPlugin.service.addBuiltinProvider('capture');
mountPlugin(messagingPlugin);

// -----------------------------------------------------------
// Reports: two code reports on the demo SQLite data (customers and orders; stats with previous-period compare, weekly
// bars, a donut, a table, a text block), plus the ones admins build in the Console (visual or SQL), kept in the demo SQLite
// database (tables QdReport*, migration source qd-reports). Exports: CSV, JSON, HTML, SVG, XLSX, PDF and PNG (PDF and PNG
// need Chromium: `npx playwright-core install chromium`). Schedules are jobs of the jobs plugin; the delivery goes through
// the capture messaging provider. The Console's Reports page, `reports` commands and MCP tools.
// -----------------------------------------------------------
const pdfSettings = { chromiumPath: process.env.QD_DEMO_CHROMIUM ?? '', pageSize: 'A4' as const, landscape: false, maxConcurrent: 2 };
const pdfPool = new BrowserPool(() => pdfSettings);
// A custom data provider: the REST/JSON provider of the docs, reading JSON this demo serves itself (no external network).
// `GET /demo-data/signups?from=&to=` answers { data: { items: [{ day, signups }] } } for the last 120 days, filtered by the range.
app.get('/demo-data/signups', (req, res) => {
    const from = typeof req.query.from === 'string' ? req.query.from.slice(0, 10) : '0000-00-00';
    const to = typeof req.query.to === 'string' ? req.query.to.slice(0, 10) : '9999-99-99';
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const items: { day: string; signups: number }[] = [];
    for (let d = 120; d >= 0; d--) {
        const day = new Date(today.getTime() - d * 86_400_000).toISOString().slice(0, 10);
        if (day >= from && day < to) items.push({ day, signups: 3 + ((d * 7) % 11) + (d % 7 === 0 ? 0 : 2) });
    }
    res.json({ data: { items } });
});
const restSources = {
    signups: {
        title: 'Sign-ups API',
        url: `http://localhost:${port}/demo-data/signups`,
        rows: 'data.items',
        fields: [{ name: 'day', type: 'date' as const }, { name: 'signups', type: 'integer' as const }],
        query: { from: 'range_from', to: 'range_to' },
        params: [{ key: 'range', label: 'Period', type: 'dateRange' as const, default: 'last-30-days' }],
    },
};
let reportsBuilder = new QdReportsBuilder()
    .addDataProvider(new RestJsonProvider(restSources))
    .useDatabase(databasesPlugin, 'demo')
    .useJobs(jobsPlugin.scheduler)
    .useDataExplorer(() => builder.pluginServices.get<IQdDataExplorerService>(DATA_EXPLORER_SERVICE))
    .useMessaging(messagingPlugin.service)
    .publicBaseUrl(`http://localhost:${port}`)
    .addExporter(xlsxExporter)
    .addExporter(createPdfExporter(pdfPool, () => pdfSettings))
    .addExporter(createPngExporter(pdfPool))
    .setAudit((entry) => usersPlugin.auditStore.log({ timestamp: Date.now(), ...entry }));
for (const report of demoReports) reportsBuilder = reportsBuilder.addReport(report as never);
// Definition source `files`: every *.json of demo/reports is a read-only report (edit a file, and the report reloads)
reportsBuilder = reportsBuilder.addDefinitionFiles('reports/*.json', { baseDir: demoDir });
const reportsPlugin = reportsBuilder.build();
mountPlugin(reportsPlugin);

// Flows: automations (triggers, commands, HTTP calls, events, notifications) built in the Console or through the API
// (/api/v1/qd/flows), run durably in the demo SQLite database (tables QdFlow*, so runs survive a restart); schedule
// triggers use the jobs plugin. demo/flows/*.flow.yaml are read-only flows that follow their files (hello, roll-dice,
// weather-check, welcome-user, failed-job-alert, refund-approval, nightly-report, ...); tasks wait for days without using up maxRunSeconds (a run's active time); `hello-from-code` is added in code and `demo.roll_dice` is the host's own step.
const flowsPlugin = new QdFlowsBuilder()
    .useDatabase(databasesPlugin, 'demo')
    .addStep(rollDiceStep)
    .addFlow(helloFromCodeFlow)
    .addAction(greetAction)
    .addAction(createAccountAction)
    .addFlowDirectory(path.resolve(demoDir, 'flows'), { baseDir: demoDir, id: 'demo-flows', title: 'demo/flows' })
    .setSettings(() => ({ httpAllowedHosts: demoHttpHosts }))
    .setScheduler(jobsPlugin.scheduler)
    .setExecutor(() => builder.pluginServices.get<CliPluginCommandExecutor>(COMMANDS_EXECUTOR_SERVICE))
    .setNotifications(() => builder.notifications)
    .setEventCatalog(() => builder.pluginServices.get<QdEventCatalog>('events.catalog'))
    .setAudit((entry) => usersPlugin.auditStore.log({ timestamp: Date.now(), ...entry }))
    .build();
mountPlugin(flowsPlugin);

// Tasks: projects with a board, tasks, comments and My work (/api/v1/qd/tasks), kept in the demo SQLite database (tables QdTasks*).
// A project DEMO with a few tasks is made at the start when the database holds no project yet (anyone with tasks:use sees it).
const tasksPlugin = new QdTasksBuilder().useDatabase(databasesPlugin, 'demo').setAudit((entry) => usersPlugin.auditStore.log({ timestamp: Date.now(), ...entry })).build();
mountPlugin(tasksPlugin);
void tasksPlugin.ready
    .then(async () => {
        const service = tasksPlugin.service;
        if ((await service.listProjects(SYSTEM_CALLER, { archived: 'all', size: 1 })).total > 0) return;
        await service.createProject(SYSTEM_CALLER, { key: 'DEMO', name: 'Demo project', description: 'A few tasks to try the board, the list and My work.' });
        const statuses = (await service.listStatuses(SYSTEM_CALLER, 'DEMO')).items;
        const status = (name: string) => statuses.find((s) => s.name === name)!.id;
        const bug = await service.addLabel(SYSTEM_CALLER, 'DEMO', { name: 'bug', color: '#ef4444' });
        const seed: Array<Record<string, unknown>> = [
            { title: 'Write the welcome page', priority: 'high', description: 'Short and friendly.' },
            { title: 'Fix the sign-in redirect', priority: 'urgent', labels: [bug.id], statusId: status('In progress') },
            { title: 'Review the pricing copy', priority: 'medium', statusId: status('Review'), dueAt: new Date(Date.now() + 3 * 86_400_000).toISOString() },
            { title: 'Set up the staging server', priority: 'low', statusId: status('Done') },
            { title: 'Plan the next release', priority: 'none', statusId: status('To do') },
        ];
        for (const task of seed) await service.createTask(SYSTEM_CALLER, { project: 'DEMO', ...task });
    })
    .catch((err) => console.error('[demo] seeding the demo project failed:', err));
// Flows and tasks together: when a task of DEMO moves to a done status the flow `demo-comment-on-done` comments on it. The flow is a member of
// DEMO (member kind flow; a project admin adds and removes it in the members list) and has been granted tasks:use. Made once, as an ordinary
// flow (editable in the Console); the demo's own accounts need flows:read to see it.
void Promise.all([tasksPlugin.ready, flowsPlugin.ready])
    .then(async () => {
        const name = 'demo-comment-on-done';
        let flow = await flowsPlugin.store.getFlow(name);
        if (!flow) {
            const created = await flowsPlugin.service.create(FLOWS_SYSTEM_CALLER, {
                name,
                title: 'Comment on finished tasks',
                description: 'When a task of the project DEMO moves to a done status, the flow comments on it. It is a member of DEMO and may use tasks.',
                definition: {
                    schema: 1,
                    permissions: ['tasks:use'],
                    nodes: [
                        { id: 'trigger', type: 'trigger.task', config: { on: ['moved'], project: 'DEMO', toCategory: 'done' } },
                        { id: 'cheer', type: 'tasks.comment', config: { ref: '{{ trigger.input.task.ref }}', body: 'Well done: "{{ trigger.input.task.title }}" is {{ trigger.input.task.status.name }}. (A comment from the demo flow.)' } },
                    ],
                    edges: [{ id: 'e1', from: 'trigger', to: 'cheer', port: 'out' }],
                },
            });
            await flowsPlugin.service.publish(FLOWS_SYSTEM_CALLER, created.id, {});
            await flowsPlugin.service.setEnabled(FLOWS_SYSTEM_CALLER, created.id, true);
            flow = await flowsPlugin.store.getFlow(name);
        }
        const project = await tasksPlugin.store.getProject({ key: 'DEMO' });
        if (!flow || !project) return;
        // DEMO needs a person with the role admin (a project's members cannot be saved without one): `root`, plus the flow as a member
        await usersPlugin.ready;
        const root = await usersPlugin.userStore.getUser('root');
        const members = await tasksPlugin.store.getMembers(project.id);
        // Members that are accounts of an earlier start (the ids were random then) are dropped: they would read as raw ids
        const accounts = new Set((await usersPlugin.userStore.getUsers()).map((u) => u.id));
        const wanted = members.filter((m) => m.kind !== 'user' || accounts.has(m.subjectId));
        if (root && !wanted.some((m) => m.kind === 'user' && m.subjectId === root.id && m.role === 'admin')) wanted.push({ projectId: project.id, kind: 'user', subjectId: root.id, role: 'admin' });
        if (!wanted.some((m) => m.kind === 'flow' && m.subjectId === flow!.id)) wanted.push({ projectId: project.id, kind: 'flow', subjectId: flow.id, role: 'member' });
        if (wanted.length !== members.length || wanted.some((m, i) => m !== members[i])) await tasksPlugin.store.replaceMembers(project.id, wanted, new Date().toISOString());
    })
    .catch((err) => console.error('[demo] seeding the demo flow failed:', err));

// -----------------------------------------------------------
// Site + flows + tasks + messaging: the visitor-to-flow interactions of the demo site (pages Contact, Newsletter, Guestbook, Quote and their flows),
// made once as ordinary records by demo-site-interactions.ts, after the site, flows, tasks and users plugins are ready. See "Site flows in the demo" in the README.
// -----------------------------------------------------------
void Promise.all([siteSeeded, flowsPlugin.ready, tasksPlugin.ready, usersPlugin.ready])
    .then(() => seedSiteInteractions({ sitePlugin, flowsPlugin, tasksPlugin, flowsCaller: FLOWS_SYSTEM_CALLER, siteCaller: SITE_SYSTEM_CALLER }))
    .catch((err) => console.warn(`demo: seeding the site's forms and flows failed: ${String(err)} ${JSON.stringify((err as { extra?: unknown })?.extra ?? '')}`));
restart.onShutdown('reports-pdf', () => pdfPool.close(), 10_000);

// -----------------------------------------------------------
// Public API (host tokens, quotas, OpenAPI + Swagger UI), guides and the portal
// -----------------------------------------------------------
addPublicApi({ app, builder, mountPlugin }, usersPlugin);

// A restart's graceful shutdown stops the jobs and disposes the mounted plugins itself; the host closes its own stores
restart.onShutdown('redis config store', () => redisConfigStore?.close());

if (process.env.QD_AI_SCRIPTED === '1') void demoAiScripted.attach(builder);

// Stored settings are applied once every store has loaded them (the file at once, the database once its table exists)
config.ready().catch((err) => console.error('[demo] config store failed:', err));

const server = app.listen(port, () => {
    console.log(`CLI demo server (Node.js) listening on http://localhost:${port}`);
    console.log(`  Commands:  http://localhost:${port}/api/qd/commands`);
    console.log(`  Execute:   http://localhost:${port}/api/qd/execute`);
    console.log(`  Jobs:      http://localhost:${port}/api/v1/qd/jobs`);
    console.log(`  Weather:   http://localhost:${port}/api/v1/qd/weather/current`);
    console.log(`  Admin API: http://localhost:${port}/api/v1/qd/status`);
    console.log(`  Console:   http://localhost:${port}/qd/admin/`);
    console.log(`  Users API: http://localhost:${port}/api/v1/qd/users`);
    console.log(`  MCP:       http://localhost:${port}/api/qd/mcp`);
    console.log(`  Databases: http://localhost:${port}/api/v1/qd/databases`);
    console.log(`  Content:   http://localhost:${port}/api/qd/content/public/articles (admin API: /api/v1/qd/content)`);
    console.log(`  Site:      http://localhost:${port}/ (the demo site Harbor; admin API: /api/v1/qd/site)`);
    console.log(`  Messaging: admin API /api/v1/qd/messaging (capture inbox: GET /capture; Console page /qd/admin)`);
    console.log(`  Portal:    http://localhost:${port}/qd/portal/`);
    console.log(`  Swagger:   http://localhost:${port}/qd/api/swagger`);
    console.log(`  Public:    http://localhost:${port}/v1/demo/time (host token, demo:read)`);
    console.log(`  Events:    ws://localhost:${port}/ws/qd/events`);
    console.log(`  Logs WS:   ws://localhost:${port}/ws/qd/logs`);

    jobsPlugin.scheduler.start().catch((err) => {
        console.error('Failed to start job scheduler:', err);
    });
});

eventSocketManager.attach(server);
logSocketManager.attach(server);

const shutdown = async () => {
    await jobsPlugin.scheduler.stop();
    usersPlugin.dispose();
    await redisConfigStore?.close();
    await eventSocketManager.broadcastDisconnect();
    await logSocketManager.broadcastDisconnect();
    server.close();
    process.exit(0);
};

process.on('SIGINT', async () => {
    console.log('\nShutting down...');
    await shutdown();
});

process.on('SIGTERM', shutdown);
